import type { RunResult } from "./runner.js";

const STATUS = { pass: "✅ pass", fail: "❌ fail", "not-verified": "⚪ Could not verify" } as const;

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function title(r: RunResult): string {
  return `${r.scenario}${r.freezeFrames ? " (--freeze-frames)" : ""} · ${r.profile} · ${r.lane} · ${r.provider}`;
}

function keyNumbers(r: RunResult): string {
  if (r.status === "not-verified") return r.reason ?? "";
  const m = r.metrics;
  const parts: string[] = [`${r.answers.length} answers`];
  if (m.framesSent !== null) parts.push(`${m.framesSent} frames sent`);
  if (m.cameraPausedNotes !== null) parts.push(`${m.cameraPausedNotes}× [camera paused]`);
  if (m.flushMs !== null) parts.push(`flush ${Math.round(m.flushMs)} ms`);
  if (m.teardownMs !== null) parts.push(`teardown ${Math.round(m.teardownMs)} ms`);
  if (m.leakedSockets !== null) parts.push(`${m.leakedSockets} leaked sockets`);
  return parts.join(", ");
}

export function summarize(results: RunResult[]): { pass: number; fail: number; notVerified: number } {
  return {
    pass: results.filter((r) => r.status === "pass").length,
    fail: results.filter((r) => r.status === "fail").length,
    notVerified: results.filter((r) => r.status === "not-verified").length,
  };
}

export interface ReportOptions {
  title?: string;
  live?: boolean;
  /** Fixed timestamp (tests). */
  generatedAt?: string;
}

/** Markdown report: a summary table plus every check, transcript and measurement per run. */
export function renderReport(results: RunResult[], options: ReportOptions = {}): string {
  const s = summarize(results);
  const lines: string[] = [];
  lines.push(`# ${options.title ?? "glasses-live replay report"}`, "");
  lines.push(`- Generated: ${options.generatedAt ?? new Date().toISOString()}`);
  lines.push(
    options.live
      ? "- Mode: **live** smoke. The device, camera frames, spoken questions and telemetry are SIMULATED; the model calls are real. Rows marked Could not verify did not run."
      : "- Mode: **mock**. Everything is SIMULATED: device, camera frames, voice-like audio, telemetry and the models. In-process runs use a fake clock and are deterministic. Bridge runs use real localhost WebSockets and real time.",
  );
  lines.push(`- Result: ${s.pass} passed, ${s.fail} failed, ${s.notVerified} could not verify`, "");
  lines.push("| Scenario | Profile | Lane | Provider | Input / model | Result | Key measurements |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of results) {
    lines.push(
      `| ${cell(r.scenario + (r.freezeFrames ? " --freeze-frames" : ""))} | ${r.profile} | ${r.lane} | ${r.provider} | ${r.tag} | ${STATUS[r.status]} | ${cell(keyNumbers(r))} |`,
    );
  }
  for (const r of results) {
    lines.push("", `## ${title(r)}`, "");
    lines.push(`- Result: ${STATUS[r.status]} (${r.tag})`);
    lines.push(`- Pipeline: ${r.pipeline}`);
    lines.push(`- Transport: ${r.transport === "bridge" ? "real bridge server and WebSockets on localhost, real time" : "in-process session"}`);
    if (r.status === "not-verified") {
      lines.push(`- Why: ${r.reason}`);
      continue;
    }
    lines.push(`- Time: ${(r.metrics.simulatedMs / 1000).toFixed(1)} s of session time in ${(r.metrics.wallMs / 1000).toFixed(1)} s wall time`);
    if (r.description) lines.push(`- Scenario: ${r.description.replace(/\s+/g, " ")}`);
    lines.push("", "| Check | Result | Detail |", "| --- | --- | --- |");
    for (const c of r.checks) lines.push(`| ${cell(c.label)} | ${c.ok === null ? "n/a" : c.ok ? "✅" : "❌"} | ${cell(c.detail)} |`);
    if (r.userTurns.length || r.answers.length || r.interrupted.length) {
      lines.push("", "Conversation:", "");
      for (const u of r.userTurns) lines.push(`- user: ${u}`);
      for (const a of r.interrupted) lines.push(`- assistant (interrupted, heard part): ${a || "(nothing yet)"}`);
      for (const a of r.answers) lines.push(`- assistant: ${a}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** One line per run for the terminal. */
export function formatLine(r: RunResult): string {
  const failed = r.checks.filter((c) => c.ok === false).map((c) => `${c.label}: ${c.detail}`);
  const head = `${STATUS[r.status]}  ${title(r)}  [${r.tag}]`;
  if (r.status === "not-verified") return `${head}\n      ${r.reason}`;
  return [`${head}  ${keyNumbers(r)}`, ...failed.map((f) => `      ✗ ${f}`)].join("\n");
}
