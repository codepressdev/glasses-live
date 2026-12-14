import {
  decodeBinary,
  decodeDeviceMessage,
  encodeMessage,
  encodeSpeakerAudio,
  MIC_SAMPLE_RATE,
  resolveDevice,
  type DeviceCapabilities,
  type DeviceDescriptor,
  type DeviceToolSpec,
  type HostMessage,
  type LiveDeviceKind,
  type SessionPreferences,
} from "@glasses-live/protocol";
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
import { systemClock, type Clock } from "./clock.js";
import { silentLogger, type Logger } from "./logger.js";
import { bytesToPcm16, pcm16ToBytes } from "./pcm.js";
import { defaultWebSocketFactory, messageData, waitForOpen, WS_OPEN, type WebSocketFactory, type WebSocketLike } from "./websocket.js";

export interface BridgeRemoteDeviceAdapterOptions {
  /** Dial a protocol-v1 device (LAN / Tailscale). Ignored when `socket` is given. */
  url?: string;
  /** Bearer token sent as `Authorization` when dialing. */
  token?: string;
  webSocketFactory?: WebSocketFactory;
  /** An already-accepted socket (server side, e.g. the bridge). */
  socket?: WebSocketLike;
  /** How long to wait for the device's `hello`. */
  helloTimeoutMs?: number;
  clock?: Clock;
  logger?: Logger;
}

interface PendingTool {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * A `LiveDeviceAdapter` for any device that speaks protocol v1 over a
 * WebSocket. Works in both directions: a host can dial a device (`url`) or
 * wrap a socket a device opened to it (`socket`). Media and telemetry are
 * dropped unless a session is running.
 */
export class BridgeRemoteDeviceAdapter implements LiveDeviceAdapter {
  private socket: WebSocketLike | null;
  private descriptor: DeviceDescriptor = resolveDevice(undefined);
  private prefs: SessionPreferences | undefined;
  private helloSeen = false;
  private helloWaiters: Array<() => void> = [];
  private capturing = false;
  private deviceStarted = false;
  private deviceStopped = false;
  private inbox: Promise<void> = Promise.resolve();
  private readonly audio = new Emitter<AudioFrame>();
  private readonly video = new Emitter<VideoFrame>();
  private readonly sensors = new Emitter<SensorUpdate>();
  private readonly events = new Emitter<LiveDeviceEvent>();
  private readonly pending = new Map<string, PendingTool>();
  private readonly clock: Clock;
  private readonly logger: Logger;
  private toolCounter = 0;
  /** Packets refused by the capture gate. */
  readonly dropped = { audio: 0, frames: 0, sensors: 0 };

  constructor(private readonly options: BridgeRemoteDeviceAdapterOptions) {
    this.socket = options.socket ?? null;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? silentLogger;
    if (this.socket) this.attach(this.socket);
  }

  get id(): string {
    return this.descriptor.id;
  }
  get kind(): LiveDeviceKind {
    return this.descriptor.kind;
  }
  get label(): string {
    return this.descriptor.name;
  }
  get capabilities(): DeviceCapabilities {
    return this.descriptor.capabilities;
  }
  /** Model / lane / voice preferences from the device's hello. */
  get preferences(): SessionPreferences | undefined {
    return this.prefs;
  }
  get isCapturing(): boolean {
    return this.capturing;
  }

  async connect(): Promise<void> {
    if (!this.socket) {
      if (!this.options.url) throw new Error("BridgeRemoteDeviceAdapter needs a url or a socket");
      const factory = this.options.webSocketFactory ?? defaultWebSocketFactory;
      const socket = factory(this.options.url, this.options.token ? { headers: { Authorization: `Bearer ${this.options.token}` } } : {});
      this.socket = socket;
      this.attach(socket);
      await waitForOpen(socket);
    }
    await this.waitForHello();
    this.events.emit({ type: "connected" });
  }

  async disconnect(): Promise<void> {
    this.capturing = false;
    this.socket?.close(1000, "disconnect");
  }

  async startSession(): Promise<void> {
    this.capturing = true;
    if (!this.deviceStarted) this.send({ type: "session.start" });
    this.deviceStarted = false;
    this.deviceStopped = false;
  }

  async stopSession(): Promise<void> {
    this.capturing = false;
    if (!this.deviceStopped) this.send({ type: "session.stop" });
    this.deviceStopped = false;
  }

  pushAudio(chunk: AudioChunk): void {
    this.sendBinary(encodeSpeakerAudio(chunk.seq, pcm16ToBytes(chunk.pcm)));
  }

  flushAudio(info?: FlushInfo): void {
    this.send({ type: "playback.flush", reason: info?.reason ?? "interrupt", ...(info?.seq !== undefined ? { seq: info.seq } : {}) });
  }

  notify(message: HostMessage): void {
    this.send(message);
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

  invokeDeviceTool(name: string, args: Record<string, unknown>, context: DeviceToolContext): Promise<unknown> {
    const callId = context.callId || `dev-${++this.toolCounter}`;
    return new Promise((resolve, reject) => {
      if (context.signal.aborted) return reject(new Error("tool call aborted"));
      const onAbort = () => {
        this.pending.delete(callId);
        reject(new Error("tool call aborted"));
      };
      context.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(callId, { resolve, reject, cleanup: () => context.signal.removeEventListener("abort", onAbort) });
      if (!this.send({ type: "device.tool_call", callId, name, arguments: args })) {
        this.settleTool(callId, () => reject(new Error("device is not connected")));
      }
    });
  }

  // -------------------------------------------------------------------------

  private waitForHello(): Promise<void> {
    if (this.helloSeen) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        this.helloWaiters = this.helloWaiters.filter((w) => w !== done);
        reject(new Error("device did not send hello"));
      }, this.options.helloTimeoutMs ?? 10_000);
      const done = () => {
        this.clock.clearTimeout(timer);
        resolve();
      };
      this.helloWaiters.push(done);
    });
  }

  private attach(socket: WebSocketLike): void {
    socket.binaryType = "arraybuffer";
    socket.onmessage = (ev) => {
      this.inbox = this.inbox
        .then(async () => this.handle(await messageData(ev.data)))
        .catch(() => this.logger.warn("remote_device.bad_message"));
    };
    socket.onclose = () => {
      this.capturing = false;
      for (const id of this.pending.keys()) this.settleTool(id, (p) => p.reject(new Error("device disconnected")));
      this.events.emit({ type: "disconnected" });
    };
    socket.onerror = () => this.logger.warn("remote_device.socket_error");
  }

  private handle(data: string | Uint8Array): void {
    if (typeof data !== "string") return this.handleBinary(data);
    const decoded = decodeDeviceMessage(data);
    if (!decoded.ok) {
      this.send({ type: "error", code: "bad_message", message: decoded.error });
      this.events.emit({ type: "error", code: "bad_message", message: decoded.error });
      return;
    }
    const m = decoded.message;
    switch (m.type) {
      case "hello":
        if (this.helloSeen) return;
        this.helloSeen = true;
        this.descriptor = resolveDevice(m);
        this.prefs = m.preferences;
        this.logger.info("remote_device.hello", { kind: this.descriptor.kind, tools: this.descriptor.capabilities.deviceTools?.length ?? 0 });
        for (const w of this.helloWaiters.splice(0)) w();
        return;
      case "session.start":
        this.deviceStarted = true;
        this.events.emit({ type: "session.start.requested" });
        return;
      case "session.stop":
        this.deviceStopped = true;
        this.events.emit({ type: "session.stop.requested" });
        return;
      case "sensor.update": {
        if (!this.capturing || !this.capabilities.sensorIn) return void this.dropped.sensors++;
        const update: SensorUpdate = { key: m.key, capturedAtMs: m.capturedAtMs, data: m.data };
        if (m.ttlMs !== undefined) update.ttlMs = m.ttlMs;
        this.sensors.emit(update);
        return;
      }
      case "device.tool_result":
        this.settleTool(m.callId, (p) => (m.ok ? p.resolve(m.result) : p.reject(new Error(m.error ?? "device tool failed"))));
        return;
      case "playback.progress":
        this.events.emit({ type: "playback.progress", seq: m.seq, playedMs: m.playedMs });
        return;
      case "interrupt":
        this.events.emit({ type: "interrupt" });
        return;
    }
  }

  private handleBinary(bytes: Uint8Array): void {
    const decoded = decodeBinary(bytes);
    if (!decoded.ok) {
      this.send({ type: "error", code: "bad_binary", message: decoded.error });
      return;
    }
    const p = decoded.message;
    if (p.kind === "mic") {
      if (!this.capturing || !this.capabilities.audioIn) return void this.dropped.audio++;
      this.audio.emit({ pcm: bytesToPcm16(p.pcm), sampleRate: MIC_SAMPLE_RATE });
    } else if (p.kind === "frame") {
      if (!this.capturing || !this.capabilities.videoIn) return void this.dropped.frames++;
      this.video.emit({ jpeg: p.jpeg.slice(), capturedAtMs: p.capturedAtMs });
    } else {
      this.send({ type: "error", code: "bad_direction", message: "speaker audio is host-to-device only" });
    }
  }

  private settleTool(callId: string, fn: (p: PendingTool) => void): void {
    const p = this.pending.get(callId);
    if (!p) return;
    this.pending.delete(callId);
    p.cleanup();
    fn(p);
  }

  private send(message: HostMessage | { type: "error"; code: string; message: string }): boolean {
    const s = this.socket;
    if (!s || s.readyState !== WS_OPEN) return false;
    s.send(encodeMessage(message as HostMessage));
    return true;
  }

  private sendBinary(bytes: Uint8Array): boolean {
    const s = this.socket;
    if (!s || s.readyState !== WS_OPEN) return false;
    s.send(bytes);
    return true;
  }
}
