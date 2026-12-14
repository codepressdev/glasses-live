import { ensureOk, parseSse, resolveFetch } from "../http.js";
import { bytesToBase64 } from "../pcm.js";
import { parseToolArguments } from "../tools.js";
import type { ChatMessage, HttpAdapterOptions, LlmEvent, LlmRequest, VisionLlmAdapter } from "./types.js";

type Json = Record<string, unknown>;

/** Google Gemini via `models/{model}:streamGenerateContent?alt=sse`. */
export class GeminiVisionAdapter implements VisionLlmAdapter {
  readonly provider = "gemini";
  readonly model: string;

  constructor(private readonly options: HttpAdapterOptions) {
    this.model = options.model ?? "gemini-2.5-flash";
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    const fetch = resolveFetch(this.options.fetch);
    const body: Json = {
      contents: toGeminiContents(req.messages),
      systemInstruction: { parts: [{ text: req.system }] },
      generationConfig: { maxOutputTokens: req.maxTokens ?? this.options.maxTokens ?? 1024 },
    };
    if (req.tools.length > 0) {
      body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
    }
    const base = this.options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta";
    const res = await fetch(`${base}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.options.apiKey ? { "x-goog-api-key": this.options.apiKey } : {}),
        ...this.options.headers,
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    await ensureOk(res, "Gemini streamGenerateContent");
    let stopReason: string | undefined;
    let n = 0;
    for await (const ev of parseSse(res)) {
      if (!ev.data) continue;
      const data = JSON.parse(ev.data) as Json;
      if (data.error) throw new Error(`Gemini stream error: ${String((data.error as Json).status ?? "unknown")}`);
      for (const cand of (data.candidates as Json[] | undefined) ?? []) {
        for (const part of ((cand.content as Json | undefined)?.parts as Json[] | undefined) ?? []) {
          if (part.thought === true) continue;
          if (typeof part.text === "string" && part.text) yield { type: "text", delta: part.text };
          const fc = part.functionCall as Json | undefined;
          if (fc) {
            const call = {
              id: String(fc.id ?? `gemini-call-${++n}`),
              name: String(fc.name),
              arguments: parseToolArguments(fc.args),
              ...(part.thoughtSignature ? { providerData: { thoughtSignature: part.thoughtSignature } } : {}),
            };
            yield { type: "tool_call", call };
          }
        }
        if (typeof cand.finishReason === "string") stopReason = cand.finishReason;
      }
    }
    yield stopReason ? { type: "done", stopReason } : { type: "done" };
  }
}

export function toGeminiContents(messages: ChatMessage[]): Json[] {
  const out: Json[] = [];
  const push = (role: "user" | "model", parts: Json[]) => {
    const last = out[out.length - 1];
    if (last && last.role === role) (last.parts as Json[]).push(...parts);
    else out.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === "user") {
      push(
        "user",
        m.parts.map((p) => (p.type === "text" ? { text: p.text } : { inlineData: { mimeType: p.mimeType, data: bytesToBase64(p.jpeg) } })),
      );
    } else if (m.role === "assistant") {
      const parts: Json[] = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: c.name, args: c.arguments }, ...c.providerData });
      }
      if (parts.length > 0) push("model", parts);
    } else {
      const response = m.result.ok ? { result: m.result.result ?? null } : { error: m.result.error ?? "tool failed" };
      push("user", [{ functionResponse: { name: m.name, response } }]);
    }
  }
  return out;
}
