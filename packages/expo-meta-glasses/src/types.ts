/**
 * Structural types for the live-device contract.
 *
 * These mirror `LiveDeviceAdapter` and its data types from `@glasses-live/core`
 * (and `DeviceCapabilities`, `DeviceToolSpec`, `LiveDeviceKind` from
 * `@glasses-live/protocol`) field for field. They are declared here so this
 * package has no runtime or type dependency on those packages; the
 * `core-conformance` check in CI type-checks and runs this adapter against the
 * real `LiveDeviceSession` to keep them in step.
 */

export type Unsubscribe = () => void;

/** What kind of hardware an adapter drives. */
export type LiveDeviceKind = "glasses" | "audio" | "camera" | "robot" | "sensor" | "phone" | "desktop" | "other";

/** JSON-schema-ish description of an on-device action a model may call. */
export interface DeviceToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters?: Record<string, unknown>;
}

/** What a device can do. Hosts gate audio, video, sensors and tools on this. */
export interface DeviceCapabilities {
  audioIn: boolean;
  audioOut: boolean;
  videoIn: boolean;
  sensorIn: boolean;
  deviceTools?: DeviceToolSpec[];
}

/** Microphone audio from the device: PCM16 mono (16 kHz from these glasses). */
export interface AudioFrame {
  pcm: Int16Array;
  sampleRate: number;
  capturedAtMs?: number;
}

/** A JPEG camera frame. `capturedAtMs` is Unix epoch milliseconds. */
export interface VideoFrame {
  jpeg: Uint8Array;
  capturedAtMs: number;
  width?: number;
  height?: number;
}

/** Same fields as protocol v1 `sensor.update`. */
export interface SensorUpdate {
  key: string;
  capturedAtMs: number;
  ttlMs?: number;
  data: Record<string, unknown>;
}

/** Reply audio for the device speaker: PCM16 mono (24 kHz by convention), tagged with its response sequence. */
export interface AudioChunk {
  pcm: Int16Array;
  sampleRate: number;
  seq: number;
}

export interface FlushInfo {
  /** Response sequence being flushed; omitted means everything queued. */
  seq?: number;
  reason: "barge_in" | "interrupt" | "stop";
}

/** Events every live device reports to its host session. */
export type LiveDeviceEvent =
  | { type: "connected" }
  | { type: "disconnected"; reason?: string }
  /** The device asked to start or stop (for these glasses: hinges closed or the stream ended). */
  | { type: "session.start.requested" }
  | { type: "session.stop.requested" }
  /** How much of response `seq` has actually been played on the glasses speaker. */
  | { type: "playback.progress"; seq: number; playedMs: number }
  /** Explicit interrupt control on the device. */
  | { type: "interrupt" }
  | { type: "error"; code: string; message: string };

export interface DeviceToolContext {
  callId: string;
  signal: AbortSignal;
}

/**
 * The adapter contract every live device implements. Identical in shape to
 * `LiveDeviceAdapter` from `@glasses-live/core` (minus the optional `notify`,
 * which this adapter does not use).
 */
export interface LiveDeviceAdapter {
  readonly id: string;
  readonly kind: LiveDeviceKind;
  readonly label: string;
  readonly capabilities: DeviceCapabilities;

  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Begin capture. Nothing may be captured before this resolves. */
  startSession(): Promise<void>;
  /** Stop capture and playback. */
  stopSession(): Promise<void>;

  /** Queue reply audio on the device speaker. */
  pushAudio?(chunk: AudioChunk): void;
  /** Drop queued and playing reply audio immediately. */
  flushAudio?(info?: FlushInfo): void;

  onAudioFrame?(listener: (frame: AudioFrame) => void): Unsubscribe;
  onVideoFrame?(listener: (frame: VideoFrame) => void): Unsubscribe;
  onSensorUpdate?(listener: (update: SensorUpdate) => void): Unsubscribe;
  onEvent(listener: (event: LiveDeviceEvent) => void): Unsubscribe;

  listDeviceTools?(): DeviceToolSpec[];
  /** Resolves with the tool's result; rejects when the tool fails. */
  invokeDeviceTool?(name: string, args: Record<string, unknown>, context: DeviceToolContext): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// What this adapter adds on top of the generic shapes
// ---------------------------------------------------------------------------

/** Microphone chunk from the glasses: always 16 kHz mono PCM16, with a sequence number. */
export interface MetaGlassesAudioFrame extends AudioFrame {
  capturedAtMs: number;
  seq: number;
}

/** JPEG frame from the glasses camera (≤768 px longest side, ≤2 fps). */
export interface MetaGlassesVideoFrame extends VideoFrame {
  width: number;
  height: number;
  seq: number;
}

/** Everything the glasses module reports: lifecycle, routing, stream state and errors. */
export interface MetaGlassesEvent {
  /** e.g. `state`, `started`, `audio_not_on_glasses`, `audio_on_glasses`, `hinges_closed`, `stream_state`, `error`. */
  type: string;
  [key: string]: unknown;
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

/** Glasses capabilities: always all four, plus both device tools. */
export interface MetaGlassesCapabilities extends DeviceCapabilities {
  deviceTools: DeviceToolSpec[];
}


export type MetaGlassesSessionState = "idle" | "starting" | "running" | "stopping";

export type MetaGlassesRegistrationState = "unavailable" | "available" | "registering" | "registered";

export type MetaGlassesPermissionStatus = "granted" | "denied";

export type MetaGlassesResolution = "low" | "medium" | "high";

/** Camera frame rates the toolkit accepts. */
export type MetaGlassesStreamFrameRate = 2 | 7 | 15 | 24 | 30;

export interface MetaGlassesStartOptions {
  /** Stream camera frames. Default `true`. */
  video?: boolean;
  /** Glasses stream resolution. Default `"medium"` (504×896). */
  resolution?: MetaGlassesResolution;
  /**
   * Glasses stream frame rate. Default `24`: every frame feeds the native
   * preview (`loadNativeMetaGlassesPreviewView()`), while model JPEGs stay at
   * `jpegMaxFps`. Use `7` or lower to favour battery and locked-phone streaming.
   */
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
  /**
   * Set only when the native module is asked for the image directly; the
   * `capture_latest_frame_info` device tool never asks for it.
   */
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
