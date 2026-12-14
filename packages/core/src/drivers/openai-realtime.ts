import { MAX_HISTORY_IMAGES, SPEAKER_SAMPLE_RATE } from "@glasses-live/protocol";
import { heardPrefix } from "../chunker.js";
import { errorKind } from "../logger.js";
import { base64ToBytes, bytesToBase64, bytesToPcm16, durationMs, pcm16ToBytes } from "../pcm.js";
import { parseToolArguments } from "../tools.js";
import {
  defaultWebSocketFactory,
  messageData,
  WS_OPEN,
  type WebSocketFactory,
  type WebSocketLike,
} from "../websocket.js";
import type { DriverContext, InterruptInfo, ModelDriver, TurnContext } from "./types.js";

export interface OpenAIRealtimeDriverOptions {
  /** Long-lived key (server/bridge use only). */
  apiKey?: string;
  /** Short-lived client secret minted by a backend (phone use). Called on every start. */
  ephemeralKey?: string | (() => Promise<string>);
  model?: string;
  url?: string;
  webSocketFactory?: WebSocketFactory;
  /** Put the key in the WebSocket subprotocol instead of a header (browsers). */
  subprotocolAuth?: boolean;
  transcriptionModel?: string;
  turnDetection?: "server_vad" | "semantic_vad";
  maxImages?: number;
}

interface ResponseState {
  id: string;
  seq: number;
  itemId: string | null;
  text: string;
  audioMs: number;
  interrupted: boolean;
  done: boolean;
}

type Json = Record<string, unknown>;

/**
 * Lane A driver for the OpenAI Realtime API (`gpt-realtime`): 24 kHz PCM in
 * and out, `input_image` frames, function tools, server VAD and
 * `conversation.item.truncate` at the played position on barge-in.
 */
export class OpenAIRealtimeDriver implements ModelDriver {
  readonly lane = "realtime" as const;
  readonly provider = "openai-realtime";
  readonly model: string;
  readonly inputSampleRate = SPEAKER_SAMPLE_RATE;

  private ctx: DriverContext | null = null;
  private socket: WebSocketLike | null = null;
  private inbox: Promise<void> = Promise.resolve();
  private responses = new Map<number, ResponseState>();
  private byId = new Map<string, ResponseState>();
  private current: ResponseState | null = null;
  private seq = 0;
  private imageItems: string[] = [];
  private itemCounter = 0;
  private stopping = false;

  constructor(private readonly options: OpenAIRealtimeDriverOptions) {
    this.model = options.model ?? "gpt-realtime";
  }

  async start(ctx: DriverContext): Promise<void> {
    this.ctx = ctx;
    this.stopping = false;
    const key =
      typeof this.options.ephemeralKey === "function"
        ? await this.options.ephemeralKey()
        : (this.options.ephemeralKey ?? this.options.apiKey);
    if (!key) throw new Error("OpenAI Realtime needs apiKey or ephemeralKey");
    const base = this.options.url ?? "wss://api.openai.com/v1/realtime";
    const url = `${base}${base.includes("?") ? "&" : "?"}model=${encodeURIComponent(this.model)}`;
    const factory = this.options.webSocketFactory ?? defaultWebSocketFactory;
    const socket = this.options.subprotocolAuth
      ? factory(url, { protocols: ["realtime", `openai-insecure-api-key.${key}`] })
      : factory(url, { headers: { Authorization: `Bearer ${key}` } });
    this.socket = socket;
    socket.onmessage = (ev) => {
      this.inbox = this.inbox
        .then(async () => {
          const data = await messageData(ev.data);
          const text = typeof data === "string" ? data : new TextDecoder().decode(data);
          this.handle(JSON.parse(text) as Json);
        })
        .catch((err: unknown) => ctx.logger.warn("openai_realtime.bad_event", { error: errorKind(err) }));
    };
    socket.onclose = (ev) => {
      if (!this.stopping) {
        ctx.emit({ type: "error", code: "provider_closed", message: `Realtime connection closed (${ev.code ?? "?"})`, fatal: true });
      }
    };
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("OpenAI Realtime connection failed"));
    });
    socket.onerror = () => ctx.logger.warn("openai_realtime.socket_error");
    this.send({ type: "session.update", session: this.sessionConfig(ctx) });
    ctx.logger.info("openai_realtime.connected", { model: this.model });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.socket?.close(1000, "session stopped");
    this.socket = null;
    this.current = null;
    this.responses.clear();
    this.byId.clear();
    this.imageItems = [];
  }

  sendAudio(pcm: Int16Array): void {
    if (pcm.length === 0) return;
    if (!this.send({ type: "input_audio_buffer.append", audio: bytesToBase64(pcm16ToBytes(pcm)) })) return;
    this.ctx?.emit({ type: "usage", audioMs: durationMs(pcm.length, this.inputSampleRate) });
  }

  speechStarted(): void {}
  speechEnded(): void {}

  addContext(context: TurnContext): void {
    const texts = [...context.notes];
    if (context.sensorsText) texts.push(context.sensorsText);
    if (texts.length > 0) {
      this.send({
        type: "conversation.item.create",
        item: {
          id: this.itemId("ctx"),
          type: "message",
          role: "user",
          content: texts.map((text) => ({ type: "input_text", text })),
        },
      });
    }
    for (const image of context.images) {
      const id = this.itemId("img");
      this.send({
        type: "conversation.item.create",
        item: {
          id,
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: `data:image/jpeg;base64,${bytesToBase64(image.jpeg)}` }],
        },
      });
      this.imageItems.push(id);
    }
    const max = this.options.maxImages ?? MAX_HISTORY_IMAGES;
    while (this.imageItems.length > max) {
      const old = this.imageItems.shift() as string;
      this.send({ type: "conversation.item.delete", item_id: old });
    }
  }

  interrupt(info: InterruptInfo): void {
    const r = this.responses.get(info.responseSeq) ?? this.current;
    if (!r || r.interrupted) return;
    r.interrupted = true;
    if (!r.done) this.send({ type: "response.cancel" });
    const playedMs = Math.max(0, Math.min(Math.floor(info.playedMs), Math.floor(r.audioMs)));
    if (r.itemId) {
      this.send({ type: "conversation.item.truncate", item_id: r.itemId, content_index: 0, audio_end_ms: playedMs });
    }
    this.ctx?.emit({
      type: "transcript",
      turnId: r.id,
      role: "assistant",
      text: heardPrefix(r.text, playedMs, r.audioMs),
      final: true,
      interrupted: true,
    });
    this.ctx?.emit({ type: "response.done", responseSeq: r.seq });
    if (this.current === r) this.current = null;
    this.ctx?.emit({ type: "state", state: "listening" });
  }

  // -------------------------------------------------------------------------

  private sessionConfig(ctx: DriverContext): Json {
    const format = { type: "audio/pcm", rate: SPEAKER_SAMPLE_RATE };
    const input: Json = {
      format,
      transcription: { model: this.options.transcriptionModel ?? "gpt-4o-mini-transcribe", ...(ctx.language ? { language: ctx.language } : {}) },
      turn_detection: { type: this.options.turnDetection ?? "server_vad", create_response: true, interrupt_response: true },
    };
    return {
      type: "realtime",
      model: this.model,
      instructions: ctx.instructions,
      output_modalities: ctx.audioOut ? ["audio"] : ["text"],
      audio: { input, output: { format, ...(ctx.voice ? { voice: ctx.voice } : {}) } },
      tools: ctx.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })),
      tool_choice: "auto",
    };
  }

  private itemId(prefix: string): string {
    return `gl_${prefix}_${Date.now().toString(36)}_${(this.itemCounter++).toString(36)}`.slice(0, 32);
  }

  private send(event: Json): boolean {
    const s = this.socket;
    if (!s || s.readyState !== WS_OPEN) return false;
    s.send(JSON.stringify(event));
    return true;
  }

  private handle(ev: Json): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const type = ev.type as string;
    switch (type) {
      case "response.created": {
        const id = ((ev.response as Json | undefined)?.id as string) ?? `resp_${this.seq + 1}`;
        const r: ResponseState = { id, seq: ++this.seq, itemId: null, text: "", audioMs: 0, interrupted: false, done: false };
        this.responses.set(r.seq, r);
        this.byId.set(id, r);
        for (const k of this.responses.keys()) if (k < r.seq - 8) this.responses.delete(k);
        this.current = r;
        ctx.emit({ type: "stage", turnId: id, stage: "realtime", status: "started" });
        ctx.emit({ type: "state", state: "thinking" });
        return;
      }
      case "response.output_audio.delta":
      case "response.audio.delta": {
        const r = this.responseFor(ev);
        if (!r || r.interrupted) return;
        if (!r.itemId && typeof ev.item_id === "string") r.itemId = ev.item_id;
        const pcm = bytesToPcm16(base64ToBytes(ev.delta as string));
        if (r.audioMs === 0) ctx.emit({ type: "state", state: "speaking" });
        r.audioMs += durationMs(pcm.length, SPEAKER_SAMPLE_RATE);
        ctx.emit({ type: "audio", responseSeq: r.seq, pcm });
        return;
      }
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
      case "response.output_text.delta":
      case "response.text.delta": {
        const r = this.responseFor(ev);
        if (!r || r.interrupted) return;
        r.text += (ev.delta as string) ?? "";
        ctx.emit({ type: "transcript", turnId: r.id, role: "assistant", text: r.text, final: false });
        return;
      }
      case "response.done":
        void this.onResponseDone(ev);
        return;
      case "conversation.item.input_audio_transcription.completed": {
        const text = String(ev.transcript ?? "").trim();
        if (text) ctx.emit({ type: "transcript", turnId: String(ev.item_id ?? "user"), role: "user", text, final: true });
        return;
      }
      case "input_audio_buffer.speech_started":
        ctx.emit({ type: "speech_started" });
        return;
      case "error": {
        const err = (ev.error ?? {}) as Json;
        if (err.code === "response_cancel_not_active") return;
        ctx.emit({ type: "error", code: String(err.code ?? err.type ?? "provider_error"), message: String(err.message ?? "Realtime error") });
        return;
      }
      default:
        return;
    }
  }

  private responseFor(ev: Json): ResponseState | null {
    const id = ev.response_id;
    if (typeof id === "string") return this.byId.get(id) ?? null;
    return this.current;
  }

  private async onResponseDone(ev: Json): Promise<void> {
    const ctx = this.ctx;
    const resp = (ev.response ?? {}) as Json;
    const r = this.byId.get(String(resp.id)) ?? this.current;
    if (!ctx || !r) return;
    const wasInterrupted = r.interrupted;
    r.done = true;
    if (this.current === r) this.current = null;
    ctx.emit({ type: "stage", turnId: r.id, stage: "realtime", status: wasInterrupted ? "aborted" : "completed" });
    if (wasInterrupted) return;
    if (r.text) ctx.emit({ type: "transcript", turnId: r.id, role: "assistant", text: r.text, final: true });
    ctx.emit({ type: "response.done", responseSeq: r.seq });
    const calls = ((resp.output as Json[] | undefined) ?? []).filter((o) => o.type === "function_call");
    if (calls.length === 0) {
      ctx.emit({ type: "state", state: "listening" });
      return;
    }
    for (const call of calls) {
      const callId = String(call.call_id);
      const result = await ctx.callTool({ callId, name: String(call.name), arguments: parseToolArguments(call.arguments) });
      this.send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: callId, output: JSON.stringify(result) },
      });
    }
    this.send({ type: "response.create" });
  }
}
