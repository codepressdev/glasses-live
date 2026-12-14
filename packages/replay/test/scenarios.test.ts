import { describe, expect, it } from "vitest";
import { listScenarios, loadScenario, runMatrix, type RunResult } from "../src/index.js";

const failed = (r: RunResult) => r.checks.filter((c) => c.ok === false).map((c) => `${c.label}: ${c.detail}`);
const check = (r: RunResult, label: string) => {
  const c = r.checks.find((x) => x.label === label);
  if (!c) throw new Error(`no check ${label} in ${r.scenario}`);
  return c;
};

const strip = (rs: RunResult[]) => rs.map((r) => ({ ...r, metrics: { ...r.metrics, wallMs: 0 } }));

const IN_PROCESS = ["scene-change", "barge-in", "stale-camera", "non-glasses-devices"];

describe("mock replays (in-process, fake clock)", () => {
  it("ships every scenario the harness promises", () => {
    expect(listScenarios()).toEqual(["barge-in", "non-glasses-devices", "phone-drop", "scene-change", "stale-camera", "stop"]);
  });

  for (const name of IN_PROCESS) {
    it(`${name} passes on every profile against mock Realtime and mock Composed`, async () => {
      const results = await runMatrix(loadScenario(name));
      expect(results.length).toBeGreaterThanOrEqual(2);
      expect(new Set(results.map((r) => r.lane))).toEqual(new Set(["realtime", "composed"]));
      for (const r of results) {
        expect(failed(r), `${r.scenario}/${r.profile}/${r.lane}`).toEqual([]);
        expect(r.status).toBe("pass");
        expect(r.tag).toBe("SIMULATED input / mock model");
      }
    });
  }

  it("scene-change answers follow the scene that is in view", async () => {
    for (const r of await runMatrix(loadScenario("scene-change"))) {
      expect(r.answers[0]).toContain("RED SQUARE labelled CIRCUIT A");
      expect(r.answers[1]).toContain("BLUE CIRCLE labelled CIRCUIT B");
    }
  });

  it("barge-in flushes within 300 ms, delivers no stale audio and answers the follow-up", async () => {
    for (const r of await runMatrix(loadScenario("barge-in"))) {
      expect(r.metrics.flushMs).not.toBeNull();
      expect(r.metrics.flushMs!).toBeLessThanOrEqual(300);
      expect(r.metrics.staleChunks).toBe(0);
      expect(r.interrupted).toHaveLength(1);
      expect(r.answers).toHaveLength(1);
    }
  });

  it("stale-camera never sends a stale frame and notes [camera paused] exactly once", async () => {
    for (const r of await runMatrix(loadScenario("stale-camera"))) {
      expect(check(r, "Stale frames sent").ok).toBe(true);
      expect(r.metrics.cameraPausedNotes).toBe(1);
      expect(r.answers[1]).toContain("camera is paused");
    }
  });

  it("audio-only: multi-turn voice with zero [camera paused] notes; sensor-tool: fresh telemetry and an executed device tool", async () => {
    const results = await runMatrix(loadScenario("non-glasses-devices"));
    const audio = results.filter((r) => r.profile === "audio-only");
    const robot = results.filter((r) => r.profile === "sensor-tool");
    expect(audio).toHaveLength(2);
    expect(robot).toHaveLength(2);
    for (const r of audio) {
      expect(r.answers).toHaveLength(3);
      expect(r.metrics.cameraPausedNotes).toBe(0);
      expect(r.metrics.framesSent).toBe(0);
    }
    for (const r of robot) {
      expect(check(r, "On-device tool call").ok).toBe(true);
      expect(check(r, "Fresh sensor.update state reached the model").detail).toMatch(/"room":"kitchen","battery":82/);
      expect(r.answers[0]).toMatch(/kitchen with 82 percent battery/);
      expect(r.answers[1]).toMatch(/docked at the kitchen dock/);
      expect(r.metrics.cameraPausedNotes).toBe(0);
    }
  });

  it("is deterministic: two runs produce identical answers and measurements", async () => {
    const a = strip(await runMatrix(loadScenario("barge-in")));
    const b = strip(await runMatrix(loadScenario("barge-in")));
    expect(a).toEqual(b);
  });
});

describe("negative fault injection: --freeze-frames", () => {
  it("fails Scene B deterministically on both lanes, without ever sending a stale frame", async () => {
    const runs = [await runMatrix(loadScenario("scene-change"), { freezeFrames: true }), await runMatrix(loadScenario("scene-change"), { freezeFrames: true })];
    for (const results of runs) {
      expect(results.map((r) => r.lane).sort()).toEqual(["composed", "realtime"]);
      for (const r of results) {
        expect(r.status).toBe("fail");
        expect(r.freezeFrames).toBe(true);
        expect(check(r, "Scene A answer").ok).toBe(true);
        expect(check(r, "Scene B answer").ok).toBe(false);
        expect(check(r, "Scene B answer").detail).toContain("missing “blue”");
        // The fault is caught by the freshness policy: the frozen frame is withheld and the model is told.
        expect(check(r, "Stale frames sent").ok).toBe(true);
        expect(r.metrics.cameraPausedNotes).toBe(1);
        expect(r.answers[1]).toBe("Your camera is paused, so I cannot see anything right now.");
      }
    }
    expect(runs[0]!.map((r) => r.checks)).toEqual(runs[1]!.map((r) => r.checks));
  });

  it("does not affect profiles without a camera", async () => {
    const results = await runMatrix(loadScenario("non-glasses-devices"), { freezeFrames: true, profile: "audio-only" });
    for (const r of results) {
      expect(r.status).toBe("pass");
      expect(r.metrics.cameraPausedNotes).toBe(0);
    }
  });
});

describe("bridge replays (real WebSockets, real time)", () => {
  for (const name of ["stop", "phone-drop"]) {
    it(`${name}: teardown within 1 s and zero leaked sockets on both lanes`, { timeout: 60_000 }, async () => {
      const results = await runMatrix(loadScenario(name), { profile: "glasses" });
      expect(results.map((r) => r.lane).sort()).toEqual(["composed", "realtime"]);
      for (const r of results) {
        expect(failed(r), `${r.scenario}/${r.lane}`).toEqual([]);
        expect(r.metrics.teardownMs).not.toBeNull();
        expect(r.metrics.teardownMs!).toBeLessThanOrEqual(1000);
        expect(r.metrics.leakedSockets).toBe(0);
      }
    });
  }
});
