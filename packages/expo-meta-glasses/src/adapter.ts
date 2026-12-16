import { base64ToBytes, bytesToBase64 } from "./base64";
import { CAPTURE_LATEST_FRAME_INFO_TOOL, META_GLASSES_DEVICE_TOOLS, READ_GLASSES_STATUS_TOOL } from "./deviceTools";
import { loadNativeMetaGlassesModule } from "./nativeModule";
import type { NativeDeviceEvent, NativeMetaGlassesModule, NativeSubscription } from "./nativeModule";
import { PlaybackTracker } from "./playbackTracker";
import type {
  AudioChunk,
  DeviceToolContext,
  DeviceToolSpec,
  FlushInfo,
  LiveDeviceAdapter,
  LiveDeviceEvent,
  MetaGlassesAudioFrame,
  MetaGlassesBuildInfo,
  MetaGlassesCapabilities,
  MetaGlassesEvent,
  MetaGlassesMockAction,
  MetaGlassesPermissionStatus,
  MetaGlassesRegistrationState,
  MetaGlassesSessionState,
  MetaGlassesStartOptions,
  MetaGlassesStartResult,
  MetaGlassesStatus,
  MetaGlassesVideoFrame,
  PlaybackFlushResult,
  SensorUpdate,
  Unsubscribe,
} from "./types";

/** Reply audio sample rate the native player expects by default (protocol v1 downlink). */
export const DEFAULT_PLAYBACK_SAMPLE_RATE = 24_000;

/** How often `playback.progress` is reported while reply audio is playing. */
export const PLAYBACK_PROGRESS_INTERVAL_MS = 50;

/** Thrown when the glasses are used in a build without the native module or without the Meta toolkit. */
export class MetaGlassesUnavailableError extends Error {
  readonly code = "glasses_unavailable";
  constructor(message = "Meta glasses support is not available in this build.") {
    super(message);
    this.name = "MetaGlassesUnavailableError";
  }
}

export interface MetaWearablesDeviceAdapterOptions {
  id?: string;
  label?: string;
  /** Defaults applied to every `startSession()`; per-call options win. */
  startOptions?: MetaGlassesStartOptions;
  /**
   * The native module to drive. Defaults to the linked `ExpoMetaGlasses`
   * module; pass `null` to force the unavailable path, or a fake in tests.
   */
  nativeModule?: NativeMetaGlassesModule | null;
}

/** The glasses adapter: the generic contract plus Meta-specific setup and debug helpers. */
export interface MetaWearablesDeviceAdapter extends LiveDeviceAdapter {
  readonly kind: "glasses";
  readonly capabilities: MetaGlassesCapabilities;

  /** Begin capture. `options` override the adapter's `startOptions` for this session. */
  startSession(options?: MetaGlassesStartOptions): Promise<void>;
  stopSession(reason?: string): Promise<void>;

  pushAudio(chunk: AudioChunk): void;
  /** Barge-in: drops queued reply audio and reports a final `playback.progress`. */
  flushAudio(info?: FlushInfo): void;
  /** Same as `flushAudio`, returning what the native player reported. */
  flushPlayback(): PlaybackFlushResult;

  onAudioFrame(listener: (frame: MetaGlassesAudioFrame) => void): Unsubscribe;
  onVideoFrame(listener: (frame: MetaGlassesVideoFrame) => void): Unsubscribe;
  onSensorUpdate(listener: (update: SensorUpdate) => void): Unsubscribe;
  /** Every native notice (`state`, `started`, `audio_not_on_glasses`, `hinges_closed`, `stream_state`, `error`, …). */
  onGlassesEvent(listener: (event: MetaGlassesEvent) => void): Unsubscribe;

  listDeviceTools(): DeviceToolSpec[];
  invokeDeviceTool(name: string, args?: Record<string, unknown>, context?: DeviceToolContext): Promise<unknown>;

  /** True only in builds compiled with the Meta toolkit and with the native module linked. */
  isAvailable(): boolean;
  getBuildInfo(): MetaGlassesBuildInfo;
  getSessionState(): MetaGlassesSessionState;
  getRegistrationState(): Promise<MetaGlassesRegistrationState>;
  /** Opens the Meta AI app to register this app with the glasses. */
  register(): Promise<void>;
  unregister(): Promise<void>;
  /** Forward a deep link the Meta AI app sent back. Resolves `true` when it was a toolkit callback. */
  handleUrl(url: string): Promise<boolean>;
  getCameraPermission(): Promise<MetaGlassesPermissionStatus>;
  requestCameraPermission(): Promise<MetaGlassesPermissionStatus>;
  readGlassesStatus(): Promise<MetaGlassesStatus>;
  /** Speak with the on-device iOS voice through the glasses (no network). */
  speakOnDevice(text: string, options?: { language?: string; rate?: number }): Promise<void>;
  stopSpeaking(): void;
  readonly debug: {
    enableMockDevice(options?: { videoUri?: string }): Promise<{ deviceId: string }>;
    mockDeviceAction(action: MetaGlassesMockAction, value?: number): Promise<void>;
    disableMockDevice(): Promise<void>;
    injectWavAudio(uri: string, options?: { realtime?: boolean }): Promise<{ durationMs: number; chunks: number }>;
  };
}

const UNAVAILABLE_BUILD_INFO: MetaGlassesBuildInfo = Object.freeze({
  datEnabled: false,
  mockDeviceKit: false,
  debug: false,
  toolkitVersion: null,
});

const ZERO_FLUSH: PlaybackFlushResult = Object.freeze({ playedMs: 0, droppedMs: 0, flushLatencyMs: 0 });

class ListenerSet<T> {
  private readonly listeners = new Set<(value: T) => void>();

  add(listener: (value: T) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(value: T): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(value);
      } catch {
        // A failing listener must not starve the others or the native bridge.
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function pcmFromBytes(bytes: Uint8Array): Int16Array {
  // PCM16 little-endian, the byte order of every iOS device.
  const pcm = new Int16Array(bytes.byteLength >> 1);
  new Uint8Array(pcm.buffer).set(bytes.subarray(0, pcm.byteLength));
  return pcm;
}

function bytesFromPcm(pcm: Int16Array): Uint8Array {
  return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

const NATIVE_STATES: readonly string[] = ["idle", "starting", "running", "stopping"];

/**
 * Creates the Meta AI glasses `LiveDeviceAdapter`.
 *
 * Safe to call in any build: when the native module is missing (Expo Go, web,
 * Android, tests) or was compiled as the zero-toolkit stub, the adapter still
 * declares its capabilities, `isAvailable()` returns `false`, and `connect()` /
 * `startSession()` reject with `MetaGlassesUnavailableError`.
 */
export function createMetaWearablesDeviceAdapter(options: MetaWearablesDeviceAdapterOptions = {}): MetaWearablesDeviceAdapter {
  const native: NativeMetaGlassesModule | null =
    options.nativeModule === undefined ? loadNativeMetaGlassesModule() : options.nativeModule;

  const audioListeners = new ListenerSet<MetaGlassesAudioFrame>();
  const videoListeners = new ListenerSet<MetaGlassesVideoFrame>();
  const sensorListeners = new ListenerSet<SensorUpdate>();
  const eventListeners = new ListenerSet<LiveDeviceEvent>();
  const glassesListeners = new ListenerSet<MetaGlassesEvent>();

  let subscriptions: NativeSubscription[] = [];
  let connected = false;
  let sessionState: MetaGlassesSessionState = "idle";
  /** Set while this adapter itself is stopping, so a native stop is not echoed back as a device request. */
  let stoppingLocally = false;
  /** One `session.stop.requested` per session. */
  let stopRequested = false;
  /** True while `startSession()` awaits the native `start()`. */
  let startInFlight = false;
  /**
   * Set when the session ended (hinges closed, or a device-side stop) while
   * the native `start()` was still in flight. A native `start_failed` does not
   * count: the rejected `start()` carries the real error to the caller.
   */
  let endedDuringStart = false;

  const playback = new PlaybackTracker();
  let progressTimer: ReturnType<typeof setInterval> | null = null;

  const deviceTools: DeviceToolSpec[] = META_GLASSES_DEVICE_TOOLS.map((tool) => ({ ...tool }));
  const capabilities: MetaGlassesCapabilities = Object.freeze({
    audioIn: true,
    audioOut: true,
    videoIn: true,
    sensorIn: true,
    deviceTools,
  });

  function available(): boolean {
    if (!native) return false;
    try {
      return native.isAvailable() === true;
    } catch {
      return false;
    }
  }

  function requireNative(): NativeMetaGlassesModule {
    if (!native || !available()) throw new MetaGlassesUnavailableError();
    return native;
  }

  function setSessionState(next: MetaGlassesSessionState, reason?: string): void {
    if (sessionState === next) return;
    sessionState = next;
    glassesListeners.emit(reason ? { type: "state", state: next, reason } : { type: "state", state: next });
  }

  // --- Reply playback progress ---------------------------------------------

  function reportProgress(playedMs: number): void {
    for (const progress of playback.progress(playedMs)) {
      eventListeners.emit({ type: "playback.progress", seq: progress.seq, playedMs: progress.playedMs });
    }
  }

  function stopProgressTimer(): void {
    if (progressTimer !== null) clearInterval(progressTimer);
    progressTimer = null;
  }

  function pollPlayback(): void {
    if (!native) return stopProgressTimer();
    let playedMs: number;
    try {
      playedMs = native.getPlaybackState().playedMs;
    } catch {
      return;
    }
    reportProgress(playedMs);
    if (playback.isDrained(playedMs)) stopProgressTimer();
  }

  function resetPlayback(): void {
    stopProgressTimer();
    playback.reset();
  }

  function flushPlayback(): PlaybackFlushResult {
    if (!native || !available()) {
      resetPlayback();
      return { ...ZERO_FLUSH };
    }
    const result = native.flushPlayback();
    // The native counter is exact up to the flush; report it, then restart.
    reportProgress(result.playedMs);
    resetPlayback();
    return result;
  }

  // --- Native events -------------------------------------------------------

  function requestStopFromDevice(): void {
    if (stoppingLocally || stopRequested) return;
    stopRequested = true;
    eventListeners.emit({ type: "session.stop.requested" });
  }

  function handleNativeEvent(event: NativeDeviceEvent): void {
    switch (event.type) {
      case "state": {
        const next = typeof event.state === "string" ? event.state : "";
        if (!NATIVE_STATES.includes(next)) break;
        // Already announced by this adapter: do not repeat it.
        if (next === sessionState) return;
        const wasActive = sessionState === "running" || sessionState === "starting";
        sessionState = next as MetaGlassesSessionState;
        if (next === "idle" || next === "stopping") {
          resetPlayback();
          // Native reports a failed start as `idle` / `start_failed` just before
          // its `start()` promise rejects. That rejection reaches the caller of
          // `startSession()` with the real error; asking the host to stop here
          // would reset it first and hide that error.
          if (event.reason === "start_failed") break;
          if (startInFlight) endedDuringStart = true;
          if (wasActive) requestStopFromDevice();
        }
        break;
      }
      case "hinges_closed":
        // Native capture is already stopping; ask the host session to stop too.
        resetPlayback();
        if (startInFlight) endedDuringStart = true;
        requestStopFromDevice();
        break;
      case "error":
        eventListeners.emit({
          type: "error",
          code: typeof event.code === "string" ? event.code : "glasses_error",
          message: typeof event.message === "string" ? event.message : "Meta glasses error",
        });
        break;
      case "audio_not_on_glasses":
        eventListeners.emit({
          type: "error",
          code: "audio_not_on_glasses",
          message: typeof event.message === "string" ? event.message : "Audio is not routed to the glasses.",
        });
        break;
      default:
        break;
    }
    glassesListeners.emit(event);
  }

  function subscribe(module: NativeMetaGlassesModule): void {
    if (subscriptions.length > 0) return;
    subscriptions = [
      module.addListener("onAudioChunk", (event) => {
        // Never forward capture that arrives outside a running session.
        if (sessionState !== "running") return;
        audioListeners.emit({
          pcm: pcmFromBytes(base64ToBytes(event.data)),
          sampleRate: event.sampleRate,
          capturedAtMs: event.capturedAtMs,
          seq: event.seq,
        });
      }),
      module.addListener("onVideoFrame", (event) => {
        if (sessionState !== "running") return;
        videoListeners.emit({
          jpeg: base64ToBytes(event.data),
          width: event.width,
          height: event.height,
          capturedAtMs: event.capturedAtMs,
          seq: event.seq,
        });
      }),
      module.addListener("onSensorUpdate", (event) => {
        const update: SensorUpdate = { key: event.key, capturedAtMs: event.capturedAtMs, data: event.data };
        if (typeof event.ttlMs === "number") update.ttlMs = event.ttlMs;
        sensorListeners.emit(update);
      }),
      module.addListener("onDeviceEvent", handleNativeEvent),
    ];
  }

  function unsubscribe(): void {
    for (const subscription of subscriptions) {
      try {
        subscription.remove();
      } catch {
        // ignore
      }
    }
    subscriptions = [];
  }

  async function invokeDeviceTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const module = requireNative();
    switch (name) {
      case READ_GLASSES_STATUS_TOOL:
        return module.readGlassesStatus();
      case CAPTURE_LATEST_FRAME_INFO_TOOL: {
        // Never the JPEG, whatever the model passes: base64 image bytes in a
        // text tool result overflow backend limits (HTTP 413), and fresh
        // frames already reach the model as image parts on user turns.
        const info = await module.captureLatestFrameInfo(false);
        if (!info) throw new Error("No camera frame has been received yet.");
        return info;
      }
      default:
        throw new Error(`Unknown device tool: ${name}`);
    }
  }

  const adapter: MetaWearablesDeviceAdapter = {
    id: options.id ?? "meta-glasses",
    kind: "glasses",
    label: options.label ?? "Meta AI glasses",
    capabilities,

    isAvailable: available,

    getBuildInfo(): MetaGlassesBuildInfo {
      if (!native) return UNAVAILABLE_BUILD_INFO;
      try {
        return native.getBuildInfo();
      } catch {
        return UNAVAILABLE_BUILD_INFO;
      }
    },

    getSessionState: () => sessionState,

    async connect(): Promise<void> {
      const module = requireNative();
      await module.configure();
      subscribe(module);
      const registrationState = await module.getRegistrationState();
      if (!connected) {
        connected = true;
        eventListeners.emit({ type: "connected" });
      }
      glassesListeners.emit({ type: "connected", registrationState });
    },

    async disconnect(): Promise<void> {
      if (sessionState !== "idle") await adapter.stopSession("disconnect");
      unsubscribe();
      if (connected) {
        connected = false;
        eventListeners.emit({ type: "disconnected" });
        glassesListeners.emit({ type: "disconnected" });
      }
    },

    async startSession(startOptions: MetaGlassesStartOptions = {}): Promise<void> {
      const module = requireNative();
      if (sessionState === "running" || sessionState === "starting") return;
      subscribe(module);
      resetPlayback();
      stopRequested = false;
      endedDuringStart = false;
      setSessionState("starting");
      let result: MetaGlassesStartResult;
      startInFlight = true;
      try {
        result = await module.start({ ...options.startOptions, ...startOptions });
      } catch (error) {
        setSessionState("idle", "start_failed");
        throw error;
      } finally {
        startInFlight = false;
      }
      // Native announces `running` before its `start()` resolves, so both
      // `starting` and `running` mean the session is up. The glasses may
      // still have been folded (or stopped) while starting.
      const state = sessionState as MetaGlassesSessionState;
      if (endedDuringStart || (state !== "starting" && state !== "running")) {
        throw new Error("The glasses session ended while starting.");
      }
      setSessionState("running");
      glassesListeners.emit({ type: "started", ...result });
    },

    async stopSession(reason = "requested"): Promise<void> {
      resetPlayback();
      if (!native || sessionState === "idle") return;
      stoppingLocally = true;
      setSessionState("stopping", reason);
      try {
        await native.stop(reason);
      } finally {
        stoppingLocally = false;
        setSessionState("idle", reason);
      }
    },

    pushAudio(chunk: AudioChunk): void {
      if (!native || sessionState !== "running" || chunk.pcm.length === 0 || !(chunk.sampleRate > 0)) return;
      native.pushAudio(bytesToBase64(bytesFromPcm(chunk.pcm)), chunk.sampleRate);
      playback.push(chunk.seq, (chunk.pcm.length / chunk.sampleRate) * 1000);
      if (progressTimer === null) progressTimer = setInterval(pollPlayback, PLAYBACK_PROGRESS_INTERVAL_MS);
    },

    flushAudio(_info?: FlushInfo): void {
      // The native player keeps one FIFO queue, so a flush drops everything
      // queued (any older response was already superseded by the newest).
      flushPlayback();
    },

    flushPlayback,

    onAudioFrame: (listener) => audioListeners.add(listener),
    onVideoFrame: (listener) => videoListeners.add(listener),
    onSensorUpdate: (listener) => sensorListeners.add(listener),
    onEvent: (listener) => eventListeners.add(listener),
    onGlassesEvent: (listener) => glassesListeners.add(listener),

    listDeviceTools: () => deviceTools.map((tool) => ({ ...tool })),
    invokeDeviceTool,

    getRegistrationState: async () => (native && available() ? native.getRegistrationState() : "unavailable"),
    register: async () => requireNative().startRegistration(),
    unregister: async () => requireNative().startUnregistration(),
    handleUrl: async (url) => (native && available() ? native.handleUrl(url) : false),
    getCameraPermission: async () => requireNative().getCameraPermission(),
    requestCameraPermission: async () => requireNative().requestCameraPermission(),

    async readGlassesStatus(): Promise<MetaGlassesStatus> {
      return requireNative().readGlassesStatus();
    },

    speakOnDevice: async (text, speakOptions = {}) =>
      requireNative().speak(text, speakOptions.language ?? null, speakOptions.rate ?? null),
    stopSpeaking(): void {
      if (native && available()) native.stopSpeaking();
    },

    debug: {
      enableMockDevice: async (mockOptions = {}) => requireNative().debugEnableMockDevice(mockOptions.videoUri ?? null),
      mockDeviceAction: async (action, value) => requireNative().debugMockDeviceAction(action, value ?? null),
      disableMockDevice: async () => requireNative().debugDisableMockDevice(),
      injectWavAudio: async (uri, wavOptions = {}) => requireNative().debugInjectWavAudio(uri, wavOptions.realtime ?? true),
    },
  };

  return adapter;
}
