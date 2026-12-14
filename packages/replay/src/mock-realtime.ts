import type { AddressInfo } from "node:net";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToPcm16,
  concatPcm,
  EnergyVad,
  OpenAIRealtimeDriver,
  pcm16ToBytes,
  SPEAKER_SAMPLE_RATE,
  type Clock,
  type WebSocketFactory,
  type WebSocketLike,
} from "@glasses-live/core";
import { WebSocketServer, type WebSocket } from "ws";
import { isCameraPausedNote, think } from "./brain.js";
import { identifyUtterance, jpegLabel, type Fixtures } from "./fixtures.js";
import { replyTone } from "./mock-composed.js";

type Json = Record<string, any>;

/** Lane A timings of the simulated Realtime service. */
export const MOCK_REALTIME_TIMING = {
  transcriptionMs: 120,
  firstAudioMs: 240,
  msPerChar: 55,
  chunkMs: 100,
  chunkEveryMs: 70,
  toolCallMs: 200,
};

type Item =
  | { id: string; kind: "image"; label: string }
  | { id: string; kind: "note"; text: string }
  | { id: string; kind: "sensors"; text: string }
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string }
  | { id: string; kind: "tool_output"; callId: string; output: string };

interface ActiveResponse {
  id: string;
  timer: unknown;
}

/**
 * A simulated Realtime model service speaking the subset of the OpenAI
 * Realtime event protocol that `OpenAIRealtimeDriver` uses: audio appends with
 * server VAD, input transcription, image and text items, function calls,
 * streamed audio and transcript deltas, `response.cancel` and
 * `conversation.item.truncate`. Answers come from `think()` using exactly the
 * items the driver sent.
 */
export class MockRealtimeSession {
  readonly truncations: Array<{ itemId: string; audioEndMs: number }> = [];
  readonly cancels: string[] = [];
  private readonly vad = new EnergyVad({ sampleRate: SPEAKER_SAMPLE_RATE });
  private readonly preRoll: Int16Array[] = [];
  private utterance: Int16Array[] | null = null;
  private items: Item[] = [];
  private tools: string[] = [];
  private audioOut = true;
  private active: ActiveResponse | null = null;
  private readonly callNames = new Map<string, string>();
  private counter = 0;
  private closed = false;
  private pendingTimers = new Set<unknown>();

  constructor(
    private readonly clock: Clock,
    private readonly fixtures: Fixtures,
    private readonly sendJson: (event: Json) => void,
  ) {}

  receive(raw: string): void {
    if (this.closed) return;
    let ev: Json;
    try {
      ev = JSON.parse(raw) as Json;
    } catch {
      this.send({ type: "error", error: { type: "invalid_request_error", code: "invalid_json" } });
      return;
    }
    switch (ev.type) {
      case "session.update":
        this.tools = ((ev.session?.tools as Json[] | undefined) ?? []).map((t) => String(t.name));
        this.audioOut = ((ev.session?.output_modalities as string[] | undefined) ?? ["audio"]).includes("audio");
        this.send({ type: "session.updated", session: { id: "sess_replay" } });
        return;
      case "input_audio_buffer.append":
        this.onAudio(bytesToPcm16(base64ToBytes(String(ev.audio))));
        return;
      case "conversation.item.create":
        this.onItem(ev.item as Json);
        return;
      case "conversation.item.delete":
        this.items = this.items.filter((i) => i.id !== ev.item_id);
        this.send({ type: "conversation.item.deleted", item_id: ev.item_id });
        return;
      case "conversation.item.truncate":
        this.truncations.push({ itemId: String(ev.item_id), audioEndMs: Number(ev.audio_end_ms) });
        this.send({ type: "conversation.item.truncated", item_id: ev.item_id, audio_end_ms: ev.audio_end_ms });
        return;
      case "response.create":
        this.respond();
        return;
      case "response.cancel":
        if (!this.active) this.send({ type: "error", error: { type: "invalid_request_error", code: "response_cancel_not_active" } });
        else this.cancel("client_cancelled");
        return;
      default:
        return;
    }
  }

  close(): void {
    this.closed = true;
    for (const t of this.pendingTimers) this.clock.clearTimeout(t);
    this.pendingTimers.clear();
    this.active = null;
  }

  // -------------------------------------------------------------------------

  private send(event: Json): void {
    if (!this.closed) this.sendJson(event);
  }

  private later(ms: number, fn: () => void): unknown {
    const handle = this.clock.setTimeout(() => {
      this.pendingTimers.delete(handle);
      if (!this.closed) fn();
    }, ms);
    this.pendingTimers.add(handle);
    return handle;
  }

  private nextId(prefix: string): string {
    return `${prefix}_${++this.counter}`;
  }

  private onAudio(pcm: Int16Array): void {
    if (this.utterance) this.utterance.push(pcm);
    else {
      this.preRoll.push(pcm);
      while (this.preRoll.length > 15) this.preRoll.shift();
    }
    for (const e of this.vad.process(pcm)) {
      if (e.type === "speech_started") {
        this.utterance = this.preRoll.splice(0);
        this.send({ type: "input_audio_buffer.speech_started", audio_start_ms: Math.round(e.atMs) });
        // interrupt_response: true — the service stops its own reply when the user talks.
        if (this.active) this.cancel("turn_detected");
      } else if (this.utterance) {
        const clip = concatPcm(this.utterance);
        this.utterance = null;
        const itemId = this.nextId("item_user");
        this.send({ type: "input_audio_buffer.speech_stopped", audio_end_ms: Math.round(e.atMs), item_id: itemId });
        this.send({ type: "input_audio_buffer.committed", item_id: itemId });
        this.later(MOCK_REALTIME_TIMING.transcriptionMs, () => {
          const text = identifyUtterance(clip, SPEAKER_SAMPLE_RATE, this.fixtures)?.text ?? "";
          this.send({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, content_index: 0, transcript: text });
          if (!text) return;
          this.items.push({ id: itemId, kind: "user", text });
          this.respond();
        });
      }
    }
  }

  private onItem(item: Json): void {
    const id = String(item.id ?? this.nextId("item"));
    if (item.type === "function_call_output") {
      this.items.push({ id, kind: "tool_output", callId: String(item.call_id), output: String(item.output) });
    } else if (item.type === "message") {
      for (const part of (item.content as Json[] | undefined) ?? []) {
        if (part.type === "input_image") {
          const b64 = String(part.image_url).replace(/^data:image\/jpeg;base64,/, "");
          this.items.push({ id, kind: "image", label: jpegLabel(base64ToBytes(b64)) ?? "frame without a label" });
        } else if (part.type === "input_text") {
          const text = String(part.text);
          this.items.push(text.startsWith("[device sensors] ") ? { id, kind: "sensors", text } : { id, kind: "note", text });
        }
      }
    }
    this.send({ type: "conversation.item.created", item: { id } });
  }

  private respond(): void {
    if (this.active) this.cancel("superseded");
    let lastUser = -1;
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i]?.kind === "user") {
        lastUser = i;
        break;
      }
    }
    const user = this.items[lastUser];
    let imageLabel: string | null = null;
    let cameraPaused = false;
    let sensorsText: string | undefined;
    for (const item of this.items) {
      if (item.kind === "image") {
        imageLabel = item.label;
        cameraPaused = false;
      } else if (item.kind === "note" && isCameraPausedNote(item.text)) {
        imageLabel = null;
        cameraPaused = true;
      } else if (item.kind === "sensors") sensorsText = item.text;
    }
    const toolResults = this.items
      .slice(lastUser + 1)
      .filter((i): i is Extract<Item, { kind: "tool_output" }> => i.kind === "tool_output")
      .map((i) => ({ name: this.callNames.get(i.callId) ?? "unknown", result: safeJson(i.output) }));
    const out = think({
      userText: user?.kind === "user" ? user.text : "",
      imageLabel,
      cameraPaused,
      ...(sensorsText ? { sensorsText } : {}),
      tools: this.tools,
      toolResults,
    });

    const id = this.nextId("resp");
    const active: ActiveResponse = { id, timer: null };
    this.active = active;
    this.send({ type: "response.created", response: { id, status: "in_progress" } });

    if ("toolCall" in out) {
      active.timer = this.later(MOCK_REALTIME_TIMING.toolCallMs, () => {
        const callId = this.nextId("call");
        this.callNames.set(callId, out.toolCall.name);
        this.active = null;
        this.send({
          type: "response.done",
          response: {
            id,
            status: "completed",
            output: [{ type: "function_call", id: this.nextId("item_fc"), call_id: callId, name: out.toolCall.name, arguments: JSON.stringify(out.toolCall.arguments) }],
          },
        });
      });
      return;
    }

    const text = out.text;
    const itemId = this.nextId("item_asst");
    const t = MOCK_REALTIME_TIMING;
    const rate = SPEAKER_SAMPLE_RATE;
    const total = this.audioOut ? Math.round((t.msPerChar * text.length * rate) / 1000) : 0;
    const chunk = Math.round((t.chunkMs * rate) / 1000);
    const chunks = Math.max(1, Math.ceil(total / chunk));
    let sentChars = 0;
    const step = (k: number) => {
      if (this.active !== active) return;
      const upto = Math.ceil(((k + 1) * text.length) / chunks);
      if (upto > sentChars) {
        const delta = text.slice(sentChars, upto);
        sentChars = upto;
        this.send({ type: this.audioOut ? "response.output_audio_transcript.delta" : "response.output_text.delta", response_id: id, item_id: itemId, delta });
      }
      if (this.audioOut) {
        const offset = k * chunk;
        const pcm = replyTone(offset, Math.min(chunk, total - offset), rate);
        this.send({ type: "response.output_audio.delta", response_id: id, item_id: itemId, delta: bytesToBase64(pcm16ToBytes(pcm)) });
      }
      if (k + 1 < chunks) {
        active.timer = this.later(t.chunkEveryMs, () => step(k + 1));
        return;
      }
      this.active = null;
      this.items.push({ id: itemId, kind: "assistant", text });
      this.send({ type: "response.done", response: { id, status: "completed", output: [{ type: "message", id: itemId, role: "assistant" }] } });
    };
    active.timer = this.later(t.firstAudioMs, () => step(0));
  }

  private cancel(reason: string): void {
    const a = this.active;
    if (!a) return;
    this.active = null;
    this.clock.clearTimeout(a.timer);
    this.pendingTimers.delete(a.timer);
    this.cancels.push(reason);
    this.send({ type: "response.done", response: { id: a.id, status: "cancelled", status_details: { reason }, output: [] } });
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------------------
// In-process transport
// ---------------------------------------------------------------------------

/** Client end of an in-memory socket whose server end is a `MockRealtimeSession`. */
class MemoryRealtimeSocket implements WebSocketLike {
  readyState = 0;
  binaryType?: string;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly session: MockRealtimeSession;

  constructor(clock: Clock, fixtures: Fixtures) {
    this.session = new MockRealtimeSession(clock, fixtures, (event) => {
      const data = JSON.stringify(event);
      queueMicrotask(() => {
        if (this.readyState === 1) this.onmessage?.({ data });
      });
    });
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 1) throw new Error("socket is not open");
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    queueMicrotask(() => this.session.receive(text));
  }

  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.session.close();
    queueMicrotask(() => this.onclose?.({ code }));
  }
}

export interface MemoryRealtimeService {
  factory: WebSocketFactory;
  /** Every connection ever opened, newest last. */
  readonly sockets: ReadonlyArray<{ readonly readyState: number; readonly session: MockRealtimeSession }>;
  openSockets(): number;
}

export function createMemoryRealtimeService(clock: Clock, fixtures: Fixtures): MemoryRealtimeService {
  const sockets: MemoryRealtimeSocket[] = [];
  return {
    sockets,
    factory: () => {
      const s = new MemoryRealtimeSocket(clock, fixtures);
      sockets.push(s);
      return s;
    },
    openSockets: () => sockets.filter((s) => s.readyState !== 3).length,
  };
}

/** The real Lane A driver connected to the simulated Realtime service. */
export function createMockRealtimeDriver(service: MemoryRealtimeService): OpenAIRealtimeDriver {
  return new OpenAIRealtimeDriver({ apiKey: "replay-mock-not-a-key", webSocketFactory: service.factory });
}

// ---------------------------------------------------------------------------
// Network transport (used behind the bridge)
// ---------------------------------------------------------------------------

export interface MockRealtimeServer {
  readonly url: string;
  /** Provider connections currently open on the server side. */
  openConnections(): number;
  readonly sessions: MockRealtimeSession[];
  close(): Promise<void>;
}

/** The simulated Realtime service on a localhost WebSocket port. */
export async function startMockRealtimeServer(clock: Clock, fixtures: Fixtures): Promise<MockRealtimeServer> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => {
    wss.once("listening", () => resolve());
    wss.once("error", reject);
  });
  const sessions: MockRealtimeSession[] = [];
  wss.on("connection", (ws: WebSocket) => {
    const session = new MockRealtimeSession(clock, fixtures, (event) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
    });
    sessions.push(session);
    ws.on("message", (data, isBinary) => {
      if (!isBinary) session.receive(String(data));
    });
    ws.on("close", () => session.close());
    ws.on("error", () => session.close());
  });
  const port = (wss.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/v1/realtime`,
    sessions,
    openConnections: () => wss.clients.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}
