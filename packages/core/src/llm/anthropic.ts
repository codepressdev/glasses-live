import { ensureOk, parseSse, resolveFetch } from "../http.js";
import { bytesToBase64 } from "../pcm.js";
import { parseToolArguments } from "../tools.js";
import { toolResultText, type ChatMessage, type HttpAdapterOptions, type LlmEvent, type LlmRequest, type VisionLlmAdapter } from "./types.js";

type Json = Record<string, unknown>;

/** Anthropic Claude via `/v1/messages` with `stream: true` (SSE). */
export class AnthropicVisionAdapter implements VisionLlmAdapter {
  readonly provider = "anthropic";
  readonly model: string;

  constructor(private readonly options: HttpAdapterOptions) {
    this.model = options.model ?? "claude-sonnet-5-5";
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    const fetch = resolveFetch(this.options.fetch);
    const body: Json = {
      model: this.model,
      max_tokens: req.maxTokens ?? this.options.maxTokens ?? 1024,
      system: req.system,
      messages: toAnthropicMessages(req.messages),
      stream: true,
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters ?? { type: "object", properties: {} },
      }));
    }
    const res = await fetch(`${this.options.baseUrl ?? "https://api.anthropic.com"}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(this.options.apiKey ? { "x-api-key": this.options.apiKey } : {}),
        ...this.options.headers,
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    await ensureOk(res, "Anthropic messages");
    const blocks = new Map<number, { id: string; name: string; json: string }>();
    let stopReason: string | undefined;
    for await (const ev of parseSse(res)) {
      if (!ev.data) continue;
      const data = JSON.parse(ev.data) as Json;
      switch (data.type) {
        case "content_block_start": {
          const block = data.content_block as Json;
          if (block?.type === "tool_use") {
            blocks.set(data.index as number, { id: String(block.id), name: String(block.name), json: "" });
          }
          break;
        }
        case "content_block_delta": {
          const delta = data.delta as Json;
          if (delta?.type === "text_delta" && typeof delta.text === "string") yield { type: "text", delta: delta.text };
          else if (delta?.type === "input_json_delta") {
            const b = blocks.get(data.index as number);
            if (b) b.json += String(delta.partial_json ?? "");
          }
          break;
        }
        case "content_block_stop": {
          const b = blocks.get(data.index as number);
          if (b) {
            blocks.delete(data.index as number);
            yield { type: "tool_call", call: { id: b.id, name: b.name, arguments: parseToolArguments(b.json) } };
          }
          break;
        }
        case "message_delta":
          stopReason = ((data.delta as Json)?.stop_reason as string) ?? stopReason;
          break;
        case "error":
          throw new Error(`Anthropic stream error: ${String((data.error as Json)?.type ?? "unknown")}`);
        default:
          break;
      }
    }
    yield stopReason ? { type: "done", stopReason } : { type: "done" };
  }
}

export function toAnthropicMessages(messages: ChatMessage[]): Json[] {
  const out: Json[] = [];
  const push = (role: "user" | "assistant", content: Json[]) => {
    const last = out[out.length - 1];
    if (last && last.role === role) (last.content as Json[]).push(...content);
    else out.push({ role, content });
  };
  for (const m of messages) {
    if (m.role === "user") {
      push(
        "user",
        m.parts.map((p) =>
          p.type === "text"
            ? { type: "text", text: p.text }
            : { type: "image", source: { type: "base64", media_type: p.mimeType, data: bytesToBase64(p.jpeg) } },
        ),
      );
    } else if (m.role === "assistant") {
      const content: Json[] = [];
      if (m.text) content.push({ type: "text", text: m.text });
      for (const c of m.toolCalls ?? []) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments });
      if (content.length > 0) push("assistant", content);
    } else {
      push("user", [{ type: "tool_result", tool_use_id: m.callId, content: toolResultText(m.result), is_error: !m.result.ok }]);
    }
  }
  return out;
}
