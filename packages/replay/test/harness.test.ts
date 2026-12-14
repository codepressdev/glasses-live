import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resamplePcm16 } from "@glasses-live/core";
import {
  DEFAULT_FIXTURES_DIR,
  evaluate,
  identifyUtterance,
  jpegLabel,
  loadFixtures,
  loadScenario,
  parseCliArgs,
  parseScenario,
  planLive,
  renderReport,
  runCli,
  runMatrix,
  SimSpeaker,
  Trace,
  type LabelledCheck,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");

describe("fixtures", () => {
  it("regenerate byte-for-byte from scripts/gen-fixtures.mjs and stay under 3 MB", async () => {
    const gen = (await import(join(here, "..", "scripts", "gen-fixtures.mjs"))) as { buildFixtures(): Map<string, Uint8Array> };
    const built = gen.buildFixtures();
    let total = 0;
    for (const [name, bytes] of built) {
      total += bytes.length;
      expect(Buffer.compare(readFileSync(join(DEFAULT_FIXTURES_DIR, name)), Buffer.from(bytes)), name).toBe(0);
    }
    const onDisk = readdirSync(DEFAULT_FIXTURES_DIR).sort();
    expect(onDisk).toEqual([...built.keys()].sort());
    expect(total).toBeLessThan(3 * 1024 * 1024);
  });

  it("frames are real baseline JPEGs that carry their scene label", () => {
    const f = loadFixtures();
    expect([...f.scenes.values()].map((s) => [s.id, jpegLabel(s.jpeg)])).toEqual([
      ["scene-a", "RED SQUARE · CIRCUIT A"],
      ["scene-b", "BLUE CIRCLE · CIRCUIT B"],
    ]);
    for (const s of f.scenes.values()) {
      expect([s.jpeg[0], s.jpeg[1], s.jpeg.at(-2), s.jpeg.at(-1)]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    }
  });

  it("mock STT recognises every utterance, also after resampling to 24 kHz and next to silence", () => {
    const f = loadFixtures();
    for (const u of f.utterances.values()) {
      expect(identifyUtterance(u.pcm, 16_000, f)?.id).toBe(u.id);
      const padded = new Int16Array(u.pcm.length + 16_000);
      padded.set(u.pcm, 8_000);
      expect(identifyUtterance(resamplePcm16(padded, 16_000, 24_000), 24_000, f)?.id).toBe(u.id);
    }
    expect(identifyUtterance(new Int16Array(16_000), 16_000, f)).toBeNull();
  });
});

const checks = (yaml: string): LabelledCheck[] => parseScenario(`name: t\nsteps: [{ wait: 1 }]\nexpect:\n${yaml}`).runs[0]!.expect;

describe("checks can fail (the harness is not vacuous)", () => {
  it("late flush, stale audio and leaked sockets are reported as failures", () => {
    const trace = new Trace();
    const speaker = new SimSpeaker();
    trace.marks.set("barge-in", 1_000);
    trace.events.push({ at: 1_450, msg: { type: "playback.flush", seq: 1, reason: "barge_in" } });
    speaker.enqueue(900, 1, 2_400);
    speaker.flush(1_450, { seq: 1, reason: "barge_in" });
    speaker.enqueue(1_500, 1, 2_400);
    trace.leakedSockets = 2;
    trace.teardowns.push({ trigger: "drop", startedAt: 0, ms: 1_400 });
    const results = evaluate(
      checks("  - flush: { from: barge-in, withinMs: 300 }\n  - staleAudioAfterFlush: 0\n  - leakedSockets: 0\n  - teardown: { withinMs: 1000 }\n"),
      trace,
      speaker,
      false,
    );
    expect(results.map((r) => [r.kind, r.ok])).toEqual([
      ["flush", false],
      ["staleAudioAfterFlush", false],
      ["leakedSockets", false],
      ["teardown", false],
    ]);
    expect(results[0]!.detail).toContain("450 ms");
  });

  it("a stale frame or a false [camera paused] note is reported", () => {
    const trace = new Trace();
    trace.contextsObserved = true;
    trace.contexts.push({ at: 0, images: [{ ageMs: 2_600, bytes: 10, label: null }], notes: ["[camera paused]"] });
    const results = evaluate(checks("  - staleFramesSent: 0\n  - cameraPausedNotes: 0\n"), trace, new SimSpeaker(), false);
    expect(results.map((r) => r.ok)).toEqual([false, false]);
  });

  it("a speaker drops audio for a flushed response and counts late chunks", () => {
    const s = new SimSpeaker();
    s.enqueue(0, 1, 24_000); // 1 s
    expect(s.isPlaying(500)).toBe(true);
    s.flush(500, { seq: 1, reason: "barge_in" });
    expect(s.isPlaying(501)).toBe(false);
    s.enqueue(600, 1, 2_400);
    s.enqueue(600, 2, 2_400);
    expect(s.staleChunks).toBe(1);
    expect(s.currentSeq(650)).toBe(2);
  });
});

describe("scenario files", () => {
  it("reject unknown steps, checks and profiles with a clear message", () => {
    expect(() => parseScenario("name: x\nsteps: [{ jump: 1 }]\nexpect: [{ errors: 0 }]")).toThrow(/unknown step/);
    expect(() => parseScenario("name: x\nsteps: [{ wait: 1 }]\nexpect: [{ vibes: 1 }]")).toThrow(/unknown check/);
    expect(() => parseScenario("name: x\nprofiles: [toaster]\nsteps: [{ wait: 1 }]\nexpect: [{ errors: 0 }]")).toThrow(/glasses, audio-only, sensor-tool/);
    expect(() => parseScenario("name: x\ntransport: bridge\nsteps: [{ wait: 1 }]\nexpect: [{ framesSent: 0 }]")).toThrow(/needs transport: memory/);
  });

  it("refuse a profile the scenario does not cover", async () => {
    await expect(runMatrix(loadScenario("scene-change"), { profile: "audio-only" })).rejects.toThrow(/covers glasses/);
  });
});

describe("CLI", () => {
  it("parses the documented flags", () => {
    expect(
      parseCliArgs(["scene.yaml", "--device-profile", "sensor-tool", "--lane", "composed", "--provider", "anthropic", "--freeze-frames", "--report", "out.md"]),
    ).toMatchObject({ target: "scene.yaml", profile: "sensor-tool", lane: "composed", provider: "anthropic", freezeFrames: true, report: "out.md" });
    expect(() => parseCliArgs(["x", "--lane", "telepathy"])).toThrow(/realtime or composed/);
    expect(() => parseCliArgs(["x", "--provider", "acme"])).toThrow(/mock, openai, anthropic, gemini/);
  });

  it("exits 1 when a run fails, and --expect-failure turns the freeze-frames failure into the expected outcome", async () => {
    const lines: string[] = [];
    expect(await runCli(["scene-change", "--lane", "composed", "--freeze-frames"], (l) => lines.push(l))).toBe(1);
    expect(lines.join("\n")).toContain("Scene B answer");
    expect(await runCli(["scene-change", "--lane", "composed", "--freeze-frames", "--expect-failure"], () => {})).toBe(0);
    expect(await runCli(["scene-change", "--lane", "composed", "--expect-failure"], () => {})).toBe(1);
    expect(await runCli(["scene-change", "--bogus"], () => {})).toBe(2);
  });

  it("writes a Markdown report that tags every row SIMULATED", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-report-"));
    try {
      const file = join(dir, "report.md");
      expect(await runCli(["barge-in", "--lane", "realtime", "--report", file], () => {})).toBe(0);
      const md = readFileSync(file, "utf8");
      expect(md).toContain("| barge-in | glasses | realtime | mock | SIMULATED input / mock model | ✅ pass |");
      expect(md).toMatch(/playback\.flush \(barge_in\) \d+ ms after speech onset/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("live smoke without keys", () => {
  it("reports Could not verify with the missing key instead of running or guessing", async () => {
    const env = {};
    expect(planLive("anthropic", "composed", env, loadFixtures())).toEqual({ ok: false, reason: "ANTHROPIC_API_KEY is not set" });
    expect(planLive("anthropic", "realtime", env, loadFixtures())).toMatchObject({ ok: false, reason: expect.stringMatching(/no native realtime/) });
    expect(planLive("gemini", "realtime", { GEMINI_API_KEY: "x" }, loadFixtures())).toMatchObject({ ok: false, reason: expect.stringMatching(/OPENAI_API_KEY/) });
    const results = await runMatrix(loadScenario("scene-change"), { provider: "openai", env });
    expect(results.map((r) => [r.lane, r.status, r.reason, r.tag])).toEqual([
      ["realtime", "not-verified", "OPENAI_API_KEY is not set", "SIMULATED input / real model"],
      ["composed", "not-verified", "OPENAI_API_KEY is not set", "SIMULATED input / real model"],
    ]);
    const md = renderReport(results, { live: true, generatedAt: "t" });
    expect(md).toContain("⚪ Could not verify");
    expect(md).toContain("SIMULATED input / real model");
  });

  it("plans the composed lane with simulated speech stages when only a model key is present", () => {
    const plan = planLive("anthropic", "composed", { ANTHROPIC_API_KEY: "k" }, loadFixtures());
    expect(plan).toMatchObject({ ok: true, pipeline: "simulated STT → Claude → simulated TTS (OPENAI_API_KEY not set)", speech: null });
    const full = planLive("gemini", "composed", { GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" }, loadFixtures());
    expect(full).toMatchObject({ ok: true, pipeline: "OpenAI transcribe → Gemini → OpenAI speech" });
  });
});

const MEDIA = /\.(wav|pcm|raw|jpe?g|png|mp4|webm|m4a|mp3|ogg|opus|h264)$/i;

function mediaFiles(root: string, depth: number, skip = new Set(["node_modules", ".git", "fixtures"])): Set<string> {
  const out = new Set<string>();
  const walk = (dir: string, d: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (skip.has(name)) continue;
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (d > 0) walk(p, d - 1);
      } else if (MEDIA.test(name)) out.add(`${relative(root, p)}:${st.mtimeMs}`);
    }
  };
  walk(root, depth);
  return out;
}

describe("privacy", () => {
  it("leaves zero media on disk after replays (in-process and over the bridge)", { timeout: 60_000 }, async () => {
    const roots = [repoRoot, tmpdir(), process.cwd()].filter((r, i, a) => existsSync(r) && a.indexOf(r) === i);
    const before = roots.map((r) => mediaFiles(r, r === repoRoot ? 8 : 2));
    await runMatrix(loadScenario("scene-change"));
    await runMatrix(loadScenario("stop"), { profile: "glasses", lane: "composed" });
    const after = roots.map((r) => mediaFiles(r, r === repoRoot ? 8 : 2));
    roots.forEach((_, i) => {
      const added = [...after[i]!].filter((f) => !before[i]!.has(f));
      expect(added, roots[i]).toEqual([]);
    });
  });
});
