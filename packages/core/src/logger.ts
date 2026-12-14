/**
 * Metadata-only logging. Values are restricted to primitives so callers
 * cannot accidentally log audio, images, transcripts or tool payloads; by
 * convention string values are identifiers, codes or provider names only.
 */
export type LogMeta = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  debug(event: string, meta?: LogMeta): void;
  info(event: string, meta?: LogMeta): void;
  warn(event: string, meta?: LogMeta): void;
  error(event: string, meta?: LogMeta): void;
}

const noop = () => {};
export const silentLogger: Logger = { debug: noop, info: noop, warn: noop, error: noop };

/** Short error description safe for logs: class name and HTTP status only, never bodies. */
export function errorKind(err: unknown): string {
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") return `${typeof name === "string" ? name : "Error"}:${status}`;
    if (typeof name === "string") return name;
  }
  return typeof err;
}
