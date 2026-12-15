/**
 * Protocol v1 message types.
 *
 * Roles, not transports: the *device* peer owns the microphone, camera,
 * sensors and speaker; the *host* peer runs the conversation. Either side may
 * open the WebSocket (a device can dial a bridge, or a phone host can dial a
 * device on the LAN) — the messages are the same.
 */

export const PROTOCOL_VERSION = 1 as const;

/** Uplink microphone audio sample rate (PCM16 LE mono). */
export const MIC_SAMPLE_RATE = 16_000;
/** Downlink reply audio sample rate (PCM16 LE mono). */
export const SPEAKER_SAMPLE_RATE = 24_000;

/** Sensor store limits enforced by hosts. */
export const SENSOR_MAX_KEYS = 16;
export const SENSOR_MAX_TOTAL_BYTES = 16 * 1024;
export const SENSOR_KEY_MAX_LENGTH = 64;

/** Freshness rules for camera frames (milliseconds). */
export const FRAME_ATTACH_MAX_AGE_MS = 1_500;
export const FRAME_REFRESH_INTERVAL_MS = 2_000;
export const FRAME_HARD_MAX_AGE_MS = 2_000;
export const MAX_HISTORY_IMAGES = 4;
export const CAMERA_PAUSED_NOTE = "[camera paused]";

/** Per-tool execution timeout. */
export const TOOL_TIMEOUT_MS = 15_000;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type LiveDeviceKind = "glasses" | "audio" | "camera" | "robot" | "sensor" | "phone" | "desktop" | "other";

/** JSON-schema-ish description of an on-device action the model may call. */
export interface DeviceToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters?: Record<string, unknown>;
}

export interface DeviceCapabilities {
  audioIn: boolean;
  audioOut: boolean;
  videoIn: boolean;
  sensorIn: boolean;
  deviceTools?: DeviceToolSpec[];
}

export const DEFAULT_CAPABILITIES: Readonly<DeviceCapabilities> = Object.freeze({
  audioIn: true,
  audioOut: true,
  videoIn: true,
  sensorIn: false,
});

export interface DeviceDescriptor {
  id: string;
  kind: LiveDeviceKind;
  name: string;
  capabilities: DeviceCapabilities;
}

export type Lane = "realtime" | "composed";
export type LanePreference = Lane | "auto";

export interface SessionPreferences {
  /** Provider id, e.g. `openai-realtime`, `gemini-live`, `anthropic`, `gemini`, `openai`, `xai`, `openrouter`, `mock`. */
  provider?: string;
  model?: string;
  lane?: LanePreference;
  voice?: string;
  language?: string;
}

// ---------------------------------------------------------------------------
// Device → host
// ---------------------------------------------------------------------------

export interface HelloMessage {
  type: "hello";
  protocol: 1;
  device?: DeviceDescriptor;
  preferences?: SessionPreferences;
}

export interface SessionStartMessage {
  type: "session.start";
}

export interface SessionStopMessage {
  type: "session.stop";
}

export interface SensorUpdateMessage {
  type: "sensor.update";
  key: string;
  capturedAtMs: number;
  ttlMs?: number;
  data: Record<string, unknown>;
}

export interface DeviceToolResultMessage {
  type: "device.tool_result";
  callId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** How much of a downlink response the device has actually played. */
export interface PlaybackProgressMessage {
  type: "playback.progress";
  seq: number;
  playedMs: number;
}

/** User pressed an explicit interrupt control on the device. */
export interface InterruptMessage {
  type: "interrupt";
}

export type DeviceMessage =
  | HelloMessage
  | SessionStartMessage
  | SessionStopMessage
  | SensorUpdateMessage
  | DeviceToolResultMessage
  | PlaybackProgressMessage
  | InterruptMessage;

// ---------------------------------------------------------------------------
// Host → device
// ---------------------------------------------------------------------------

export type SessionState = "ready" | "starting" | "listening" | "thinking" | "speaking" | "stopped";

export interface StateMessage {
  type: "state";
  state: SessionState;
  sessionId?: string;
  lane?: Lane;
  provider?: string;
  model?: string;
}

export type PipelineStageName = "vad" | "stt" | "llm" | "tts" | "realtime" | "tool";
/**
 * `empty` ends an `stt` stage whose transcript was empty (nothing intelligible
 * was heard); hosts can tell the user "Didn't catch that". `vad` stages report
 * the local speech detector: `started` when the user starts talking,
 * `completed` when the utterance ends.
 */
export type PipelineStageStatus = "started" | "completed" | "aborted" | "error" | "empty";

export interface PipelineStageMessage {
  type: "pipeline.stage";
  turnId: string;
  stage: PipelineStageName;
  status: PipelineStageStatus;
  atMs: number;
}

export interface TranscriptMessage {
  type: "transcript";
  turnId: string;
  role: "user" | "assistant";
  text: string;
  final: boolean;
  interrupted?: boolean;
}

export interface PlaybackFlushMessage {
  type: "playback.flush";
  /** Flush everything up to and including this response sequence; omitted = flush all. */
  seq?: number;
  reason: "barge_in" | "interrupt" | "stop";
}

export interface DisclosureCounters {
  provider: string;
  model: string;
  lane: Lane;
  deviceKind: LiveDeviceKind;
  framesSent: number;
  imageBytesSent: number;
  audioSecondsSent: number;
  sensorUpdatesSent: number;
  ttsCharsSent: number;
  /** Age of the most recent frame sent to the model at the moment it was sent; null until one is sent. */
  lastFrameAgeMs: number | null;
}

export interface DisclosureMessage extends DisclosureCounters {
  type: "disclosure";
}

export interface DeviceToolCallMessage {
  type: "device.tool_call";
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ErrorMessage {
  type: "error";
  code: string;
  message: string;
  fatal?: boolean;
}

export type HostMessage =
  | StateMessage
  | SessionStartMessage
  | SessionStopMessage
  | PipelineStageMessage
  | TranscriptMessage
  | PlaybackFlushMessage
  | DisclosureMessage
  | DeviceToolCallMessage
  | ErrorMessage;

// ---------------------------------------------------------------------------
// Binary frames
// ---------------------------------------------------------------------------

export const BINARY_MIC_AUDIO = 0x01;
export const BINARY_VIDEO_FRAME = 0x02;
export const BINARY_SPEAKER_AUDIO = 0x11;

export interface MicAudioPacket {
  kind: "mic";
  /** PCM16 little-endian mono at 16 kHz. */
  pcm: Uint8Array;
}

export interface VideoFramePacket {
  kind: "frame";
  /** Capture time, Unix epoch milliseconds. */
  capturedAtMs: number;
  jpeg: Uint8Array;
}

export interface SpeakerAudioPacket {
  kind: "speaker";
  /** Response sequence the audio belongs to. */
  seq: number;
  /** PCM16 little-endian mono at 24 kHz. */
  pcm: Uint8Array;
}

export type BinaryPacket = MicAudioPacket | VideoFramePacket | SpeakerAudioPacket;
