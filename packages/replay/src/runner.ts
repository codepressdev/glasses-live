import { CAMERA_PAUSED_NOTE, ManualClock, MIC_SAMPLE_RATE, type Lane } from "@glasses-live/core";
import { evaluate, type CheckResult } from "./checks.js";
import { loadFixtures, type Fixtures } from "./fixtures.js";
import { planLive, type Env, type ProviderChoice } from "./live.js";
import { createMockComposedDriver } from "./mock-composed.js";
import { createMemoryRealtimeService, createMockRealtimeDriver } from "./mock-realtime.js";
import { DEVICE_PROFILES, type ProfileId } from "./profiles.js";
import { createBridgeRig, createMemoryRig, type Rig } from "./rigs.js";
import type { Scenario, ScenarioRun, Step } from "./scenario.js";

export const TICK_MS = 20;
const TICK_SAMPLES = (MIC_SAMPLE_RATE * TICK_MS) / 1000;
const BASELINE_SILENCE_MS = 300;
const TEARDOWN_WATCH_MS = 3_000;
const PROGRESS_EVERY_MS = 200;
const TEARDOWN_POLL_MS = 5;

export const SIMULATED_MOCK_TAG = "SIMULATED input / mock model";
export const SIMULATED_LIVE_TAG = "SIMULATED input / real model";

export interface RunOptions {
  lane: Lane;
  provider?: ProviderChoice;
  /** Fault injection: the camera feed freezes at the first scene change and never delivers another frame. */
  freezeFrames?: boolean;
  env?: Env;
  fixtures?: Fixtures;
}

export interface RunResult {
  scenario: string;
  description: string;
  profile: ProfileId;
  lane: Lane;
  provider: ProviderChoice;
  transport: Scenario["transport"];
  freezeFrames: boolean;
  tag: string;
  /** What actually ran, for example "mock Realtime service (OpenAI Realtime protocol)". */
  pipeline: string;
  status: "pass" | "fail" | "not-verified";
  reason?: string;
  checks: CheckResult[];
  userTurns: string[];
  answers: string[];
  interrupted: string[];
  metrics: {
    framesSent: number | null;
    cameraPausedNotes: number | null;
    flushMs: number | null;
    teardownMs: number | null;
    leakedSockets: number | null;
    staleChunks: number;
    simulatedMs: number;
    wallMs: number;
  };
}

function mockPipeline(lane: Lane, transport: Scenario["transport"]): string {
  if (transport === "bridge") {
    return lane === "realtime"
      ? "bridge → OpenAIRealtimeDriver → mock Realtime service over WebSocket"
      : "bridge --mock → ComposedTurnDriver (mock STT → mock LLM → mock TTS)";
  }
  return lane === "realtime"
    ? "OpenAIRealtimeDriver → mock Realtime service (OpenAI Realtime protocol)"
    : "ComposedTurnDriver: mock STT → mock vision LLM → mock streaming TTS";
}

export async function runScenario(scenario: Scenario, run: ScenarioRun, options: RunOptions): Promise<RunResult> {
  const provider = options.provider ?? "mock";
  const live = provider !== "mock";
  const fixtures = options.fixtures ?? loadFixtures();
  const profile = DEVICE_PROFILES[run.profile];
  const wallStart = Date.now();
  const base = {
    scenario: scenario.name,
    description: scenario.description,
    profile: run.profile,
    lane: options.lane,
    provider,
    transport: scenario.transport,
    freezeFrames: options.freezeFrames ?? false,
    tag: live ? SIMULATED_LIVE_TAG : SIMULATED_MOCK_TAG,
  };
  const notVerified = (pipeline: string, reason: string): RunResult => ({
    ...base,
    pipeline,
    status: "not-verified",
    reason,
    checks: [],
    userTurns: [],
    answers: [],
    interrupted: [],
    metrics: { framesSent: null, cameraPausedNotes: null, flushMs: null, teardownMs: null, leakedSockets: null, staleChunks: 0, simulatedMs: 0, wallMs: 0 },
  });

  // Build the rig.
  let rig: Rig;
  let pipeline: string;
  let speech: ((text: string) => Promise<Int16Array>) | null = null;
  if (scenario.transport === "bridge") {
    if (live) return notVerified("bridge", "bridge scenarios run against the mock providers only");
    pipeline = mockPipeline(options.lane, "bridge");
    rig = await createBridgeRig({ profile, lane: options.lane });
  } else if (live) {
    const plan = planLive(provider, options.lane, options.env ?? process.env, fixtures);
    if (!plan.ok) return notVerified(`${provider} ${options.lane}`, plan.reason);
    pipeline = plan.pipeline;
    speech = plan.speech;
    rig = createMemoryRig({ profile, driver: plan.driver, openProviderSockets: plan.openSockets });
  } else {
    pipeline = mockPipeline(options.lane, "memory");
    const clock = new ManualClock();
    if (options.lane === "realtime") {
      const service = createMemoryRealtimeService(clock, fixtures);
      rig = createMemoryRig({ profile, clock, driver: () => createMockRealtimeDriver(service), openProviderSockets: service.openSockets });
    } else {
      rig = createMemoryRig({ profile, clock, driver: (c) => createMockComposedDriver(c, fixtures), openProviderSockets: () => 0 });
    }
  }

  // Spoken input: the synthetic fixture audio, or (live) real speech synthesised in memory.
  const audio = new Map<string, Int16Array>();
  for (const step of run.steps) {
    if (step.kind !== "say" || audio.has(step.utterance)) continue;
    const u = fixtures.utterances.get(step.utterance);
    if (!u) throw new Error(`${scenario.file}: unknown utterance ${step.utterance}`);
    audio.set(step.utterance, speech ? await speech(u.text) : u.pcm);
  }

  const { trace, speaker, clock } = rig;
  const t0 = clock.now();
  const caps = profile.capabilities;
  const camera = { scene: null as string | null, fps: 2, nextAt: 0, frozen: false, everShown: false };
  const periodic: Array<{ key: string; data: Record<string, unknown>; ttlMs?: number; everyMs: number; nextAt: number }> = [];
  let saying: { pcm: Int16Array; offset: number } | null = null;
  let nextProgress = 0;
  let ended = false;

  /**
   * One 20 ms device tick. Time moves first: a mic chunk covering [t, t + 20 ms)
   * can only leave the device at t + 20 ms, exactly as on real hardware.
   */
  const tick = async () => {
    await rig.tick(TICK_MS);
    const now = clock.now();
    if (!ended) {
      const chunk = new Int16Array(TICK_SAMPLES);
      if (saying) {
        chunk.set(saying.pcm.subarray(saying.offset, saying.offset + TICK_SAMPLES));
        saying.offset += TICK_SAMPLES;
        if (saying.offset >= saying.pcm.length) saying = null;
      }
      if (caps.audioIn) rig.sendAudio(chunk);
      if (caps.videoIn && camera.scene && !camera.frozen && now >= camera.nextAt) {
        const scene = fixtures.scenes.get(camera.scene);
        if (scene) rig.sendFrame(scene.jpeg, now);
        camera.nextAt = now + 1000 / camera.fps;
      }
      if (caps.sensorIn) {
        for (const p of periodic) {
          if (now < p.nextAt) continue;
          rig.sendTelemetry(p.key, p.data, p.ttlMs);
          p.nextAt = now + p.everyMs;
        }
      }
      if (now >= nextProgress) {
        const seq = speaker.currentSeq(now);
        if (seq !== null) rig.reportPlayback(seq, speaker.playedMs(seq, now));
        nextProgress = now + PROGRESS_EVERY_MS;
        speaker.prune(now);
      }
    }
  };
  const ticksFor = async (ms: number) => {
    for (let t = 0; t < ms; t += TICK_MS) await tick();
  };

  try {
    await rig.start();
  } catch (err) {
    trace.stepErrors.push(`session did not start: ${err instanceof Error ? err.message : String(err)}`);
    ended = true;
  }

  if (!ended) {
    await ticksFor(BASELINE_SILENCE_MS);
    for (const [i, step] of run.steps.entries()) {
      await execute(step, i);
      if (ended) break;
    }
  }

  async function execute(step: Step, index: number): Promise<void> {
    switch (step.kind) {
      case "camera": {
        if (options.freezeFrames && camera.everShown && step.scene !== camera.scene) camera.frozen = true;
        camera.scene = step.scene;
        camera.fps = step.fps;
        camera.nextAt = clock.now();
        if (step.scene) camera.everShown = true;
        return;
      }
      case "wait":
        return ticksFor(step.ms);
      case "mark":
        trace.marks.set(step.name, clock.now());
        return;
      case "telemetry":
        if (!caps.sensorIn) return;
        rig.sendTelemetry(step.key, step.data, step.ttlMs);
        if (step.everyMs) {
          periodic.push({ key: step.key, data: step.data, everyMs: step.everyMs, nextAt: clock.now() + step.everyMs, ...(step.ttlMs !== undefined ? { ttlMs: step.ttlMs } : {}) });
        }
        return;
      case "say": {
        const pcm = audio.get(step.utterance) as Int16Array;
        if (step.mark) trace.marks.set(step.mark, clock.now());
        saying = { pcm, offset: 0 };
        const ticks = Math.ceil(pcm.length / TICK_SAMPLES);
        for (let i = 0; i < ticks; i++) await tick();
        return;
      }
      case "waitFor": {
        const start = clock.now();
        const answers = trace.answers().length;
        const tools = trace.tools.length;
        const done = () => {
          const now = clock.now();
          if (step.what === "speaking") return speaker.isPlaying(now);
          if (step.what === "tool") return trace.tools.length > tools;
          return trace.answers().length > answers && !speaker.isPlaying(now);
        };
        while (!done()) {
          if (clock.now() - start > step.timeoutMs) {
            trace.stepErrors.push(`step ${index + 1} (waitFor ${step.what}) timed out after ${step.timeoutMs} ms`);
            return;
          }
          await tick();
        }
        return;
      }
      case "stop":
      case "drop": {
        const start = clock.now();
        if (step.kind === "stop") rig.requestStop();
        else rig.drop();
        ended = true;
        let ms: number | null = null;
        while (clock.now() - start <= TEARDOWN_WATCH_MS) {
          if (rig.isTornDown()) {
            ms = clock.now() - start;
            break;
          }
          await rig.tick(TEARDOWN_POLL_MS);
        }
        trace.teardowns.push({ trigger: step.kind, startedAt: start, ms });
        return;
      }
    }
  }

  await rig.finish();
  const simulatedMs = clock.now() - t0;
  const checks = evaluate(run.expect, trace, speaker, live);
  const failed = checks.some((c) => c.ok === false);
  const firstMark = Math.min(...trace.marks.values());
  const flush = Number.isFinite(firstMark) ? trace.events.find((e) => e.at >= firstMark && e.msg.type === "playback.flush") : undefined;
  return {
    ...base,
    pipeline,
    status: failed ? "fail" : "pass",
    checks,
    userTurns: trace.userTurns(),
    answers: trace.answers().map((a) => a.text),
    interrupted: trace.interrupted().map((a) => a.text),
    metrics: {
      framesSent: trace.contextsObserved ? trace.contexts.reduce((s, c) => s + c.images.length, 0) : null,
      cameraPausedNotes: trace.contextsObserved ? trace.contexts.reduce((s, c) => s + c.notes.filter((n) => n === CAMERA_PAUSED_NOTE).length, 0) : null,
      flushMs: flush ? flush.at - firstMark : null,
      teardownMs: trace.teardowns[0]?.ms ?? null,
      leakedSockets: trace.leakedSockets,
      staleChunks: speaker.staleChunks,
      simulatedMs,
      wallMs: Date.now() - wallStart,
    },
  };
}

export interface MatrixOptions {
  profile?: ProfileId;
  lane?: Lane;
  provider?: ProviderChoice;
  freezeFrames?: boolean;
  env?: Env;
  onResult?: (result: RunResult) => void;
}

/** Every (profile run × lane) combination of a scenario that the filters allow. */
export async function runMatrix(scenario: Scenario, options: MatrixOptions = {}): Promise<RunResult[]> {
  const runs = scenario.runs.filter((r) => !options.profile || r.profile === options.profile);
  if (runs.length === 0) {
    throw new Error(`Scenario ${scenario.name} has no run for profile ${options.profile} (it covers ${scenario.runs.map((r) => r.profile).join(", ")})`);
  }
  const lanes = scenario.lanes.filter((l) => !options.lane || l === options.lane);
  const results: RunResult[] = [];
  for (const run of runs) {
    for (const lane of lanes) {
      const result = await runScenario(scenario, run, {
        lane,
        provider: options.provider ?? "mock",
        freezeFrames: options.freezeFrames ?? false,
        ...(options.env ? { env: options.env } : {}),
      });
      options.onResult?.(result);
      results.push(result);
    }
  }
  return results;
}
