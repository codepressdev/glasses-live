import { ensureOk, parseSse, resolveFetch, type FetchLike } from "../http.js";
import { bytesToBase64 } from "../pcm.js";
import { parseToolArguments } from "../tools.js";
import type { ChatMessage, LlmEvent, LlmRequest, VisionLlmAdapter } from "./types.js";

type Json = Record<string, unknown>;

export interface SseTurnEndpointOptions {
  /** Full URL of a turn-streaming endpoint, e.g. a backend's `/v1/live-devices/turns/stream`. */
  url: string;
  /** Model id forwarded to the endpoint. */
  model: string;
  /** Provider label for disclosure. */
  provider?: string;
  /** Called per request so short-lived credentials stay fresh. */
  getHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  fetch?: FetchLike;
  /** Extra fields merged into the request body (for example a session or app id). */
  extraBody?: Record<string, unknown>;
}

/**
 * Streams a turn through a backend that holds the provider keys. Request and
 * event shapes are documented in docs/protocol.md ("Turn stream endpoint").
 */
export class SseTurnEndpointAdapter implements VisionLlmAdapter {
  readonly provider: string;
  readonly model: string;

  constructor(private readonly options: SseTurnEndpointOptions) {
    this.provider = options.provider ?? "endpoint";
    this.model = options.model;
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    const fetch = resolveFetch(this.options.fetch);
    const headers = (await this.options.getHeaders?.()) ?? {};
    const res = await fetch(this.options.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
      body: JSON.stringify({
        ...this.options.extraBody,
        model: this.model,
        system: req.system,
        messages: toEndpointMessages(req.messages),
        tools: req.tools,
        maxTokens: req.maxTokens,
      }),
      signal: req.signal,
    });
    await ensureOk(res, "turn stream endpoint");
    for await (const ev of parseSse(res)) {
      if (!ev.data || ev.data === "[DONE]") continue;
      const data = JSON.parse(ev.data) as Json;
      const type = ev.event ?? (data.type as string | undefined);
      switch (type) {
        case "text":
        case "text.delta":
          if (typeof data.delta === "string") yield { type: "text", delta: data.delta };
          break;
        case "tool_call":
          yield {
            type: "tool_call",
            call: { id: String(data.id), name: String(data.name), arguments: parseToolArguments(data.arguments) },
          };
          break;
        case "done":
          yield typeof data.stopReason === "string" ? { type: "done", stopReason: data.stopReason } : { type: "done" };
          return;
        case "error":
          throw new Error(`turn stream error: ${String(data.code ?? "unknown")}`);
        default:
          break;
      }
    }
    yield { type: "done" };
  }
}

/** Neutral JSON form of chat messages: images become base64 strings. */
export function toEndpointMessages(messages: ChatMessage[]): Json[] {
  return messages.map((m): Json => {
    if (m.role !== "user") return m as unknown as Json;
    return {
      role: "user",
      parts: m.parts.map((p) => (p.type === "text" ? p : { type: "image", mimeType: p.mimeType, data: bytesToBase64(p.jpeg) })),
    };
  });
}
