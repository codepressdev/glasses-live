import { ensureOk, resolveFetch, type FetchLike } from "../http.js";
import { durationMs, encodeWav } from "../pcm.js";

export interface SttRequest {
  /** Mono PCM16. */
  pcm: Int16Array;
  sampleRate: number;
  language?: string;
  signal: AbortSignal;
}

export interface SttAdapter {
  readonly name: string;
  transcribe(request: SttRequest): Promise<{ text: string }>;
}

export interface OpenAITranscribeOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  headers?: Record<string, string>;
}

/** OpenAI `/audio/transcriptions` (also works with compatible servers). */
export class OpenAITranscribeStt implements SttAdapter {
  readonly name = "openai-transcribe";
  private readonly model: string;

  constructor(private readonly options: OpenAITranscribeOptions) {
    this.model = options.model ?? "gpt-4o-mini-transcribe";
  }

  async transcribe(req: SttRequest): Promise<{ text: string }> {
    const fetch = resolveFetch(this.options.fetch);
    const form = new FormData();
    const wav = encodeWav(req.pcm, req.sampleRate);
    form.append("file", new Blob([wav as BlobPart], { type: "audio/wav" }), "utterance.wav");
    form.append("model", this.model);
    form.append("response_format", "json");
    if (req.language) form.append("language", req.language);
    const res = await fetch(`${this.options.baseUrl ?? "https://api.openai.com/v1"}/audio/transcriptions`, {
      method: "POST",
      headers: { ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}), ...this.options.headers },
      body: form,
      signal: req.signal,
    });
    await ensureOk(res, "OpenAI transcription");
    const json = JSON.parse(await res.text()) as { text?: unknown };
    return { text: typeof json.text === "string" ? json.text.trim() : "" };
  }
}

export interface HttpCallbackSttOptions {
  /** Endpoint that accepts an `audio/wav` body and returns `{ "text": string }`. */
  url: string;
  getHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  fetch?: FetchLike;
}

/** Posts the utterance as WAV to any HTTP endpoint (for example a backend transcription route). */
export class HttpCallbackStt implements SttAdapter {
  readonly name = "http";

  constructor(private readonly options: HttpCallbackSttOptions) {}

  async transcribe(req: SttRequest): Promise<{ text: string }> {
    const fetch = resolveFetch(this.options.fetch);
    const headers = (await this.options.getHeaders?.()) ?? {};
    const res = await fetch(this.options.url, {
      method: "POST",
      headers: { "content-type": "audio/wav", ...(req.language ? { "x-language": req.language } : {}), ...headers },
      body: encodeWav(req.pcm, req.sampleRate),
      signal: req.signal,
    });
    await ensureOk(res, "transcription endpoint");
    const json = JSON.parse(await res.text()) as { text?: unknown };
    return { text: typeof json.text === "string" ? json.text.trim() : "" };
  }
}

export interface MockSttOptions {
  /** Fixed transcripts used in order (the last repeats), or a function of the clip. */
  transcripts?: string[] | ((clip: { durationMs: number; index: number }) => string);
  /** Simulated latency (uses a timer; pair with a fake clock in tests). */
  delayMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
}

/** Deterministic STT for tests, demos and `bridge --mock`. */
export class MockSttAdapter implements SttAdapter {
  readonly name = "mock";
  readonly clips: number[] = [];

  constructor(private readonly options: MockSttOptions = {}) {}

  async transcribe(req: SttRequest): Promise<{ text: string }> {
    const ms = durationMs(req.pcm.length, req.sampleRate);
    const index = this.clips.length;
    this.clips.push(ms);
    if (this.options.delayMs) {
      const timer = this.options.setTimeout ?? ((fn: () => void, d: number) => globalThis.setTimeout(fn, d));
      await new Promise<void>((resolve, reject) => {
        timer(resolve, this.options.delayMs as number);
        req.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }
    if (req.signal.aborted) throw new DOMException("aborted", "AbortError");
    const t = this.options.transcripts;
    if (typeof t === "function") return { text: t({ durationMs: ms, index }) };
    const list = t ?? ["Hello there."];
    return { text: list[Math.min(index, list.length - 1)] ?? "" };
  }
}
