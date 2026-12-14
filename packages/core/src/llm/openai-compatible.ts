import { ensureOk, parseSse, resolveFetch } from "../http.js";
import { bytesToBase64 } from "../pcm.js";
import { parseToolArguments } from "../tools.js";
import { toolResultText, type ChatMessage, type HttpAdapterOptions, type LlmEvent, type LlmRequest, type VisionLlmAdapter } from "./types.js";

type Json = Record<string, unknown>;

/** Base URLs for providers that speak the OpenAI Chat Completions streaming format. */
export const OPENAI_COMPATIBLE_PRESETS = {
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-5.1" },
  xai: { baseUrl: "https://api.x.ai/v1", model: "grok-4" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/auto" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", model: "mistral-medium-latest" },
  qwen: { baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", model: "qwen-vl-max" },
  glm: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.5v" },
  minimax: { baseUrl: "https://api.minimax.io/v1", model: "MiniMax-M1" },
} as const satisfies Record<string, { baseUrl: string; model: string }>;

export type OpenAICompatibleProvider = keyof typeof OPENAI_COMPATIBLE_PRESETS;

export interface OpenAICompatibleOptions extends HttpAdapterOptions {
  /** Provider label for disclosure, e.g. `openai`, `xai`, `openrouter`. */
  provider?: string;
}

/** OpenAI / Grok / OpenRouter / Qwen / GLM / MiniMax / Mistral via `/chat/completions` SSE. */
export class OpenAICompatibleVisionAdapter implements VisionLlmAdapter {
  readonly provider: string;
  readonly model: string;
  private readonly baseUrl: string;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.provider = options.provider ?? "openai";
    const preset = OPENAI_COMPATIBLE_PRESETS[this.provider as OpenAICompatibleProvider];
    const baseUrl = options.baseUrl ?? preset?.baseUrl;
    const model = options.model ?? preset?.model;
    if (!baseUrl || !model) throw new Error(`OpenAI-compatible provider ${this.provider} needs baseUrl and model`);
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.model = model;
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    const fetch = resolveFetch(this.options.fetch);
    const body: Json = {
      model: this.model,
      messages: [{ role: "system", content: req.system }, ...toOpenAIMessages(req.messages)],
      stream: true,
      max_tokens: req.maxTokens ?? this.options.maxTokens ?? 1024,
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters ?? { type: "object", properties: {} } },
      }));
    }
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        ...this.options.headers,
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    await ensureOk(res, `${this.provider} chat completions`);
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let stopReason: string | undefined;
    for await (const ev of parseSse(res)) {
      if (!ev.data || ev.data === "[DONE]") continue;
      const data = JSON.parse(ev.data) as Json;
      if (data.error) throw new Error(`${this.provider} stream error`);
      for (const choice of (data.choices as Json[] | undefined) ?? []) {
        const delta = (choice.delta ?? {}) as Json;
        if (typeof delta.content === "string" && delta.content) yield { type: "text", delta: delta.content };
        for (const tc of (delta.tool_calls as Json[] | undefined) ?? []) {
          const index = Number(tc.index ?? 0);
          const fn = (tc.function ?? {}) as Json;
          const entry = calls.get(index) ?? { id: "", name: "", args: "" };
          if (tc.id) entry.id = String(tc.id);
          if (fn.name) entry.name += String(fn.name);
          if (fn.arguments) entry.args += String(fn.arguments);
          calls.set(index, entry);
        }
        if (typeof choice.finish_reason === "string") stopReason = choice.finish_reason;
      }
    }
    for (const [index, c] of Array.from(calls.entries()).sort((a, b) => a[0] - b[0])) {
      yield { type: "tool_call", call: { id: c.id || `call_${index}`, name: c.name, arguments: parseToolArguments(c.args) } };
    }
    yield stopReason ? { type: "done", stopReason } : { type: "done" };
  }
}

export function toOpenAIMessages(messages: ChatMessage[]): Json[] {
  return messages.map((m): Json => {
    if (m.role === "user") {
      return {
        role: "user",
        content: m.parts.map((p) =>
          p.type === "text"
            ? { type: "text", text: p.text }
            : { type: "image_url", image_url: { url: `data:${p.mimeType};base64,${bytesToBase64(p.jpeg)}` } },
        ),
      };
    }
    if (m.role === "assistant") {
      const out: Json = { role: "assistant", content: m.text || null };
      if (m.toolCalls?.length) {
        out.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.arguments) },
        }));
      }
      return out;
    }
    return { role: "tool", tool_call_id: m.callId, content: toolResultText(m.result) };
  });
}
