import { TOOL_TIMEOUT_MS, type DeviceToolSpec } from "@glasses-live/protocol";
import type { Clock } from "./clock.js";
import { errorKind, silentLogger, type Logger } from "./logger.js";

export interface ToolSpec {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface ToolCall {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface ToolExecutionContext {
  callId: string;
  signal: AbortSignal;
}

/** A tool implemented by the host app or a cloud backend (exposed to the model as `app__<name>`). */
export interface HostTool extends ToolSpec {
  execute(args: Record<string, unknown>, context: ToolExecutionContext): Promise<unknown>;
}

export interface DeviceToolInvoker {
  specs: DeviceToolSpec[];
  invoke(name: string, args: Record<string, unknown>, context: ToolExecutionContext): Promise<unknown>;
}

export const DEVICE_TOOL_PREFIX = "device__";
export const APP_TOOL_PREFIX = "app__";

export interface ToolRouterOptions {
  device?: DeviceToolInvoker;
  hostTools?: HostTool[];
  clock: Clock;
  timeoutMs?: number;
  logger?: Logger;
}

/**
 * Single tool namespace for the model: on-device actions (`device__*`) and
 * host/cloud tools (`app__*`), each call bounded by a 15 s timeout.
 */
export class ToolRouter {
  private readonly timeoutMs: number;
  private readonly logger: Logger;

  constructor(private readonly options: ToolRouterOptions) {
    this.timeoutMs = options.timeoutMs ?? TOOL_TIMEOUT_MS;
    this.logger = options.logger ?? silentLogger;
  }

  specs(): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const t of this.options.device?.specs ?? []) out.push(withName(t, DEVICE_TOOL_PREFIX + t.name));
    for (const t of this.options.hostTools ?? []) out.push(withName(t, APP_TOOL_PREFIX + t.name));
    return out;
  }

  get size(): number {
    return (this.options.device?.specs.length ?? 0) + (this.options.hostTools?.length ?? 0);
  }

  async call(call: ToolCall, parentSignal?: AbortSignal): Promise<ToolResult> {
    const run = this.resolve(call);
    if (!run) return { ok: false, error: `unknown tool: ${call.name}` };
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    const { clock } = this.options;
    let timer: unknown;
    const timeout = new Promise<ToolResult>((resolve) => {
      timer = clock.setTimeout(() => {
        controller.abort();
        resolve({ ok: false, error: `tool ${call.name} timed out after ${this.timeoutMs} ms` });
      }, this.timeoutMs);
    });
    const started = clock.now();
    const work = run(controller.signal).then(
      (result): ToolResult => ({ ok: true, result }),
      (err: unknown): ToolResult => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    try {
      const result = await Promise.race([work, timeout]);
      this.logger.info("tool.done", { tool: call.name, ok: result.ok, ms: clock.now() - started });
      return result;
    } catch (err) {
      this.logger.warn("tool.failed", { tool: call.name, error: errorKind(err) });
      return { ok: false, error: "tool failed" };
    } finally {
      clock.clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  private resolve(call: ToolCall): ((signal: AbortSignal) => Promise<unknown>) | null {
    const ctx = (signal: AbortSignal): ToolExecutionContext => ({ callId: call.callId, signal });
    if (call.name.startsWith(DEVICE_TOOL_PREFIX)) {
      const device = this.options.device;
      const name = call.name.slice(DEVICE_TOOL_PREFIX.length);
      if (!device || !device.specs.some((s) => s.name === name)) return null;
      return (signal) => device.invoke(name, call.arguments, ctx(signal));
    }
    if (call.name.startsWith(APP_TOOL_PREFIX)) {
      const name = call.name.slice(APP_TOOL_PREFIX.length);
      const tool = this.options.hostTools?.find((t) => t.name === name);
      if (!tool) return null;
      return (signal) => tool.execute(call.arguments, ctx(signal));
    }
    return null;
  }
}

function withName(t: ToolSpec, name: string): ToolSpec {
  const spec: ToolSpec = { name, description: t.description };
  spec.parameters = t.parameters ?? { type: "object", properties: {} };
  return spec;
}

/** Parse model-produced JSON tool arguments; anything that is not an object becomes `{}`. */
export function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
