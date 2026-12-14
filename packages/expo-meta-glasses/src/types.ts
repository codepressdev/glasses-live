/**
 * Structural types for the live-device contract.
 *
 * These mirror the `LiveDeviceAdapter` contract of `@glasses-live/core` and the
 * protocol-v1 shapes of `@glasses-live/protocol` (device capabilities,
 * `sensor.update`, device tool specs and results). They are declared here,
 * structurally, so this package has no runtime or type dependency on those
 * packages: any object that satisfies these interfaces also satisfies theirs.
 */

/** What kind of hardware an adapter drives. */
export type LiveDeviceKind = "glasses" | "audio" | "camera" | "robot" | "sensor" | "phone" | "other";

/** JSON-schema-ish description of an on-device action a model may call. */
export interface DeviceToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters?: Record<string, unknown>;
}

/** What a device can do. Hosts gate audio, video, sensors and tools on this. */
export interface LiveDeviceCapabilities {
  audioIn: boolean;
  audioOut: boolean;
  videoIn: boolean;
  sensorIn: boolean;
  deviceTools: DeviceToolSpec[];
}

/** One chunk of microphone audio: PCM16 little-endian, mono. */
export interface LiveAudioFrame {
  pcm16: Uint8Array;
  sampleRate: number;
  channels: 1;
  capturedAtMs: number;
  seq: number;
}

/** One camera frame, already sampled and JPEG-encoded on the device side. */
export interface LiveVideoFrame {
  jpeg: Uint8Array;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  capturedAtMs: number;
  seq: number;
}

/** Same shape as protocol v1 `sensor.update`. */
export interface LiveSensorUpdate {
  type: "sensor.update";
  key: string;
  capturedAtMs: number;
  ttlMs?: number;
  data: Record<string, unknown>;
}

/** Any lifecycle, routing or error notice from a device. */
export interface LiveDeviceEvent {
  type: string;
  [key: string]: unknown;
}

/** Result of running an on-device tool (protocol v1 `device.tool_result` without `callId`). */
export interface DeviceToolResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** What a barge-in flush reports back: how much reply audio the user actually heard. */
export interface PlaybackFlushResult {
  /** Milliseconds of reply audio played out since the last flush. */
  playedMs: number;
  /** Milliseconds of queued reply audio that was discarded. */
  droppedMs: number;
  /** How long the native flush took. */
  flushLatencyMs: number;
}

export type Unsubscribe = () => void;

/** Options a host may pass when starting a capture session. Every field is optional. */
export interface LiveSessionStartOptions {
  [key: string]: unknown;
}

/**
 * The adapter contract every live device implements: native SDK peripherals
 * (like this module) and network devices alike.
 */
export interface LiveDeviceAdapter {
  readonly id: string;
  readonly kind: LiveDeviceKind;
  readonly label: string;
  readonly capabilities: LiveDeviceCapabilities;

  connect(): Promise<void>;
  disconnect(): Promise<void>;
  startSession(options?: LiveSessionStartOptions): Promise<void>;
  stopSession(reason?: string): Promise<void>;

  /** Queue reply audio for playback on the device: PCM16 LE mono. */
  pushAudio(pcm16: Uint8Array, sampleRate?: number): void;
  /** Stop reply audio now (barge-in) and report how much was heard. */
  flushAudio(): PlaybackFlushResult;

  onAudioFrame(listener: (frame: LiveAudioFrame) => void): Unsubscribe;
  onVideoFrame(listener: (frame: LiveVideoFrame) => void): Unsubscribe;
  onSensorUpdate(listener: (update: LiveSensorUpdate) => void): Unsubscribe;
  onEvent(listener: (event: LiveDeviceEvent) => void): Unsubscribe;

  listDeviceTools(): DeviceToolSpec[];
  invokeDeviceTool(name: string, args?: Record<string, unknown>): Promise<DeviceToolResult>;
}

// ---------------------------------------------------------------------------
// Meta glasses specifics
// ---------------------------------------------------------------------------

export type MetaGlassesSessionState = "idle" | "starting" | "running" | "stopping";

export type MetaGlassesRegistrationState = "unavailable" | "available" | "registering" | "registered";

export type MetaGlassesPermissionStatus = "granted" | "denied";

export type MetaGlassesResolution = "low" | "medium" | "high";

/** Camera frame rates the toolkit accepts. */
export type MetaGlassesStreamFrameRate = 2 | 7 | 15 | 24 | 30;

export interface MetaGlassesStartOptions extends LiveSessionStartOptions {
  /** Stream camera frames. Default `true`. */
  video?: boolean;
  /** Glasses stream resolution. Default `"medium"` (504×896). */
  resolution?: MetaGlassesResolution;
  /** Glasses stream frame rate. Default `7`, low enough that streaming survives a locked phone. */
  streamFrameRate?: MetaGlassesStreamFrameRate;
  /** Most JPEG frames per second delivered to JS. Capped at 2. Default `2`. */
  jpegMaxFps?: number;
  /** Longest JPEG side in pixels. Capped at 768. Default `768`. */
  jpegMaxDimension?: number;
  /** JPEG quality, 0–1. Default `0.6`. */
  jpegQuality?: number;
  /** Microphone chunk length in milliseconds. Default `40`. */
  micChunkMs?: number;
  /** How long to wait for the Bluetooth HFP route before starting the camera. Default `2000`. */
  hfpSettleMs?: number;
  /** Fail `start()` when audio is not routed to the glasses instead of only emitting `audio_not_on_glasses`. Default `false`. */
  requireGlassesAudioRoute?: boolean;
}

export interface MetaGlassesAudioPort {
  kind: "bluetoothHFP" | "bluetoothA2DP" | "bluetoothLE" | "builtInMic" | "builtInSpeaker" | "builtInReceiver" | "headphones" | "carAudio" | "usb" | "other";
  name: string;
}

export interface MetaGlassesAudioRoute {
  inputs: MetaGlassesAudioPort[];
  outputs: MetaGlassesAudioPort[];
  /** Both input and output are on the glasses' Bluetooth HFP link. */
  onGlasses: boolean;
}

export interface MetaGlassesStartResult {
  audioRoute: MetaGlassesAudioRoute;
  /** Milliseconds between the audio session going active and the camera being asked to start. */
  hfpLeadMs: number;
  videoStarted: boolean;
}

export interface MetaGlassesStatus {
  available: boolean;
  sessionState: MetaGlassesSessionState;
  linkState: "disconnected" | "connecting" | "connected" | "unknown";
  batteryLevel: number | null;
  charging: "charging" | "notCharging" | "unknown";
  hinges: "open" | "closed" | "unknown";
  worn: "donned" | "doffed" | "unknown";
  glassesThermal: string;
  phoneThermal: "nominal" | "fair" | "serious" | "critical" | "unknown";
  audioRoute: MetaGlassesAudioRoute | null;
  streamState: string;
  lastFrameAgeMs: number | null;
}

export interface MetaGlassesFrameInfo {
  width: number;
  height: number;
  bytes: number;
  capturedAtMs: number;
  ageMs: number;
  seq: number;
  /** Present only when the tool was called with `includeImage: true`. */
  jpegBase64?: string;
}

export interface MetaGlassesBuildInfo {
  /** The native module was compiled with the Meta toolkit (`GLASSES_DAT_ENABLED`). */
  datEnabled: boolean;
  /** The Mock Device Kit is linked (debug builds with the toolkit only). */
  mockDeviceKit: boolean;
  debug: boolean;
  /** The Meta toolkit version the module was built against, or `null` in stub builds. */
  toolkitVersion: string | null;
}

export type MetaGlassesMockAction =
  | "powerOn"
  | "powerOff"
  | "don"
  | "doff"
  | "fold"
  | "unfold"
  | "battery"
  | "thermal"
  | "tap";
