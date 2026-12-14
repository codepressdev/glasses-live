import { DEFAULT_CAPABILITIES, type DeviceCapabilities, type DeviceToolSpec, type HostMessage, type LiveDeviceKind } from "@glasses-live/protocol";
import {
  Emitter,
  type AudioChunk,
  type AudioFrame,
  type DeviceToolContext,
  type FlushInfo,
  type LiveDeviceAdapter,
  type LiveDeviceEvent,
  type SensorUpdate,
  type Unsubscribe,
  type VideoFrame,
} from "./adapter.js";

export interface MemoryDeviceAdapterOptions {
  id?: string;
  kind?: LiveDeviceKind;
  label?: string;
  capabilities?: Partial<DeviceCapabilities>;
  /** Implementation of on-device tools, keyed by tool name. */
  toolHandlers?: Record<string, (args: Record<string, unknown>, context: DeviceToolContext) => Promise<unknown> | unknown>;
}

/**
 * An in-process adapter driven by code: feed it audio, frames and telemetry
 * and inspect what the session played back. Used by tests, replays and
 * simulators. It forwards everything it is given — the session's capture
 * gate decides what is used.
 */
export class MemoryDeviceAdapter implements LiveDeviceAdapter {
  readonly id: string;
  readonly kind: LiveDeviceKind;
  readonly label: string;
  readonly capabilities: DeviceCapabilities;
  readonly played: AudioChunk[] = [];
  readonly flushes: FlushInfo[] = [];
  readonly notifications: HostMessage[] = [];
  readonly toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  connected = false;
  capturing = false;
  private readonly audio = new Emitter<AudioFrame>();
  private readonly video = new Emitter<VideoFrame>();
  private readonly sensors = new Emitter<SensorUpdate>();
  private readonly events = new Emitter<LiveDeviceEvent>();

  constructor(private readonly options: MemoryDeviceAdapterOptions = {}) {
    this.id = options.id ?? "memory-device";
    this.kind = options.kind ?? "other";
    this.label = options.label ?? "Memory device";
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
  }

  async connect(): Promise<void> {
    this.connected = true;
    this.events.emit({ type: "connected" });
  }
  async disconnect(): Promise<void> {
    this.connected = false;
    this.capturing = false;
    this.events.emit({ type: "disconnected" });
  }
  async startSession(): Promise<void> {
    this.capturing = true;
  }
  async stopSession(): Promise<void> {
    this.capturing = false;
  }

  pushAudio(chunk: AudioChunk): void {
    this.played.push(chunk);
  }
  flushAudio(info?: FlushInfo): void {
    this.flushes.push(info ?? { reason: "interrupt" });
  }
  notify(message: HostMessage): void {
    this.notifications.push(message);
  }

  onAudioFrame(listener: (frame: AudioFrame) => void): Unsubscribe {
    return this.audio.on(listener);
  }
  onVideoFrame(listener: (frame: VideoFrame) => void): Unsubscribe {
    return this.video.on(listener);
  }
  onSensorUpdate(listener: (update: SensorUpdate) => void): Unsubscribe {
    return this.sensors.on(listener);
  }
  onEvent(listener: (event: LiveDeviceEvent) => void): Unsubscribe {
    return this.events.on(listener);
  }

  listDeviceTools(): DeviceToolSpec[] {
    return this.capabilities.deviceTools ?? [];
  }

  async invokeDeviceTool(name: string, args: Record<string, unknown>, context: DeviceToolContext): Promise<unknown> {
    this.toolCalls.push({ name, args });
    const handler = this.options.toolHandlers?.[name];
    if (!handler) throw new Error(`no handler for device tool ${name}`);
    return handler(args, context);
  }

  // Simulation inputs -------------------------------------------------------

  emitAudio(pcm: Int16Array, sampleRate = 16_000): void {
    this.audio.emit({ pcm, sampleRate });
  }
  emitFrame(frame: VideoFrame): void {
    this.video.emit(frame);
  }
  emitSensor(update: SensorUpdate): void {
    this.sensors.emit(update);
  }
  emitEvent(event: LiveDeviceEvent): void {
    this.events.emit(event);
  }

  /** Total milliseconds of reply audio received for a response sequence (all when omitted). */
  playedMs(seq?: number): number {
    let samples = 0;
    for (const c of this.played) if (seq === undefined || c.seq === seq) samples += c.pcm.length;
    return (samples * 1000) / 24_000;
  }
}
