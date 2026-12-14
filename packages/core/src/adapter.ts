/**
 * The contract every live device implements: glasses, audio-only pins,
 * cameras, sensor rigs or robots. It is deliberately small and uses only
 * plain data types so native adapters (for example an Expo module) can match
 * it structurally without importing this package.
 */
import type { DeviceCapabilities, DeviceToolSpec, HostMessage, LiveDeviceKind } from "@glasses-live/protocol";

export type Unsubscribe = () => void;

/** Microphone audio from the device. Any sample rate; the session resamples to 16 kHz. */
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

export interface SensorUpdate {
  key: string;
  capturedAtMs: number;
  ttlMs?: number;
  data: Record<string, unknown>;
}

/** Reply audio for the device speaker: PCM16 mono at 24 kHz, tagged with its response sequence. */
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

export type LiveDeviceEvent =
  | { type: "connected" }
  | { type: "disconnected"; reason?: string }
  /** The device asked to start or stop (for example a button or a remote `session.start`). */
  | { type: "session.start.requested" }
  | { type: "session.stop.requested" }
  /** How much of response `seq` has actually been played on the speaker. */
  | { type: "playback.progress"; seq: number; playedMs: number }
  /** Explicit interrupt control on the device. */
  | { type: "interrupt" }
  | { type: "error"; code: string; message: string };

export interface DeviceToolContext {
  callId: string;
  signal: AbortSignal;
}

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

  /** Queue reply audio on the device speaker (only called when `audioOut`). */
  pushAudio?(chunk: AudioChunk): void;
  /** Drop queued and playing reply audio immediately. */
  flushAudio?(info?: FlushInfo): void;

  onAudioFrame?(listener: (frame: AudioFrame) => void): Unsubscribe;
  onVideoFrame?(listener: (frame: VideoFrame) => void): Unsubscribe;
  onSensorUpdate?(listener: (update: SensorUpdate) => void): Unsubscribe;
  onEvent(listener: (event: LiveDeviceEvent) => void): Unsubscribe;

  listDeviceTools?(): DeviceToolSpec[];
  invokeDeviceTool?(name: string, args: Record<string, unknown>, context: DeviceToolContext): Promise<unknown>;

  /** Optional: receive session status (state, transcripts, stages, disclosure, errors) for on-device UI. */
  notify?(message: HostMessage): void;
}

/** Small listener set used by adapters and the session. */
export class Emitter<T> {
  private listeners = new Set<(value: T) => void>();

  on(listener: (value: T) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(value: T): void {
    // Snapshot so listeners can unsubscribe while being called.
    for (const l of Array.from(this.listeners)) l(value);
  }

  get size(): number {
    return this.listeners.size;
  }

  clear(): void {
    this.listeners.clear();
  }
}
