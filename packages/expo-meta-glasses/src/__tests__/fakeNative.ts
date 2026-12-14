import type { NativeEventMap, NativeMetaGlassesModule } from "../nativeModule";
import type { MetaGlassesStatus } from "../types";

type Listener = (event: never) => void;

export interface FakeNative extends NativeMetaGlassesModule {
  calls: Array<{ method: string; args: unknown[] }>;
  emit<K extends keyof NativeEventMap>(eventName: K, event: NativeEventMap[K]): void;
  listenerCount(): number;
}

export const SAMPLE_STATUS: MetaGlassesStatus = {
  available: true,
  sessionState: "running",
  linkState: "connected",
  batteryLevel: 62,
  charging: "notCharging",
  hinges: "open",
  worn: "donned",
  glassesThermal: "none",
  phoneThermal: "nominal",
  audioRoute: {
    inputs: [{ kind: "bluetoothHFP", name: "Glasses" }],
    outputs: [{ kind: "bluetoothHFP", name: "Glasses" }],
    onGlasses: true,
  },
  streamState: "streaming",
  lastFrameAgeMs: 120,
};

export function createFakeNative(opts: { available?: boolean } = {}): FakeNative {
  const listeners = new Map<string, Set<Listener>>();
  const calls: FakeNative["calls"] = [];
  const record = (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
  };
  const fake: FakeNative = {
    calls,
    emit(eventName, event) {
      for (const l of listeners.get(eventName) ?? []) (l as (e: typeof event) => void)(event);
    },
    listenerCount() {
      let n = 0;
      for (const set of listeners.values()) n += set.size;
      return n;
    },
    isAvailable: () => opts.available ?? true,
    getBuildInfo: () => ({ datEnabled: opts.available ?? true, mockDeviceKit: false, debug: true, toolkitVersion: "1.1.1" }),
    configure: async () => record("configure"),
    getRegistrationState: async () => "registered",
    startRegistration: async () => record("startRegistration"),
    startUnregistration: async () => record("startUnregistration"),
    handleUrl: async (url) => {
      record("handleUrl", url);
      return true;
    },
    getCameraPermission: async () => "granted",
    requestCameraPermission: async () => "granted",
    start: async (options) => {
      record("start", options);
      return {
        audioRoute: SAMPLE_STATUS.audioRoute!,
        hfpLeadMs: 2000,
        videoStarted: true,
      };
    },
    stop: async (reason) => {
      record("stop", reason);
    },
    pushAudio: (data, sampleRate) => record("pushAudio", data, sampleRate),
    flushPlayback: () => {
      record("flushPlayback");
      return { playedMs: 1234, droppedMs: 560, flushLatencyMs: 3 };
    },
    getPlaybackState: () => ({ playedMs: 0, queuedMs: 0, playing: false }),
    getAudioRoute: () => SAMPLE_STATUS.audioRoute,
    readGlassesStatus: async () => {
      record("readGlassesStatus");
      return SAMPLE_STATUS;
    },
    captureLatestFrameInfo: async (includeImage) => {
      record("captureLatestFrameInfo", includeImage);
      return { width: 432, height: 768, bytes: 40_000, capturedAtMs: 1, ageMs: 80, seq: 9 };
    },
    speak: async (text) => record("speak", text),
    stopSpeaking: () => record("stopSpeaking"),
    debugEnableMockDevice: async () => ({ deviceId: "mock-1" }),
    debugMockDeviceAction: async (action, value) => record("debugMockDeviceAction", action, value),
    debugDisableMockDevice: async () => record("debugDisableMockDevice"),
    debugInjectWavAudio: async () => ({ durationMs: 1000, chunks: 25 }),
    addListener(eventName, listener) {
      const set = listeners.get(eventName) ?? new Set<Listener>();
      set.add(listener as Listener);
      listeners.set(eventName, set);
      return { remove: () => set.delete(listener as Listener) };
    },
  };
  return fake;
}
