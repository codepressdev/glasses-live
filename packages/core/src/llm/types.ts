import type { FetchLike } from "../http.js";
import type { ToolResult, ToolSpec } from "../tools.js";

export type ChatPart = { type: "text"; text: string } | { type: "image"; jpeg: Uint8Array; mimeType: "image/jpeg" };

export interface ChatToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Opaque provider fields that must be echoed back (for example Gemini thought signatures). */
  providerData?: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "user"; parts: ChatPart[] }
  | { role: "assistant"; text: string; toolCalls?: ChatToolCall[] }
  | { role: "tool"; callId: string; name: string; result: ToolResult };

export interface LlmRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
  maxTokens?: number;
}

export type LlmEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; call: ChatToolCall }
  | { type: "done"; stopReason?: string };

/** A streaming (vision-capable) chat model used by the composed lane. */
export interface VisionLlmAdapter {
  readonly provider: string;
  readonly model: string;
  stream(request: LlmRequest): AsyncIterable<LlmEvent>;
}

export interface HttpAdapterOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  headers?: Record<string, string>;
  maxTokens?: number;
}

export function toolResultText(result: ToolResult): string {
  return JSON.stringify(result.ok ? { ok: true, result: result.result ?? null } : { ok: false, error: result.error ?? "tool failed" });
}
