import {
  ComposedTurnDriver,
  SPEAKER_SAMPLE_RATE,
  type ChatMessage,
  type Clock,
  type LlmEvent,
  type LlmRequest,
  type SttAdapter,
  type SttRequest,
  type TtsAdapter,
  type TtsRequest,
  type VisionLlmAdapter,
} from "@glasses-live/core";
import { isCameraPausedNote, think } from "./brain.js";
import { identifyUtterance, jpegLabel, type Fixtures } from "./fixtures.js";

/** Lane B timings of the mock pipeline (simulated network and model latency). */
export const MOCK_COMPOSED_TIMING = {
  sttMs: 150,
  llmFirstTokenMs: 220,
  llmDeltaMs: 25,
  llmDeltaChars: 12,
  ttsFirstChunkMs: 90,
  /** Audio per character of reply text. */
  ttsMsPerChar: 55,
  ttsChunkMs: 100,
  /** Wall time to produce one chunk (faster than real time, like a streaming TTS). */
  ttsChunkEveryMs: 70,
};

export function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = clock.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clock.clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(): Error {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}

/** Mock STT: recognises which fixture utterance the clip contains. */
export class ReplayStt implements SttAdapter {
  readonly name = "replay-mock-stt";
  readonly transcripts: string[] = [];

  constructor(
    private readonly clock: Clock,
    private readonly fixtures: Fixtures,
  ) {}

  async transcribe(req: SttRequest): Promise<{ text: string }> {
    await sleep(this.clock, MOCK_COMPOSED_TIMING.sttMs, req.signal);
    const text = identifyUtterance(req.pcm, req.sampleRate, this.fixtures)?.text ?? "";
    this.transcripts.push(text);
    return { text };
  }
}

/** What the model was given on its latest user turn. */
export function lastUserTurn(messages: readonly ChatMessage[]) {
  let idx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      idx = i;
      break;
    }
  }
  const user = messages[idx];
  const parts = user && user.role === "user" ? user.parts : [];
  let imageLabel: string | null = null;
  let cameraPaused = false;
  let sensorsText: string | undefined;
  const texts: string[] = [];
  for (const p of parts) {
    if (p.type === "image") imageLabel = jpegLabel(p.jpeg) ?? "frame without a label";
    else if (isCameraPausedNote(p.text)) cameraPaused = true;
    else if (p.text.startsWith("[device sensors] ")) sensorsText = p.text;
    else texts.push(p.text);
  }
  const toolResults: Array<{ name: string; result: unknown }> = [];
  for (const m of messages.slice(idx + 1)) if (m.role === "tool") toolResults.push({ name: m.name, result: m.result });
  return { userText: texts.at(-1) ?? "", imageLabel, cameraPaused, sensorsText, toolResults };
}

/** Mock streaming vision LLM: answers with `think()` from the latest user turn. */
export class ReplayVisionLlm implements VisionLlmAdapter {
  readonly provider = "mock";
  readonly model = "replay-vision";
  readonly requests: LlmRequest[] = [];

  constructor(private readonly clock: Clock) {}

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    this.requests.push(req);
    const turn = lastUserTurn(req.messages);
    const out = think({ ...turn, ...(turn.sensorsText ? { sensorsText: turn.sensorsText } : {}), tools: req.tools.map((t) => t.name) });
    await sleep(this.clock, MOCK_COMPOSED_TIMING.llmFirstTokenMs, req.signal);
    if ("toolCall" in out) {
      yield { type: "tool_call", call: { id: `call_${this.requests.length}`, name: out.toolCall.name, arguments: out.toolCall.arguments } };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    const { llmDeltaChars, llmDeltaMs } = MOCK_COMPOSED_TIMING;
    for (let i = 0; i < out.text.length; i += llmDeltaChars) {
      if (i > 0) await sleep(this.clock, llmDeltaMs, req.signal);
      yield { type: "text", delta: out.text.slice(i, i + llmDeltaChars) };
    }
    yield { type: "done", stopReason: "end_turn" };
  }
}

/** Mock streaming TTS: a quiet tone sized to the text, released chunk by chunk on the clock. */
export class PacedMockTts implements TtsAdapter {
  readonly name = "replay-mock-tts";
  readonly sampleRate = SPEAKER_SAMPLE_RATE;
  readonly requests: string[] = [];

  constructor(private readonly clock: Clock) {}

  async *synthesize(req: TtsRequest): AsyncGenerator<Int16Array> {
    this.requests.push(req.text);
    const t = MOCK_COMPOSED_TIMING;
    const total = Math.round((t.ttsMsPerChar * req.text.length * this.sampleRate) / 1000);
    const chunk = Math.round((t.ttsChunkMs * this.sampleRate) / 1000);
    try {
      await sleep(this.clock, t.ttsFirstChunkMs, req.signal);
      for (let offset = 0; offset < total; offset += chunk) {
        if (offset > 0) await sleep(this.clock, t.ttsChunkEveryMs, req.signal);
        yield replyTone(offset, Math.min(chunk, total - offset), this.sampleRate);
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      throw err;
    }
  }
}

export function replyTone(offset: number, n: number, rate: number): Int16Array {
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(1800 * Math.sin((2 * Math.PI * 330 * (offset + i)) / rate));
  return pcm;
}

/** The real Lane B driver wired to the mock STT, vision model and TTS. */
export function createMockComposedDriver(clock: Clock, fixtures: Fixtures): ComposedTurnDriver {
  return new ComposedTurnDriver({ stt: new ReplayStt(clock, fixtures), llm: new ReplayVisionLlm(clock), tts: new PacedMockTts(clock) });
}
