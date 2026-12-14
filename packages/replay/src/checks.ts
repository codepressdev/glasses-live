import { CAMERA_PAUSED_NOTE, FRAME_HARD_MAX_AGE_MS } from "@glasses-live/core";
import type { Check, LabelledCheck, Range } from "./scenario.js";
import type { SimSpeaker, Trace } from "./trace.js";

export interface CheckResult {
  label: string;
  kind: Check["kind"];
  /** `null` when the check does not apply to this run (for example a mock-only wording check in a live run). */
  ok: boolean | null;
  detail: string;
}

const CONTEXT_CHECKS = new Set<Check["kind"]>(["cameraPausedNotes", "staleFramesSent", "framesSent", "sensorContext"]);

export function evaluate(checks: LabelledCheck[], trace: Trace, speaker: SimSpeaker, live: boolean): CheckResult[] {
  const out: CheckResult[] = [];
  if (trace.stepErrors.length > 0) {
    out.push({ label: "Script completed", kind: "errors", ok: false, detail: trace.stepErrors.join("; ") });
  }
  for (const c of checks) {
    if (live && c.mockOnly) {
      out.push({ label: c.label, kind: c.check.kind, ok: null, detail: "mock wording only; not applied to a live model" });
      continue;
    }
    if (CONTEXT_CHECKS.has(c.check.kind) && !trace.contextsObserved) {
      out.push({ label: c.label, kind: c.check.kind, ok: null, detail: "model context is only observable in-process" });
      continue;
    }
    out.push({ label: c.label, kind: c.check.kind, ...run(c.check, trace, speaker) });
  }
  return out;
}

function inRange(n: number, r: Range): boolean {
  return (r.min === undefined || n >= r.min) && (r.max === undefined || n <= r.max);
}

function rangeText(r: Range): string {
  if (r.min !== undefined && r.min === r.max) return `${r.min}`;
  if (r.min !== undefined && r.max !== undefined) return `${r.min}–${r.max}`;
  return r.min !== undefined ? `≥ ${r.min}` : `≤ ${r.max}`;
}

function count(n: number, r: Range, what: string): { ok: boolean; detail: string } {
  return { ok: inRange(n, r), detail: `${n} ${what} (expected ${rangeText(r)})` };
}

function quote(text: string, max = 90): string {
  const t = text.replace(/\s+/g, " ").trim();
  return `“${t.length > max ? `${t.slice(0, max - 1)}…` : t}”`;
}

function run(check: Check, trace: Trace, speaker: SimSpeaker): { ok: boolean; detail: string } {
  switch (check.kind) {
    case "answer": {
      const a = trace.answers()[check.n - 1];
      if (!a) return { ok: false, detail: `no answer #${check.n} (got ${trace.answers().length})` };
      const lower = a.text.toLowerCase();
      const missing = check.includes.filter((s) => !lower.includes(s.toLowerCase()));
      const present = check.excludes.filter((s) => lower.includes(s.toLowerCase()));
      const problems = [
        ...(missing.length ? [`missing ${missing.map((m) => `“${m}”`).join(", ")}`] : []),
        ...(present.length ? [`should not say ${present.map((m) => `“${m}”`).join(", ")}`] : []),
      ];
      return { ok: problems.length === 0, detail: `${quote(a.text)}${problems.length ? ` — ${problems.join("; ")}` : ""}` };
    }
    case "answers":
      return count(trace.answers().length, check.range, "answers");
    case "interrupted":
      return count(trace.interrupted().length, check.range, "interrupted replies");
    case "flush": {
      const from = trace.marks.get(check.from);
      if (from === undefined) return { ok: false, detail: `mark “${check.from}” never reached` };
      const flush = trace.events.find((e) => e.at >= from && e.msg.type === "playback.flush");
      if (!flush) return { ok: false, detail: `no playback.flush after “${check.from}”` };
      const ms = flush.at - from;
      const reason = flush.msg.type === "playback.flush" ? flush.msg.reason : "";
      return { ok: ms <= check.withinMs, detail: `playback.flush (${reason}) ${Math.round(ms)} ms after speech onset (limit ${check.withinMs} ms)` };
    }
    case "staleAudioAfterFlush":
      return {
        ok: inRange(speaker.staleChunks, check.range),
        detail: `${speaker.staleChunks} reply chunks (${Math.round(speaker.staleMs)} ms) arrived after their flush (expected ${rangeText(check.range)})`,
      };
    case "cameraPausedNotes": {
      const n = trace.contexts.reduce((s, c) => s + c.notes.filter((x) => x === CAMERA_PAUSED_NOTE).length, 0);
      return count(n, check.range, `${CAMERA_PAUSED_NOTE} notes`);
    }
    case "staleFramesSent": {
      const ages = trace.contexts.flatMap((c) => c.images.map((i) => i.ageMs));
      const stale = ages.filter((a) => a > FRAME_HARD_MAX_AGE_MS).length;
      const oldest = ages.length ? Math.round(Math.max(...ages)) : null;
      return {
        ok: inRange(stale, check.range),
        detail: `${stale} frames older than ${FRAME_HARD_MAX_AGE_MS} ms sent; oldest frame sent was ${oldest === null ? "n/a" : `${oldest} ms`} old`,
      };
    }
    case "framesSent":
      return count(
        trace.contexts.reduce((s, c) => s + c.images.length, 0),
        check.range,
        "frames sent to the model",
      );
    case "teardown": {
      if (trace.teardowns.length === 0) return { ok: false, detail: "no stop or drop step ran" };
      const parts = trace.teardowns.map((t) => `${t.trigger}: ${t.ms === null ? "did not finish" : `${Math.round(t.ms)} ms`}`);
      const ok = trace.teardowns.every((t) => t.ms !== null && t.ms <= check.withinMs);
      return { ok, detail: `${parts.join(", ")} (limit ${check.withinMs} ms)` };
    }
    case "leakedSockets":
      if (trace.leakedSockets === null) return { ok: false, detail: "socket count not measured" };
      return count(trace.leakedSockets, check.range, "sockets left open");
    case "toolCall": {
      const calls = trace.tools.filter((t) => t.name === check.name && t.ok === check.ok);
      return count(calls.length, check.range, `${check.name} calls executed on the device`);
    }
    case "sensorContext": {
      for (const c of trace.contexts) {
        const snap = parseSnapshot(c.sensorsText);
        for (const [key, entry] of Object.entries(snap)) {
          const matches = Object.entries(check.includes).every(([k, v]) => entry.data[k] === v);
          if (matches && entry.ageMs <= check.maxAgeMs) {
            return { ok: true, detail: `model received ${key} ${JSON.stringify(entry.data)} ${entry.ageMs} ms old (limit ${check.maxAgeMs} ms)` };
          }
        }
      }
      const seen = trace.contexts.filter((c) => c.sensorsText).length;
      return { ok: false, detail: `no fresh sensor state matching ${JSON.stringify(check.includes)} reached the model (${seen} sensor contexts)` };
    }
    case "errors": {
      const errs = trace.errors();
      return { ...count(errs.length, check.range, "error events"), ...(errs.length ? { detail: `${errs.length} errors: ${errs.map((e) => e.code).join(", ")}` } : {}) };
    }
  }
}

function parseSnapshot(text: string | undefined): Record<string, { ageMs: number; data: Record<string, unknown> }> {
  if (!text?.startsWith("[device sensors] ")) return {};
  try {
    return JSON.parse(text.slice("[device sensors] ".length)) as Record<string, { ageMs: number; data: Record<string, unknown> }>;
  } catch {
    return {};
  }
}
