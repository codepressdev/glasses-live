import type { Logger, LogMeta } from "@glasses-live/core";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * JSON-lines logger for metadata only (event names, ids, counts, timings).
 * Strings are capped so nothing payload-sized can slip into a log line.
 */
export function createJsonLogger(options: { level?: Level; write?: (line: string) => void } = {}): Logger {
  const min = ORDER[options.level ?? "info"];
  const write = options.write ?? ((line: string) => process.stderr.write(line + "\n"));
  const log = (level: Level) => (event: string, meta?: LogMeta) => {
    if (ORDER[level] < min) return;
    const record: Record<string, unknown> = { ts: new Date().toISOString(), level, event };
    for (const [k, v] of Object.entries(meta ?? {})) {
      if (v === undefined) continue;
      record[k] = typeof v === "string" && v.length > 80 ? `${v.slice(0, 80)}…` : v;
    }
    write(JSON.stringify(record));
  };
  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}
