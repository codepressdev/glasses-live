import { randomBytes } from "node:crypto";
import {
  decodeBinary,
  decodeHostMessage,
  encodeMessage,
  encodeMicAudio,
  encodeVideoFrame,
  LiveDeviceSession,
  ManualClock,
  MemoryDeviceAdapter,
  pcm16ToBytes,
  systemClock,
  type AudioChunk,
  type Clock,
  type DeviceToolContext,
  type DriverContext,
  type FlushInfo,
  type HostMessage,
  type InterruptInfo,
  type Lane,
  type ModelDriver,
  type TurnContext,
  type WebSocketFactory,
  type WebSocketLike,
} from "@glasses-live/core";
import { createBridgeServer, nodeWebSocketFactory, type BridgeServer } from "@glasses-live/bridge";
import { WebSocket } from "ws";
import { jpegLabel, loadFixtures } from "./fixtures.js";
import { startMockRealtimeServer, type MockRealtimeServer } from "./mock-realtime.js";
import type { DeviceProfile } from "./profiles.js";
import { SimSpeaker, Trace } from "./trace.js";

/** One simulated device + host + model, driven tick by tick by the runner. */
export interface Rig {
  readonly clock: Clock;
  readonly trace: Trace;
  readonly speaker: SimSpeaker;
  /** Advance the run's time (fake clock) or wait (real clock). */
  tick(ms: number): Promise<void>;
  start(): Promise<void>;
  sendAudio(pcm: Int16Array): void;
  sendFrame(jpeg: Uint8Array, capturedAtMs: number): void;
  sendTelemetry(key: string, data: Record<string, unknown>, ttlMs?: number): void;
  reportPlayback(seq: number, playedMs: number): void;
  requestStop(): void;
  drop(): void;
  /** Host session stopped and every provider connection closed. */
  isTornDown(): boolean;
  /** End the run cleanly and record leaked sockets in the trace. */
  finish(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

const SUB_STEP_MS = 5;

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Fake time: fire due timers in 5 ms steps and let every promise settle between steps. */
export async function advanceManual(clock: ManualClock, ms: number): Promise<void> {
  let left = ms;
  while (left > 0) {
    const step = Math.min(SUB_STEP_MS, left);
    clock.advance(step);
    left -= step;
    await nextMacrotask();
  }
}

async function realSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Socket accounting
// ---------------------------------------------------------------------------

/** Wraps a WebSocket factory and remembers every socket it opened. */
export function trackSockets(inner: WebSocketFactory): { factory: WebSocketFactory; open(): number } {
  const sockets: WebSocketLike[] = [];
  return {
    factory: (url, options) => {
      const s = inner(url, options);
      sockets.push(s);
      return s;
    },
    open: () => sockets.filter((s) => s.readyState !== 3).length,
  };
}

// ---------------------------------------------------------------------------
// In-process rig
// ---------------------------------------------------------------------------

/** Records what the session hands the real driver: the model-bound context. */
export class RecordingDriver implements ModelDriver {
  readonly lane: Lane;
  readonly provider: string;
  readonly model: string;
  readonly inputSampleRate: number;

  constructor(
    private readonly inner: ModelDriver,
    private readonly clock: Clock,
    private readonly trace: Trace,
  ) {
    this.lane = inner.lane;
    this.provider = inner.provider;
    this.model = inner.model;
    this.inputSampleRate = inner.inputSampleRate;
    trace.contextsObserved = true;
  }

  start(context: DriverContext): Promise<void> {
    return this.inner.start(context);
  }
  stop(): Promise<void> {
    return this.inner.stop();
  }
  sendAudio(pcm: Int16Array): void {
    this.inner.sendAudio(pcm);
  }
  speechStarted(): void {
    this.inner.speechStarted();
  }
  speechEnded(): void {
    this.inner.speechEnded();
  }
  addContext(context: TurnContext): void {
    this.trace.contexts.push({
      at: this.clock.now(),
      images: context.images.map((i) => ({ ageMs: i.ageMs, bytes: i.jpeg.length, label: jpegLabel(i.jpeg) })),
      notes: [...context.notes],
      ...(context.sensorsText ? { sensorsText: context.sensorsText } : {}),
    });
    this.inner.addContext(context);
  }
  interrupt(info: InterruptInfo): void {
    this.inner.interrupt(info);
  }
}

/** An in-process device whose speaker, tools and telemetry are simulated on the run's clock. */
class ReplayDeviceAdapter extends MemoryDeviceAdapter {
  constructor(
    profile: DeviceProfile,
    private readonly clock: Clock,
    private readonly speaker: SimSpeaker,
    trace: Trace,
  ) {
    super({
      id: `replay-${profile.id}`,
      kind: profile.kind,
      label: profile.name,
      capabilities: profile.capabilities,
      toolHandlers: Object.fromEntries(
        Object.entries(profile.tools).map(([name, effect]) => [
          name,
          async (args: Record<string, unknown>, ctx: DeviceToolContext) => {
            await clockDelay(clock, effect.latencyMs, ctx.signal);
            trace.tools.push({ at: clock.now(), name, args, ok: true });
            if (effect.telemetry) {
              trace.telemetry.push({ at: clock.now(), ...effect.telemetry });
              this.emitSensor({ key: effect.telemetry.key, data: effect.telemetry.data, capturedAtMs: clock.now() });
            }
            return effect.result;
          },
        ]),
      ),
    });
  }

  override pushAudio(chunk: AudioChunk): void {
    this.speaker.enqueue(this.clock.now(), chunk.seq, chunk.pcm.length);
  }

  override flushAudio(info?: FlushInfo): void {
    this.speaker.flush(this.clock.now(), info ?? { reason: "interrupt" });
  }

  override notify(_message: HostMessage): void {}
}

function clockDelay(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = clock.setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clock.clearTimeout(t);
        reject(new Error("tool call aborted"));
      },
      { once: true },
    );
  });
}

export interface MemoryRigOptions {
  profile: DeviceProfile;
  /** Fake clock for mock runs; omitted means real time (live runs). */
  clock?: ManualClock;
  /** Build the model driver on the rig's clock. */
  driver: (clock: Clock) => ModelDriver;
  /** Provider sockets still open (for teardown and leak checks). */
  openProviderSockets: () => number;
}

export function createMemoryRig(options: MemoryRigOptions): Rig {
  const manual = options.clock ?? null;
  const clock: Clock = manual ?? systemClock;
  const trace = new Trace();
  const speaker = new SimSpeaker();
  const adapter = new ReplayDeviceAdapter(options.profile, clock, speaker, trace);
  const driver = new RecordingDriver(options.driver(clock), clock, trace);
  const session = new LiveDeviceSession({ adapter, driver, clock });
  session.onEvent((msg) => trace.events.push({ at: clock.now(), msg }));

  return {
    clock,
    trace,
    speaker,
    tick: (ms) => (manual ? advanceManual(manual, ms) : realSleep(ms)),
    async start() {
      await session.connect();
      await session.start();
    },
    sendAudio: (pcm) => adapter.emitAudio(pcm, 16_000),
    sendFrame: (jpeg, capturedAtMs) => adapter.emitFrame({ jpeg, capturedAtMs }),
    sendTelemetry: (key, data, ttlMs) => {
      trace.telemetry.push({ at: clock.now(), key, data });
      adapter.emitSensor({ key, data, capturedAtMs: clock.now(), ...(ttlMs !== undefined ? { ttlMs } : {}) });
    },
    reportPlayback: (seq, playedMs) => adapter.emitEvent({ type: "playback.progress", seq, playedMs }),
    requestStop: () => adapter.emitEvent({ type: "session.stop.requested" }),
    drop: () => {
      // The link to the phone vanished: the adapter reports a disconnect, nothing is said goodbye.
      adapter.connected = false;
      adapter.emitEvent({ type: "disconnected", reason: "link lost" });
    },
    isTornDown: () => session.currentState === "stopped" && options.openProviderSockets() === 0,
    async finish() {
      await session.dispose();
      const deadline = clock.now() + 2_000;
      while (options.openProviderSockets() > 0 && clock.now() < deadline) await (manual ? advanceManual(manual, 20) : realSleep(20));
      trace.leakedSockets = options.openProviderSockets();
    },
  };
}

// ---------------------------------------------------------------------------
// Bridge rig: real WebSockets end to end
// ---------------------------------------------------------------------------

export interface BridgeRigOptions {
  profile: DeviceProfile;
  lane: Lane;
}

function tcpHandles(): number {
  return process.getActiveResourcesInfo().filter((r) => r === "TCPSocketWrap").length;
}

/**
 * The device is a protocol-v1 WebSocket client; the host is the real
 * `@glasses-live/bridge` server on localhost. The composed lane uses the
 * bridge's own `--mock` pipeline; the realtime lane uses the real
 * `OpenAIRealtimeDriver` dialling a simulated Realtime service on another
 * localhost port. Everything runs on real time and real sockets, so socket
 * leaks and teardown latency are measured, not modelled.
 */
export async function createBridgeRig(options: BridgeRigOptions): Promise<Rig> {
  const clock = systemClock;
  const trace = new Trace();
  const speaker = new SimSpeaker();
  const baselineTcp = tcpHandles();
  const token = randomBytes(24).toString("base64url");
  let provider: MockRealtimeServer | null = null;
  const tracked = trackSockets((url, opts) => nodeWebSocketFactory(provider ? provider.url : url, opts));
  let hostSession: LiveDeviceSession | null = null;
  let hostStopped = false;
  let bridge: BridgeServer;
  if (options.lane === "realtime") {
    provider = await startMockRealtimeServer(clock, loadFixtures());
    bridge = createBridgeServer({
      token,
      // Selects the realtime driver; the socket goes to the simulated service, so no key is used.
      env: { OPENAI_API_KEY: "replay-mock-not-a-key" },
      deps: { webSocketFactory: tracked.factory },
      onSession: (s) => observe(s),
    });
  } else {
    bridge = createBridgeServer({ token, mock: true, onSession: (s) => observe(s) });
  }
  function observe(s: LiveDeviceSession) {
    hostSession = s;
    s.onEvent((m) => {
      if (m.type === "state" && m.state === "stopped") hostStopped = true;
    });
  }
  const address = await bridge.listen(0, "127.0.0.1");
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/v1/session`, { headers: { Authorization: `Bearer ${token}` } });
  ws.binaryType = "arraybuffer";
  const caps = options.profile.capabilities;

  ws.on("message", (data: ArrayBuffer | Buffer, isBinary: boolean) => {
    const now = clock.now();
    if (isBinary) {
      const decoded = decodeBinary(new Uint8Array(data as ArrayBuffer));
      if (decoded.ok && decoded.message.kind === "speaker") speaker.enqueue(now, decoded.message.seq, decoded.message.pcm.length / 2);
      return;
    }
    const decoded = decodeHostMessage(String(data));
    if (!decoded.ok) return;
    const msg = decoded.message;
    trace.events.push({ at: now, msg });
    if (msg.type === "playback.flush") speaker.flush(now, msg.seq !== undefined ? { seq: msg.seq, reason: msg.reason } : { reason: msg.reason });
    if (msg.type === "device.tool_call") void runTool(msg.callId, msg.name, msg.arguments);
  });
  ws.on("error", () => {});

  async function runTool(callId: string, name: string, args: Record<string, unknown>) {
    const effect = options.profile.tools[name];
    if (!effect) {
      send({ type: "device.tool_result", callId, ok: false, error: `unknown tool ${name}` });
      return;
    }
    await realSleep(effect.latencyMs);
    trace.tools.push({ at: clock.now(), name, args, ok: true });
    send({ type: "device.tool_result", callId, ok: true, result: effect.result });
    if (effect.telemetry) sendTelemetry(effect.telemetry.key, effect.telemetry.data);
  }

  function send(message: unknown) {
    if (ws.readyState === ws.OPEN) ws.send(encodeMessage(message as HostMessage));
  }
  function sendBinary(bytes: Uint8Array) {
    if (ws.readyState === ws.OPEN) ws.send(bytes);
  }
  function sendTelemetry(key: string, data: Record<string, unknown>, ttlMs?: number) {
    trace.telemetry.push({ at: clock.now(), key, data });
    send({ type: "sensor.update", key, data, capturedAtMs: clock.now(), ...(ttlMs !== undefined ? { ttlMs } : {}) });
  }
  async function waitUntil(cond: () => boolean, ms: number, what: string) {
    const deadline = clock.now() + ms;
    while (!cond()) {
      if (clock.now() > deadline) throw new Error(`bridge rig: timed out waiting for ${what}`);
      await realSleep(5);
    }
  }
  const openProvider = () => (provider ? provider.openConnections() + tracked.open() : 0);

  return {
    clock,
    trace,
    speaker,
    tick: realSleep,
    async start() {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      send({
        type: "hello",
        protocol: 1,
        device: { id: `replay-${options.profile.id}`, kind: options.profile.kind, name: options.profile.name, capabilities: caps },
        preferences: options.lane === "realtime" ? { provider: "openai-realtime", lane: "realtime" } : { provider: "mock" },
      });
      await waitUntil(() => trace.events.some((e) => e.msg.type === "state" && e.msg.state === "ready"), 5_000, "ready");
      send({ type: "session.start" });
      await waitUntil(() => trace.events.some((e) => e.msg.type === "state" && e.msg.state === "listening"), 5_000, "listening");
    },
    sendAudio: (pcm) => sendBinary(encodeMicAudio(pcm16ToBytes(pcm))),
    sendFrame: (jpeg, capturedAtMs) => sendBinary(encodeVideoFrame(capturedAtMs, jpeg)),
    sendTelemetry,
    reportPlayback: (seq, playedMs) => send({ type: "playback.progress", seq, playedMs: Math.round(playedMs) }),
    requestStop: () => send({ type: "session.stop" }),
    // Abrupt loss: destroy the TCP connection without a WebSocket close frame.
    drop: () => ws.terminate(),
    isTornDown: () => (hostStopped || hostSession?.currentState === "stopped") && openProvider() === 0,
    async finish() {
      if (ws.readyState === ws.OPEN) ws.close(1000, "replay finished");
      const leaks = () =>
        bridge.activeSessions + openProvider() + (ws.readyState === ws.CLOSED ? 0 : 1) + Math.max(0, tcpHandles() - baselineTcp);
      const deadline = clock.now() + 2_000;
      while (leaks() > 0 && clock.now() < deadline) await realSleep(10);
      trace.leakedSockets = leaks();
      await bridge.close();
      await provider?.close();
    },
  };
}
