import { MAX_HISTORY_IMAGES, MIC_SAMPLE_RATE, SPEAKER_SAMPLE_RATE } from "@glasses-live/protocol";
import { ClauseChunker, heardPrefix, type ClauseChunkerOptions } from "../chunker.js";
import { HttpError } from "../http.js";
import { errorKind } from "../logger.js";
import { pruneImages } from "../llm/history.js";
import type { ChatMessage, ChatPart, ChatToolCall, VisionLlmAdapter } from "../llm/types.js";
import { concatPcm, durationMs, Resampler } from "../pcm.js";
import type { SttAdapter } from "../stt/index.js";
import type { TtsAdapter } from "../tts/index.js";
import type { DriverContext, InterruptInfo, ModelDriver, TurnContext } from "./types.js";

export interface ComposedTurnDriverOptions {
  stt: SttAdapter;
  llm: VisionLlmAdapter;
  /** Required when the device has `audioOut`; ignored otherwise. */
  tts?: TtsAdapter;
  chunker?: ClauseChunkerOptions;
  maxImages?: number;
  /** Oldest messages beyond this are dropped from the model context. */
  maxHistoryMessages?: number;
  maxToolRounds?: number;
  /** Audio kept from before the VAD fired, so the first syllable is not clipped. */
  preRollMs?: number;
  /** Utterances shorter than this are ignored (coughs, clicks). */
  minUtteranceMs?: number;
  maxTokens?: number;
}

interface SpokenClause {
  text: string;
  startMs: number;
  durMs: number;
}

interface Turn {
  id: string;
  seq: number;
  controller: AbortController;
  /** History length before this turn's assistant/tool messages. */
  historyMark: number | null;
  clauses: SpokenClause[];
  text: string;
  audioMs: number;
  finished: boolean;
  interrupted: boolean;
  speaking: boolean;
  clip: Int16Array;
  context: TurnContext;
  stage: "stt" | "llm" | "tts";
}

interface Utterance {
  clip: Int16Array;
  context: TurnContext;
}

interface SpeakQueue {
  chain: Promise<void>;
  error: unknown;
}

/**
 * Lane B: for models without a native realtime audio API.
 *
 *   local VAD → utterance clip → STT → transcript + fresh JPEGs + sensor JSON
 *   → streaming vision LLM → clause chunker → streaming TTS → 24 kHz audio
 *
 * Clause N is synthesised as soon as it is complete, while the model is
 * still writing clause N+1. Barge-in aborts every in-flight request through
 * one `AbortController` and keeps only the spoken prefix in history.
 *
 * An utterance that ends while a turn is still in flight (and was not
 * interrupted) waits for that turn and then runs as the next turn, so a noise
 * blip during transcription can never discard the user's request.
 */
export class ComposedTurnDriver implements ModelDriver {
  readonly lane = "composed" as const;
  readonly provider: string;
  readonly model: string;
  readonly inputSampleRate = MIC_SAMPLE_RATE;

  private ctx: DriverContext | null = null;
  private readonly preRoll: Int16Array[] = [];
  private preRollSamples = 0;
  private utterance: Int16Array[] | null = null;
  private pendingContext: TurnContext = { images: [], notes: [] };
  private carry: Utterance | null = null;
  /** Utterance that ended while a turn was in flight; runs when that turn ends. */
  private queued: Utterance | null = null;
  private history: ChatMessage[] = [];
  private turn: Turn | null = null;
  private seq = 0;
  private turnCounter = 0;

  constructor(private readonly options: ComposedTurnDriverOptions) {
    this.provider = options.llm.provider;
    this.model = options.llm.model;
  }

  /** Model-visible conversation (read-only view for hosts and tests). */
  getHistory(): readonly ChatMessage[] {
    return this.history;
  }

  async start(ctx: DriverContext): Promise<void> {
    if (ctx.audioOut && !this.options.tts) throw new Error("ComposedTurnDriver needs a TtsAdapter when the device has audioOut");
    this.ctx = ctx;
    this.history = [];
    ctx.logger.info("composed.started", { provider: this.provider, stt: this.options.stt.name, tts: this.options.tts?.name ?? "none" });
  }

  async stop(): Promise<void> {
    this.turn?.controller.abort();
    this.turn = null;
    this.utterance = null;
    this.carry = null;
    this.queued = null;
    this.history = [];
    this.ctx = null;
  }

  sendAudio(pcm: Int16Array): void {
    if (this.utterance) {
      this.utterance.push(pcm);
      return;
    }
    this.preRoll.push(pcm);
    this.preRollSamples += pcm.length;
    const max = ((this.options.preRollMs ?? 300) * MIC_SAMPLE_RATE) / 1000;
    while (this.preRoll.length > 1 && this.preRollSamples - (this.preRoll[0]?.length ?? 0) >= max) {
      this.preRollSamples -= this.preRoll.shift()?.length ?? 0;
    }
  }

  speechStarted(): void {
    this.utterance = [...this.preRoll];
    this.preRoll.length = 0;
    this.preRollSamples = 0;
    this.pendingContext = { images: [], notes: [] };
  }

  addContext(context: TurnContext): void {
    this.pendingContext.images.push(...context.images);
    this.pendingContext.notes.push(...context.notes);
    if (context.sensorsText) this.pendingContext.sensorsText = context.sensorsText;
  }

  speechEnded(): void {
    if (!this.utterance) return;
    const clip = concatPcm(this.utterance);
    const context = this.pendingContext;
    this.utterance = null;
    this.pendingContext = { images: [], notes: [] };
    if (durationMs(clip.length, MIC_SAMPLE_RATE) < (this.options.minUtteranceMs ?? 200)) {
      // Too short to be a request on its own (cough, click); still glue it to
      // audio kept from an interrupted transcription.
      if (!this.carry) return;
    }
    let next: Utterance = { clip, context };
    if (this.carry) {
      next = joinUtterances(this.carry, next);
      this.carry = null;
    }
    if (this.turnInFlight()) {
      this.queued = this.queued ? joinUtterances(this.queued, next) : next;
      return;
    }
    void this.runTurn(next.clip, next.context);
  }

  interrupt(info: InterruptInfo): void {
    const t = this.turn;
    const ctx = this.ctx;
    if (!t || !ctx || t.interrupted || (t.finished && t.historyMark === null)) return;
    t.interrupted = true;
    t.controller.abort();
    if (t.historyMark === null) {
      // Still transcribing: nothing was said yet, so keep the audio for the next utterance.
      this.carry = { clip: t.clip, context: t.context };
      ctx.emit({ type: "stage", turnId: t.id, stage: "stt", status: "aborted" });
      ctx.emit({ type: "state", state: "listening" });
      this.runQueued();
      return;
    }
    const heard = ctx.audioOut ? this.spokenPrefix(t, info.playedMs) : t.text.trim();
    this.history.splice(t.historyMark);
    if (heard) this.history.push({ role: "assistant", text: heard });
    if (!t.finished) ctx.emit({ type: "stage", turnId: t.id, stage: t.stage, status: "aborted" });
    ctx.emit({ type: "transcript", turnId: t.id, role: "assistant", text: heard, final: true, interrupted: true });
    ctx.emit({ type: "response.done", responseSeq: t.seq });
    ctx.emit({ type: "state", state: "listening" });
    this.runQueued();
  }

  /** A turn is running and has neither finished nor been interrupted. */
  private turnInFlight(): boolean {
    const t = this.turn;
    return !!t && !t.finished && !t.interrupted;
  }

  /** Starts the utterance that ended during the previous turn, if any. */
  private runQueued(): void {
    if (!this.queued || !this.ctx || this.turnInFlight()) return;
    let next = this.queued;
    this.queued = null;
    if (this.carry) {
      next = joinUtterances(this.carry, next);
      this.carry = null;
    }
    void this.runTurn(next.clip, next.context);
  }

  // -------------------------------------------------------------------------

  private spokenPrefix(t: Turn, playedMs: number): string {
    const parts: string[] = [];
    for (const c of t.clauses) {
      if (playedMs >= c.startMs + c.durMs) parts.push(c.text);
      else {
        if (playedMs > c.startMs) parts.push(heardPrefix(c.text, playedMs - c.startMs, c.durMs));
        break;
      }
    }
    return parts.filter(Boolean).join(" ").trim();
  }

  private async runTurn(clip: Int16Array, context: TurnContext): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    const t: Turn = {
      id: `turn-${++this.turnCounter}`,
      seq: ++this.seq,
      controller: new AbortController(),
      historyMark: null,
      clauses: [],
      text: "",
      audioMs: 0,
      finished: false,
      interrupted: false,
      speaking: false,
      clip,
      context,
      stage: "stt",
    };
    this.turn = t;
    const signal = t.controller.signal;
    const live = () => this.turn === t && !signal.aborted && this.ctx === ctx;
    ctx.emit({ type: "state", state: "thinking" });

    // 1. Speech to text.
    ctx.emit({ type: "stage", turnId: t.id, stage: "stt", status: "started" });
    ctx.emit({ type: "usage", audioMs: durationMs(clip.length, MIC_SAMPLE_RATE) });
    let userText: string;
    try {
      userText = (
        await this.options.stt.transcribe({
          pcm: clip,
          sampleRate: MIC_SAMPLE_RATE,
          signal,
          ...(ctx.language ? { language: ctx.language } : {}),
        })
      ).text.trim();
    } catch (err) {
      if (!live()) return;
      return this.fail(t, "stt", "stt_failed", err);
    }
    if (!live()) return;
    if (!userText) {
      // Nothing intelligible: tell the host so it can say "Didn't catch that".
      t.finished = true;
      ctx.logger.info("composed.stt_empty", { audioMs: Math.round(durationMs(clip.length, MIC_SAMPLE_RATE)) });
      ctx.emit({ type: "stage", turnId: t.id, stage: "stt", status: "empty" });
      ctx.emit({ type: "state", state: "listening" });
      this.runQueued();
      return;
    }
    ctx.emit({ type: "stage", turnId: t.id, stage: "stt", status: "completed" });
    ctx.emit({ type: "transcript", turnId: t.id, role: "user", text: userText, final: true });

    // 2. Build the user message: fresh images, notes, sensor state, then the words.
    const parts: ChatPart[] = context.images.map((img) => ({ type: "image", jpeg: img.jpeg, mimeType: "image/jpeg" }) as const);
    for (const note of context.notes) parts.push({ type: "text", text: note });
    if (context.sensorsText) parts.push({ type: "text", text: context.sensorsText });
    parts.push({ type: "text", text: userText });
    this.history.push({ role: "user", parts });
    this.trimHistory();
    pruneImages(this.history, this.options.maxImages ?? MAX_HISTORY_IMAGES);
    t.historyMark = this.history.length;
    t.stage = "llm";

    // 3. Stream the model; speak clause by clause.
    const speakQueue: SpeakQueue = { chain: Promise.resolve(), error: null };
    const maxRounds = this.options.maxToolRounds ?? 4;
    try {
      for (let round = 0; round <= maxRounds; round++) {
        const chunker = new ClauseChunker(this.options.chunker);
        const toolCalls: ChatToolCall[] = [];
        let roundText = "";
        ctx.emit({ type: "stage", turnId: t.id, stage: "llm", status: "started" });
        const stream = this.options.llm.stream({
          system: ctx.instructions,
          messages: this.history,
          tools: round < maxRounds ? ctx.tools : [],
          signal,
          ...(this.options.maxTokens ? { maxTokens: this.options.maxTokens } : {}),
        });
        for await (const ev of stream) {
          if (!live()) return;
          if (ev.type === "text") {
            roundText += ev.delta;
            t.text += ev.delta;
            ctx.emit({ type: "transcript", turnId: t.id, role: "assistant", text: t.text, final: false });
            if (ctx.audioOut) for (const clause of chunker.push(ev.delta)) this.enqueueSpeech(t, clause, speakQueue);
          } else if (ev.type === "tool_call") {
            toolCalls.push(ev.call);
          }
        }
        if (!live()) return;
        if (ctx.audioOut) for (const clause of chunker.flush()) this.enqueueSpeech(t, clause, speakQueue);
        ctx.emit({ type: "stage", turnId: t.id, stage: "llm", status: "completed" });
        this.history.push(toolCalls.length ? { role: "assistant", text: roundText, toolCalls } : { role: "assistant", text: roundText });
        if (toolCalls.length === 0) break;
        if (roundText && !/\s$/.test(t.text)) t.text += " ";
        for (const call of toolCalls) {
          const result = await ctx.callTool({ callId: call.id, name: call.name, arguments: call.arguments });
          if (!live()) return;
          this.history.push({ role: "tool", callId: call.id, name: call.name, result });
        }
      }
      await speakQueue.chain;
      if (speakQueue.error) {
        t.stage = "tts";
        throw speakQueue.error;
      }
    } catch (err) {
      if (!live()) return;
      return this.fail(t, t.stage, `${t.stage}_failed`, err);
    }
    if (!live()) return;
    t.finished = true;
    const finalText = t.text.trim();
    if (finalText) ctx.emit({ type: "transcript", turnId: t.id, role: "assistant", text: finalText, final: true });
    ctx.emit({ type: "response.done", responseSeq: t.seq });
    ctx.emit({ type: "state", state: "listening" });
    this.runQueued();
  }

  private enqueueSpeech(t: Turn, text: string, queue: SpeakQueue): void {
    queue.chain = queue.chain
      .then(() => (queue.error ? undefined : this.speak(t, text)))
      .catch((err: unknown) => {
        queue.error ??= err;
      });
  }

  private async speak(t: Turn, text: string): Promise<void> {
    const ctx = this.ctx;
    const tts = this.options.tts;
    if (!ctx || !tts || t.controller.signal.aborted) return;
    ctx.emit({ type: "stage", turnId: t.id, stage: "tts", status: "started" });
    ctx.emit({ type: "usage", ttsChars: text.length });
    const clause: SpokenClause = { text, startMs: t.audioMs, durMs: 0 };
    t.clauses.push(clause);
    const resampler = tts.sampleRate === SPEAKER_SAMPLE_RATE ? null : new Resampler(tts.sampleRate, SPEAKER_SAMPLE_RATE);
    for await (const chunk of tts.synthesize({ text, signal: t.controller.signal, ...(ctx.voice ? { voice: ctx.voice } : {}) })) {
      if (t.controller.signal.aborted || this.turn !== t) return;
      const pcm = resampler ? resampler.process(chunk) : chunk;
      if (pcm.length === 0) continue;
      if (!t.speaking) {
        t.speaking = true;
        ctx.emit({ type: "state", state: "speaking" });
      }
      const ms = durationMs(pcm.length, SPEAKER_SAMPLE_RATE);
      clause.durMs += ms;
      t.audioMs += ms;
      ctx.emit({ type: "audio", responseSeq: t.seq, pcm });
    }
    if (!t.controller.signal.aborted) ctx.emit({ type: "stage", turnId: t.id, stage: "tts", status: "completed" });
  }

  private fail(t: Turn, stage: "stt" | "llm" | "tts", code: string, err: unknown): void {
    const ctx = this.ctx;
    if (!ctx) return;
    t.finished = true;
    t.controller.abort();
    ctx.logger.warn("composed.turn_failed", { stage, error: errorKind(err) });
    if (t.historyMark !== null) this.history.splice(t.historyMark);
    ctx.emit({ type: "stage", turnId: t.id, stage, status: "error" });
    const what = { stt: "transcription", llm: "model", tts: "speech" }[stage];
    const detail = errorDetail(err);
    ctx.emit({ type: "error", code, message: detail ? `The ${what} request failed (${detail})` : `The ${what} request failed` });
    ctx.emit({ type: "response.done", responseSeq: t.seq });
    ctx.emit({ type: "state", state: "listening" });
    this.runQueued();
  }

  private trimHistory(): void {
    const max = this.options.maxHistoryMessages ?? 40;
    if (this.history.length <= max) return;
    let cut = this.history.length - max;
    // Never start on a tool result or an assistant message.
    while (cut < this.history.length && this.history[cut]?.role !== "user") cut++;
    this.history.splice(0, cut);
  }
}

function joinUtterances(a: Utterance, b: Utterance): Utterance {
  const sensorsText = b.context.sensorsText ?? a.context.sensorsText;
  return {
    clip: concatPcm([a.clip, b.clip]),
    context: {
      images: [...a.context.images, ...b.context.images],
      notes: [...a.context.notes, ...b.context.notes],
      ...(sensorsText ? { sensorsText } : {}),
    },
  };
}

const MAX_ERROR_DETAIL = 120;

/**
 * A short, user-presentable reason for a failed request: the HTTP status, or
 * the error message with anything secret-looking removed (bearer tokens, API
 * keys, query strings, long opaque tokens). Never includes response bodies.
 */
export function errorDetail(err: unknown): string {
  if (err instanceof HttpError) return `HTTP ${err.status}`;
  if (!err || typeof err !== "object") return typeof err === "string" ? sanitizeErrorText(err) : "";
  const status = (err as { status?: unknown }).status;
  const message = (err as { message?: unknown }).message;
  const text = typeof message === "string" ? sanitizeErrorText(message) : "";
  if (typeof status === "number" && !text.includes(String(status))) return text ? `HTTP ${status}: ${text}` : `HTTP ${status}`;
  return text;
}

function sanitizeErrorText(text: string): string {
  let out = text
    .replace(/\b(bearer|basic|token)\s+[^\s,;]+/gi, "$1 [redacted]")
    .replace(/\b(api[_-]?key|key|token|secret|password|authorization|signature|sig)\s*[=:]\s*[^\s,;&]+/gi, "$1=[redacted]")
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    .replace(/\b(sk|pk|rk|xai|AIza)[-_A-Za-z0-9]{8,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > MAX_ERROR_DETAIL) out = `${out.slice(0, MAX_ERROR_DETAIL - 1).trimEnd()}…`;
  return out;
}
