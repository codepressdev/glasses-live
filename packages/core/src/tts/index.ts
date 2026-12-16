import { SPEAKER_SAMPLE_RATE } from "@glasses-live/protocol";
import { bodyChunks, ensureOk, resolveFetch, type FetchLike } from "../http.js";

export interface TtsRequest {
  text: string;
  voice?: string;
  signal: AbortSignal;
}

/** Streams speech for one clause as PCM16 mono chunks at `sampleRate`. */
export interface TtsAdapter {
  readonly name: string;
  readonly sampleRate: number;
  /**
   * The adapter plays speech itself (an on-device voice) instead of yielding
   * PCM, so `synthesize` must never run for two clauses at once. Drivers then
   * speak strictly one clause after another; otherwise they may synthesise
   * later clauses ahead of time.
   */
  readonly speaksDirectly?: boolean;
  synthesize(request: TtsRequest): AsyncIterable<Int16Array>;
}

/** Re-chunk a byte stream into whole little-endian PCM16 samples. */
export async function* bytesToPcmStream(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Int16Array> {
  let carry: number | null = null;
  for await (const chunk of chunks) {
    let bytes = chunk;
    if (carry !== null) {
      const joined = new Uint8Array(chunk.length + 1);
      joined[0] = carry;
      joined.set(chunk, 1);
      bytes = joined;
      carry = null;
    }
    if (bytes.length % 2 === 1) {
      carry = bytes[bytes.length - 1] ?? 0;
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (bytes.length === 0) continue;
    const out = new Int16Array(bytes.length / 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
    yield out;
  }
}

export interface OpenAISpeechOptions {
  apiKey?: string;
  model?: string;
  voice?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  headers?: Record<string, string>;
  instructions?: string;
}

/** OpenAI `/audio/speech` with `response_format: "pcm"` (24 kHz PCM16, streamed). */
export class OpenAISpeechTts implements TtsAdapter {
  readonly name = "openai-speech";
  readonly sampleRate = SPEAKER_SAMPLE_RATE;

  constructor(private readonly options: OpenAISpeechOptions) {}

  async *synthesize(req: TtsRequest): AsyncGenerator<Int16Array> {
    const fetch = resolveFetch(this.options.fetch);
    const res = await fetch(`${this.options.baseUrl ?? "https://api.openai.com/v1"}/audio/speech`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        ...this.options.headers,
      },
      body: JSON.stringify({
        model: this.options.model ?? "gpt-4o-mini-tts",
        input: req.text,
        voice: req.voice ?? this.options.voice ?? "alloy",
        response_format: "pcm",
        ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
      }),
      signal: req.signal,
    });
    await ensureOk(res, "OpenAI speech");
    yield* bytesToPcmStream(bodyChunks(res));
  }
}

export interface CallbackTtsOptions {
  sampleRate?: number;
  /** See {@link TtsAdapter.speaksDirectly}: set when `synthesize` plays the audio itself. */
  speaksDirectly?: boolean;
  synthesize: (text: string, options: { voice?: string; signal: AbortSignal }) => AsyncIterable<Int16Array> | Promise<Int16Array>;
}

/** Wrap any TTS (on-device voices, a backend speech route) behind the adapter interface. */
export class CallbackTtsAdapter implements TtsAdapter {
  readonly name = "callback";
  readonly sampleRate: number;
  readonly speaksDirectly: boolean;

  constructor(private readonly options: CallbackTtsOptions) {
    this.sampleRate = options.sampleRate ?? SPEAKER_SAMPLE_RATE;
    this.speaksDirectly = options.speaksDirectly ?? false;
  }

  async *synthesize(req: TtsRequest): AsyncGenerator<Int16Array> {
    const out = this.options.synthesize(req.text, { signal: req.signal, ...(req.voice ? { voice: req.voice } : {}) });
    if (out instanceof Promise) {
      yield await out;
      return;
    }
    yield* out;
  }
}

export interface MockTtsOptions {
  /** Audio produced per character (default 60 ms). */
  msPerChar?: number;
  sampleRate?: number;
  /** Chunk size of the emitted audio. */
  chunkMs?: number;
  /** Delay before the first chunk of each clause. */
  delayMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
}

/** Deterministic TTS for tests and `bridge --mock`: a quiet 220 Hz tone sized to the text. */
export class MockTtsAdapter implements TtsAdapter {
  readonly name = "mock";
  readonly sampleRate: number;
  readonly requests: string[] = [];

  constructor(private readonly options: MockTtsOptions = {}) {
    this.sampleRate = options.sampleRate ?? SPEAKER_SAMPLE_RATE;
  }

  async *synthesize(req: TtsRequest): AsyncGenerator<Int16Array> {
    this.requests.push(req.text);
    const total = Math.round(((this.options.msPerChar ?? 60) * req.text.length * this.sampleRate) / 1000);
    const chunk = Math.round(((this.options.chunkMs ?? 100) * this.sampleRate) / 1000);
    if (this.options.delayMs) {
      const timer = this.options.setTimeout ?? ((fn: () => void, d: number) => globalThis.setTimeout(fn, d));
      await new Promise<void>((resolve) => timer(resolve, this.options.delayMs as number));
    }
    for (let offset = 0; offset < total; offset += chunk) {
      if (req.signal.aborted) return;
      const n = Math.min(chunk, total - offset);
      const pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) pcm[i] = Math.round(2000 * Math.sin((2 * Math.PI * 220 * (offset + i)) / this.sampleRate));
      yield pcm;
    }
  }
}
