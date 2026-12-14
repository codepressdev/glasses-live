import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { Lane } from "@glasses-live/core";
import { isProfileId, PROFILE_IDS, type ProfileId } from "./profiles.js";

export const DEFAULT_SCENARIOS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "scenarios");
export const LANES: readonly Lane[] = ["realtime", "composed"];

export type Transport = "memory" | "bridge";

export type Step =
  /** Stream frames of a scene (`scene: null` pauses the camera). */
  | { kind: "camera"; scene: string | null; fps: number }
  | { kind: "wait"; ms: number }
  | { kind: "say"; utterance: string; mark?: string }
  | { kind: "waitFor"; what: "answer" | "speaking" | "tool"; timeoutMs: number }
  | { kind: "telemetry"; key: string; data: Record<string, unknown>; ttlMs?: number; everyMs?: number }
  | { kind: "stop" }
  | { kind: "drop" }
  | { kind: "mark"; name: string };

export interface Range {
  min?: number;
  max?: number;
}

export type Check =
  | { kind: "answer"; n: number; includes: string[]; excludes: string[] }
  | { kind: "answers"; range: Range }
  | { kind: "interrupted"; range: Range }
  | { kind: "flush"; from: string; withinMs: number }
  | { kind: "staleAudioAfterFlush"; range: Range }
  | { kind: "cameraPausedNotes"; range: Range }
  | { kind: "staleFramesSent"; range: Range }
  | { kind: "framesSent"; range: Range }
  | { kind: "teardown"; withinMs: number }
  | { kind: "leakedSockets"; range: Range }
  | { kind: "toolCall"; name: string; range: Range; ok: boolean }
  | { kind: "sensorContext"; includes: Record<string, unknown>; maxAgeMs: number }
  | { kind: "errors"; range: Range };

export interface LabelledCheck {
  label: string;
  check: Check;
  /** Skip in live runs (exact wording only holds for the mock model). */
  mockOnly: boolean;
}

export interface ScenarioRun {
  profile: ProfileId;
  steps: Step[];
  expect: LabelledCheck[];
}

export interface Scenario {
  name: string;
  description: string;
  file: string;
  transport: Transport;
  lanes: Lane[];
  runs: ScenarioRun[];
}

const CHECKS_NEEDING_CONTEXT = new Set(["cameraPausedNotes", "staleFramesSent", "framesSent", "sensorContext"]);

class ScenarioError extends Error {
  override readonly name = "ScenarioError";
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Resolve `scene-change`, `scene-change.yaml` or a path to a scenario file. */
export function resolveScenarioPath(ref: string, dir = DEFAULT_SCENARIOS_DIR): string {
  if (existsSync(ref) && ref.endsWith(".yaml")) return ref;
  const candidate = join(dir, ref.endsWith(".yaml") ? basename(ref) : `${ref}.yaml`);
  if (existsSync(candidate)) return candidate;
  throw new ScenarioError(`Scenario not found: ${ref} (built-in: ${listScenarios(dir).join(", ")})`);
}

export function listScenarios(dir = DEFAULT_SCENARIOS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => f.slice(0, -5))
    .sort();
}

export function loadScenario(ref: string, dir = DEFAULT_SCENARIOS_DIR): Scenario {
  const file = resolveScenarioPath(ref, dir);
  return parseScenario(readFileSync(file, "utf8"), file);
}

export function parseScenario(text: string, file = "<inline>"): Scenario {
  const doc = parseYaml(text) as unknown;
  if (!isObj(doc)) throw new ScenarioError(`${file}: expected a mapping`);
  const where = (s: string) => `${file}: ${s}`;
  const name = str(doc.name, where("name"));
  const transport = (doc.transport ?? "memory") as Transport;
  if (transport !== "memory" && transport !== "bridge") throw new ScenarioError(where(`transport must be memory or bridge`));
  const lanes = ((doc.lanes as unknown[] | undefined) ?? LANES).map((l) => {
    if (l !== "realtime" && l !== "composed") throw new ScenarioError(where(`unknown lane ${String(l)}`));
    return l;
  });
  const runs: ScenarioRun[] = [];
  if (Array.isArray(doc.runs)) {
    for (const [i, r] of doc.runs.entries()) {
      if (!isObj(r)) throw new ScenarioError(where(`runs[${i}] must be a mapping`));
      runs.push({ profile: profile(r.profile, where(`runs[${i}].profile`)), steps: steps(r.steps, where(`runs[${i}].steps`)), expect: checks(r.expect, where(`runs[${i}].expect`)) });
    }
  } else {
    const profiles = ((doc.profiles as unknown[] | undefined) ?? PROFILE_IDS).map((p, i) => profile(p, where(`profiles[${i}]`)));
    const s = steps(doc.steps, where("steps"));
    const e = checks(doc.expect, where("expect"));
    for (const p of profiles) runs.push({ profile: p, steps: s, expect: e });
  }
  if (runs.length === 0) throw new ScenarioError(where("no runs"));
  for (const run of runs) {
    if (transport === "bridge") {
      const unsupported = run.expect.find((c) => CHECKS_NEEDING_CONTEXT.has(c.check.kind));
      if (unsupported) throw new ScenarioError(where(`${unsupported.check.kind} needs transport: memory`));
    }
  }
  return { name, description: typeof doc.description === "string" ? doc.description.trim() : "", file, transport, lanes, runs };
}

function str(v: unknown, at: string): string {
  if (typeof v !== "string" || !v) throw new ScenarioError(`${at} must be a string`);
  return v;
}

function num(v: unknown, at: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ScenarioError(`${at} must be a number`);
  return v;
}

function profile(v: unknown, at: string): ProfileId {
  if (typeof v !== "string" || !isProfileId(v)) throw new ScenarioError(`${at} must be one of ${PROFILE_IDS.join(", ")}`);
  return v;
}

function range(v: unknown, at: string): Range {
  if (typeof v === "number") return { min: v, max: v };
  if (isObj(v)) {
    const r: Range = {};
    if (v.min !== undefined) r.min = num(v.min, `${at}.min`);
    if (v.max !== undefined) r.max = num(v.max, `${at}.max`);
    if (r.min === undefined && r.max === undefined) throw new ScenarioError(`${at} needs min or max`);
    return r;
  }
  throw new ScenarioError(`${at} must be a number or {min, max}`);
}

function strings(v: unknown, at: string): string[] {
  if (v === undefined) return [];
  if (typeof v === "string") return [v];
  if (Array.isArray(v) && v.every((s) => typeof s === "string")) return v;
  throw new ScenarioError(`${at} must be a string list`);
}

function steps(v: unknown, at: string): Step[] {
  if (!Array.isArray(v) || v.length === 0) throw new ScenarioError(`${at} must be a non-empty list`);
  return v.map((raw, i) => step(raw, `${at}[${i}]`));
}

function step(raw: unknown, at: string): Step {
  if (raw === "stop") return { kind: "stop" };
  if (raw === "drop") return { kind: "drop" };
  if (!isObj(raw)) throw new ScenarioError(`${at} must be a mapping`);
  if ("camera" in raw) {
    const c = raw.camera;
    const fps = isObj(c) && c.fps !== undefined ? num(c.fps, `${at}.camera.fps`) : 2;
    const scene = isObj(c) ? c.scene : c;
    if (scene === "pause" || scene === "off" || scene === null) return { kind: "camera", scene: null, fps };
    return { kind: "camera", scene: str(scene, `${at}.camera`), fps };
  }
  if ("wait" in raw) return { kind: "wait", ms: num(raw.wait, `${at}.wait`) };
  if ("say" in raw) {
    const s = raw.say;
    if (typeof s === "string") return { kind: "say", utterance: s };
    if (!isObj(s)) throw new ScenarioError(`${at}.say must be an utterance id or {utterance, mark}`);
    return { kind: "say", utterance: str(s.utterance, `${at}.say.utterance`), ...(s.mark ? { mark: str(s.mark, `${at}.say.mark`) } : {}) };
  }
  if ("waitFor" in raw) {
    const w = raw.waitFor;
    if (w !== "answer" && w !== "speaking" && w !== "tool") throw new ScenarioError(`${at}.waitFor must be answer, speaking or tool`);
    return { kind: "waitFor", what: w, timeoutMs: raw.timeoutMs === undefined ? 20_000 : num(raw.timeoutMs, `${at}.timeoutMs`) };
  }
  if ("telemetry" in raw) {
    const t = raw.telemetry;
    if (!isObj(t) || !isObj(t.data)) throw new ScenarioError(`${at}.telemetry needs key and data`);
    return {
      kind: "telemetry",
      key: str(t.key, `${at}.telemetry.key`),
      data: t.data,
      ...(t.ttlMs !== undefined ? { ttlMs: num(t.ttlMs, `${at}.telemetry.ttlMs`) } : {}),
      ...(t.everyMs !== undefined ? { everyMs: num(t.everyMs, `${at}.telemetry.everyMs`) } : {}),
    };
  }
  if ("mark" in raw) return { kind: "mark", name: str(raw.mark, `${at}.mark`) };
  if ("stop" in raw) return { kind: "stop" };
  if ("drop" in raw) return { kind: "drop" };
  throw new ScenarioError(`${at}: unknown step ${JSON.stringify(Object.keys(raw))}`);
}

function checks(v: unknown, at: string): LabelledCheck[] {
  if (!Array.isArray(v) || v.length === 0) throw new ScenarioError(`${at} must be a non-empty list`);
  return v.map((raw, i) => {
    const a = `${at}[${i}]`;
    if (!isObj(raw)) throw new ScenarioError(`${a} must be a mapping`);
    const keys = Object.keys(raw).filter((k) => k !== "label" && k !== "mockOnly");
    if (keys.length !== 1) throw new ScenarioError(`${a} needs exactly one check (got ${keys.join(", ") || "none"})`);
    const kind = keys[0] as string;
    const check = parseCheck(kind, raw[kind], `${a}.${kind}`);
    return { label: typeof raw.label === "string" ? raw.label : kind, check, mockOnly: raw.mockOnly === true };
  });
}

function parseCheck(kind: string, v: unknown, at: string): Check {
  switch (kind) {
    case "answer": {
      if (!isObj(v)) throw new ScenarioError(`${at} must be {n, includes, excludes}`);
      return { kind, n: num(v.n, `${at}.n`), includes: strings(v.includes, `${at}.includes`), excludes: strings(v.excludes, `${at}.excludes`) };
    }
    case "answers":
    case "interrupted":
    case "staleAudioAfterFlush":
    case "cameraPausedNotes":
    case "staleFramesSent":
    case "framesSent":
    case "leakedSockets":
    case "errors":
      return { kind, range: range(v, at) };
    case "flush":
      if (!isObj(v)) throw new ScenarioError(`${at} must be {from, withinMs}`);
      return { kind, from: str(v.from, `${at}.from`), withinMs: num(v.withinMs, `${at}.withinMs`) };
    case "teardown":
      if (!isObj(v)) throw new ScenarioError(`${at} must be {withinMs}`);
      return { kind, withinMs: num(v.withinMs, `${at}.withinMs`) };
    case "toolCall":
      if (!isObj(v)) throw new ScenarioError(`${at} must be {name, count, ok}`);
      return { kind, name: str(v.name, `${at}.name`), range: v.count === undefined ? { min: 1 } : range(v.count, `${at}.count`), ok: v.ok !== false };
    case "sensorContext":
      if (!isObj(v) || !isObj(v.includes)) throw new ScenarioError(`${at} must be {includes, maxAgeMs}`);
      return { kind, includes: v.includes, maxAgeMs: v.maxAgeMs === undefined ? 2_000 : num(v.maxAgeMs, `${at}.maxAgeMs`) };
    default:
      throw new ScenarioError(`${at}: unknown check`);
  }
}
