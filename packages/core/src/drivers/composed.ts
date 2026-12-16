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
  /**
   * Oldest messages beyond this are dropped from the model context (default
   * {@link DEFAULT_MAX_HISTORY_MESSAGES}). Lower it when a backend caps the
   * number of messages per request.
   */
  maxHistoryMessages?: number;
  maxToolRounds?: number;
  /** Audio kept from before the VAD fired, so the first syllable is not clipped. */
  preRollMs?: number;
  /** Utterances shorter than this are ignored (coughs, clicks). */
  minUtteranceMs?: number;
  /**
   * Trailing quiet kept at the end of an utterance before it is sent to STT
   * (default 150 ms). The rest of the VAD hangover is trimmed so uploads are
   * smaller; speech is never cut. `Infinity` disables trimming.
   */
  trailingSilenceMs?: number;
  /**
   * Clauses synthesised at once, counting the one being emitted (default 3).
   * Clause N+1 is fetched while clause N is still synthesising or playing, and
   * audio is always emitted in clause order. Ignored (always 1) for a
   * `TtsAdapter` with `speaksDirectly`.
   */
  ttsConcurrency?: number;
  maxTokens?: number;
}

/** Default {@link ComposedTurnDriverOptions.maxHistoryMessages}. */
export const DEFAULT_MAX_HISTORY_MESSAGES = 40;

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

/** One clause on its way to the speaker: synthesised ahead, emitted in order. */
interface ClauseJob {
  text: string;
  started: boolean;
  done: boolean;
  failed: boolean;
  error: unknown;
  /** Speaker-rate PCM received and not yet emitted. */
  chunks: Int16Array[];
  /** Wakes the emitter when chunks arrive or synthesis ends. */
  wake: (() => void) | null;
}

interface SpeechQueue {
  jobs: ClauseJob[];
  /** Index of the clause being emitted. */
  next: number;
  /** A clause failed to synthesise: start no further prefetches. */
  failed: boolean;
  /** The emitter loop is running (cleared synchronously when it exits). */
  pumping: boolean;
  /** The latest emitter loop. Never rejects. */
  pump: Promise<void>;
}

/**
 * Lane B: for models without a native realtime audio API.
 *
 *   local VAD → utterance clip → STT → transcript + fresh JPEGs + sensor JSON
 *   → streaming vision LLM → clause chunker → streaming TTS → 24 kHz audio
 *
 * Clause N is synthesised as soon as it is complete, while the model is
 * still writing clause N+1, and later clauses are synthesised while earlier
 * ones are still being fetched or played (`ttsConcurrency`), so there is no
 * network gap between clauses. Audio is always emitted in clause order.
 * Barge-in aborts every in-flight request through one `AbortController` and
 * keeps only the spoken prefix in history.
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
    let clip = concatPcm(this.utterance);
    const context = this.pendingContext;
    this.utterance = null;
    this.pendingContext = { images: [], notes: [] };
    const minUtteranceMs = this.options.minUtteranceMs ?? 200;
    if (durationMs(clip.length, MIC_SAMPLE_RATE) < minUtteranceMs) {
      // Too short to be a request on its own (cough, click); still glue it to
      // audio kept from an interrupted transcription.
      if (!this.carry) return;
    }
    clip = trimTrailingSilence(clip, MIC_SAMPLE_RATE, {
      keepMs: this.options.trailingSilenceMs ?? 150,
      minMs: minUtteranceMs,
    });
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
    const speech: SpeechQueue = { jobs: [], next: 0, failed: false, pumping: false, pump: Promise.resolve() };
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
            if (ctx.audioOut) for (const clause of chunker.push(ev.delta)) this.enqueueSpeech(t, clause, speech);
          } else if (ev.type === "tool_call") {
            toolCalls.push(ev.call);
          }
        }
        if (!live()) return;
        if (ctx.audioOut) for (const clause of chunker.flush()) this.enqueueSpeech(t, clause, speech);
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
      // A speech failure fails the turn from the emitter (see emitClauses).
      while (speech.pumping) await speech.pump;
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

  /**
   * Queues a clause for speech. PCM-yielding adapters synthesise up to
   * `ttsConcurrency` clauses at once and buffer them; an adapter that
   * `speaksDirectly` gets one clause at a time.
   */
  private enqueueSpeech(t: Turn, text: string, queue: SpeechQueue): void {
    if (t.controller.signal.aborted) return;
    queue.jobs.push({ text, started: false, done: false, failed: false, error: null, chunks: [], wake: null });
    this.prefetch(t, queue);
    if (!queue.pumping) {
      queue.pumping = true;
      queue.pump = this.emitClauses(t, queue);
    }
  }

  /** Starts synthesis for the clauses inside the concurrency window. */
  private prefetch(t: Turn, queue: SpeechQueue): void {
    const tts = this.options.tts;
    if (!tts || queue.failed || t.controller.signal.aborted) return;
    const limit = tts.speaksDirectly ? 1 : Math.max(1, Math.floor(this.options.ttsConcurrency ?? 3));
    const end = Math.min(queue.jobs.length, queue.next + limit);
    for (let i = queue.next; i < end; i++) {
      const job = queue.jobs[i];
      if (job && !job.started) this.synthesize(t, job, queue);
    }
  }

  /** Runs one clause's synthesis into its buffer. Never rejects. */
  private synthesize(t: Turn, job: ClauseJob, queue: SpeechQueue): void {
    const ctx = this.ctx;
    const tts = this.options.tts;
    if (!ctx || !tts) return;
    job.started = true;
    ctx.emit({ type: "usage", ttsChars: job.text.length });
    const signal = t.controller.signal;
    const resampler = tts.sampleRate === SPEAKER_SAMPLE_RATE ? null : new Resampler(tts.sampleRate, SPEAKER_SAMPLE_RATE);
    void (async () => {
      try {
        for await (const chunk of tts.synthesize({ text: job.text, signal, ...(ctx.voice ? { voice: ctx.voice } : {}) })) {
          if (signal.aborted) break;
          const pcm = resampler ? resampler.process(chunk) : chunk;
          if (pcm.length === 0) continue;
          job.chunks.push(pcm);
          job.wake?.();
        }
      } catch (err) {
        if (!signal.aborted) {
          job.failed = true;
          job.error = err;
          queue.failed = true;
        }
      } finally {
        job.done = true;
        job.wake?.();
      }
    })();
  }

  /**
   * Emits queued clauses strictly in order, streaming each as its audio
   * arrives. Stops at the first failed clause and fails the turn once.
   * Never rejects.
   */
  private async emitClauses(t: Turn, queue: SpeechQueue): Promise<void> {
    const signal = t.controller.signal;
    const ctx = this.ctx;
    const live = () => this.turn === t && this.ctx === ctx && !signal.aborted;
    try {
      while (ctx && live() && queue.next < queue.jobs.length) {
        const job = queue.jobs[queue.next] as ClauseJob;
        this.prefetch(t, queue);
        ctx.emit({ type: "stage", turnId: t.id, stage: "tts", status: "started" });
        const clause: SpokenClause = { text: job.text, startMs: t.audioMs, durMs: 0 };
        t.clauses.push(clause);
        for (;;) {
          while (job.chunks.length > 0) {
            if (!live()) return;
            const pcm = job.chunks.shift() as Int16Array;
            if (!t.speaking) {
              t.speaking = true;
              ctx.emit({ type: "state", state: "speaking" });
            }
            const ms = durationMs(pcm.length, SPEAKER_SAMPLE_RATE);
            clause.durMs += ms;
            t.audioMs += ms;
            ctx.emit({ type: "audio", responseSeq: t.seq, pcm });
          }
          if (job.done || !live()) break;
          await waitForJob(job, signal);
        }
        if (!live()) return;
        if (job.failed) {
          t.stage = "tts";
          this.fail(t, "tts", "tts_failed", job.error);
          return;
        }
        ctx.emit({ type: "stage", turnId: t.id, stage: "tts", status: "completed" });
        queue.next++;
      }
    } catch (err) {
      if (live()) this.fail(t, "tts", "tts_failed", err);
    } finally {
      queue.pumping = false;
    }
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
    const max = Math.max(1, this.options.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES);
    if (this.history.length <= max) return;
    let cut = this.history.length - max;
    // Never start on a tool result or an assistant message.
    while (cut < this.history.length && this.history[cut]?.role !== "user") cut++;
    this.history.splice(0, cut);
  }
}

/** Resolves when the job has new audio or has ended, or the turn was aborted. */
function waitForJob(job: ClauseJob, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      job.wake = null;
      signal.removeEventListener("abort", done);
      resolve();
    };
    job.wake = done;
    signal.addEventListener("abort", done, { once: true });
  });
}

const TRIM_FRAME_MS = 10;
/** Frames (10 ms) at the end of a clip used to estimate its noise level. */
const TRIM_NOISE_FRAMES = 30;

/**
 * Drops trailing quiet from an utterance clip, keeping `keepMs` of it after
 * the last voiced frame and never shortening the clip below `minMs`.
 *
 * A frame counts as voiced when it is louder than both the clip's noise
 * (estimated from its last 300 ms, the VAD hangover) + 6 dB and its loudest
 * frame - 30 dB, with the gate clamped to [-60, -38] dBFS. Anything the VAD
 * could have called speech (above -38 dBFS) is therefore always kept, and a
 * clip with no frame above the gate (a whisper in silence) is returned
 * unchanged.
 */
export function trimTrailingSilence(clip: Int16Array, sampleRate: number, options: { keepMs: number; minMs: number }): Int16Array {
  if (!Number.isFinite(options.keepMs)) return clip;
  const frame = Math.max(1, Math.round((sampleRate * TRIM_FRAME_MS) / 1000));
  const frames = Math.floor(clip.length / frame);
  if (frames === 0) return clip;
  const db = new Float64Array(frames);
  let peak = -Infinity;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * frame; i < (f + 1) * frame; i++) {
      const s = (clip[i] ?? 0) / 32768;
      sum += s * s;
    }
    db[f] = 20 * Math.log10(Math.sqrt(sum / frame) + 1e-9);
    if ((db[f] as number) > peak) peak = db[f] as number;
  }
  const tail = Array.from(db.subarray(Math.max(0, frames - TRIM_NOISE_FRAMES))).sort((a, b) => a - b);
  const noise = tail[Math.floor(tail.length / 2)] as number;
  const gate = Math.min(-38, Math.max(-60, noise + 6, peak - 30));
  if (peak < gate) return clip;
  let last = frames - 1;
  while (last > 0 && (db[last] as number) < gate) last--;
  const keepSamples = Math.round((Math.max(0, options.keepMs) * sampleRate) / 1000);
  const minSamples = Math.round((Math.max(0, options.minMs) * sampleRate) / 1000);
  const length = Math.max((last + 1) * frame + keepSamples, minSamples);
  return length >= clip.length ? clip : clip.slice(0, length);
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
