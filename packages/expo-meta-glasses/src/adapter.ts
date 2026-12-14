import { base64ToBytes, bytesToBase64 } from "./base64";
import { CAPTURE_LATEST_FRAME_INFO_TOOL, META_GLASSES_DEVICE_TOOLS, READ_GLASSES_STATUS_TOOL } from "./deviceTools";
import { loadNativeMetaGlassesModule } from "./nativeModule";
import type { NativeMetaGlassesModule, NativeSubscription } from "./nativeModule";
import type {
  DeviceToolResult,
  DeviceToolSpec,
  LiveAudioFrame,
  LiveDeviceAdapter,
  LiveDeviceCapabilities,
  LiveDeviceEvent,
  LiveSensorUpdate,
  LiveVideoFrame,
  MetaGlassesBuildInfo,
  MetaGlassesMockAction,
  MetaGlassesPermissionStatus,
  MetaGlassesRegistrationState,
  MetaGlassesSessionState,
  MetaGlassesStartOptions,
  MetaGlassesStartResult,
  MetaGlassesStatus,
  PlaybackFlushResult,
  Unsubscribe,
} from "./types";

/** Reply audio sample rate the native player expects by default (protocol v1 downlink). */
export const DEFAULT_PLAYBACK_SAMPLE_RATE = 24_000;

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

  const audioListeners = new ListenerSet<LiveAudioFrame>();
  const videoListeners = new ListenerSet<LiveVideoFrame>();
  const sensorListeners = new ListenerSet<LiveSensorUpdate>();
  const eventListeners = new ListenerSet<LiveDeviceEvent>();

  let subscriptions: NativeSubscription[] = [];
  let connected = false;
  let sessionState: MetaGlassesSessionState = "idle";

  const deviceTools: DeviceToolSpec[] = META_GLASSES_DEVICE_TOOLS.map((tool) => ({ ...tool }));
  const capabilities: LiveDeviceCapabilities = Object.freeze({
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
    eventListeners.emit(reason ? { type: "state", state: next, reason } : { type: "state", state: next });
  }

  function subscribe(module: NativeMetaGlassesModule): void {
    if (subscriptions.length > 0) return;
    subscriptions = [
      module.addListener("onAudioChunk", (event) => {
        // Never forward capture that arrives outside a running session.
        if (sessionState !== "running") return;
        audioListeners.emit({
          pcm16: base64ToBytes(event.data),
          sampleRate: event.sampleRate,
          channels: 1,
          capturedAtMs: event.capturedAtMs,
          seq: event.seq,
        });
      }),
      module.addListener("onVideoFrame", (event) => {
        if (sessionState !== "running") return;
        videoListeners.emit({
          jpeg: base64ToBytes(event.data),
          mimeType: "image/jpeg",
          width: event.width,
          height: event.height,
          capturedAtMs: event.capturedAtMs,
          seq: event.seq,
        });
      }),
      module.addListener("onSensorUpdate", (event) => {
        const update: LiveSensorUpdate = {
          type: "sensor.update",
          key: event.key,
          capturedAtMs: event.capturedAtMs,
          data: event.data,
        };
        if (typeof event.ttlMs === "number") update.ttlMs = event.ttlMs;
        sensorListeners.emit(update);
      }),
      module.addListener("onDeviceEvent", (event) => {
        // The native side stops capture on its own (hinges closed, stop
        // requested, fatal stream error); mirror that here.
        if (event.type === "state" && typeof event.state === "string") {
          const next = event.state as MetaGlassesSessionState;
          if (next === "idle" || next === "starting" || next === "running" || next === "stopping") {
            // Already announced by this adapter: do not repeat it.
            if (next === sessionState) return;
            sessionState = next;
          }
        }
        eventListeners.emit(event);
      }),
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

  async function invokeDeviceTool(name: string, args: Record<string, unknown> = {}): Promise<DeviceToolResult> {
    if (!native || !available()) {
      return { ok: false, error: new MetaGlassesUnavailableError().message };
    }
    try {
      switch (name) {
        case READ_GLASSES_STATUS_TOOL:
          return { ok: true, result: await native.readGlassesStatus() };
        case CAPTURE_LATEST_FRAME_INFO_TOOL: {
          const info = await native.captureLatestFrameInfo(args.includeImage === true);
          if (!info) return { ok: false, error: "No camera frame has been received yet." };
          return { ok: true, result: info };
        }
        default:
          return { ok: false, error: `Unknown device tool: ${name}` };
      }
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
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
      connected = true;
      eventListeners.emit({ type: "connected", registrationState: await module.getRegistrationState() });
    },

    async disconnect(): Promise<void> {
      if (sessionState !== "idle") await adapter.stopSession("disconnect");
      unsubscribe();
      if (connected) {
        connected = false;
        eventListeners.emit({ type: "disconnected" });
      }
    },

    async startSession(startOptions: MetaGlassesStartOptions = {}): Promise<void> {
      const module = requireNative();
      if (sessionState === "running" || sessionState === "starting") return;
      subscribe(module);
      setSessionState("starting");
      let result: MetaGlassesStartResult;
      try {
        result = await module.start({ ...options.startOptions, ...startOptions });
      } catch (error) {
        setSessionState("idle", "start_failed");
        throw error;
      }
      setSessionState("running");
      eventListeners.emit({ type: "started", ...result });
    },

    async stopSession(reason = "requested"): Promise<void> {
      if (!native || sessionState === "idle") return;
      setSessionState("stopping", reason);
      try {
        await native.stop(reason);
      } finally {
        setSessionState("idle", reason);
      }
    },

    pushAudio(pcm16: Uint8Array, sampleRate: number = DEFAULT_PLAYBACK_SAMPLE_RATE): void {
      if (!native || sessionState !== "running" || pcm16.byteLength === 0) return;
      native.pushAudio(bytesToBase64(pcm16), sampleRate);
    },

    flushAudio(): PlaybackFlushResult {
      if (!native || !available()) return { ...ZERO_FLUSH };
      return native.flushPlayback();
    },

    onAudioFrame: (listener) => audioListeners.add(listener),
    onVideoFrame: (listener) => videoListeners.add(listener),
    onSensorUpdate: (listener) => sensorListeners.add(listener),
    onEvent: (listener) => eventListeners.add(listener),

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
