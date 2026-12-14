import type { ChatToolCall, LlmEvent, LlmRequest, VisionLlmAdapter } from "./types.js";

export interface MockVisionLlmOptions {
  /**
   * Reply text, or a function of the request returning text and/or tool calls.
   * Returning `{ toolCalls }` makes the next round see tool results.
   */
  reply?: string | ((request: LlmRequest, round: number) => string | { text?: string; toolCalls?: ChatToolCall[] });
  /** Characters per streamed delta. */
  chunkChars?: number;
  /** Delay between deltas (timer based; pair with a fake clock in tests). */
  deltaDelayMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  provider?: string;
  model?: string;
}

/** Scripted streaming LLM for tests and `bridge --mock`. */
export class MockVisionLlmAdapter implements VisionLlmAdapter {
  readonly provider: string;
  readonly model: string;
  readonly requests: LlmRequest[] = [];

  constructor(private readonly options: MockVisionLlmOptions = {}) {
    this.provider = options.provider ?? "mock";
    this.model = options.model ?? "mock-vision";
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    this.requests.push({ ...req, messages: [...req.messages] });
    const round = this.requests.length - 1;
    const raw = typeof this.options.reply === "function" ? this.options.reply(req, round) : (this.options.reply ?? "Okay.");
    const { text = "", toolCalls = [] } = typeof raw === "string" ? { text: raw } : raw;
    const size = this.options.chunkChars ?? 8;
    for (let i = 0; i < text.length; i += size) {
      if (this.options.deltaDelayMs) await this.sleep(this.options.deltaDelayMs, req.signal);
      if (req.signal.aborted) throw new DOMException("aborted", "AbortError");
      yield { type: "text", delta: text.slice(i, i + size) };
    }
    for (const call of toolCalls) yield { type: "tool_call", call };
    yield { type: "done", stopReason: toolCalls.length ? "tool_use" : "end_turn" };
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    const timer = this.options.setTimeout ?? ((fn: () => void, d: number) => globalThis.setTimeout(fn, d));
    return new Promise((resolve, reject) => {
      timer(resolve, ms);
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  }
}
