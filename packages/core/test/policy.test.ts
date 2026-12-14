import { describe, expect, it } from "vitest";
import {
  CAMERA_PAUSED_NOTE,
  FramePolicy,
  LiveDeviceSession,
  ManualClock,
  MemoryDeviceAdapter,
  pruneImages,
  SensorStore,
  countImages,
  ToolRouter,
  type ChatMessage,
  type HostMessage,
} from "../src/index.js";
import { FakeDriver } from "./fake-driver.js";
import { jpeg, silence, tone } from "./helpers.js";

/** Feed `ms` of audio in 20 ms steps, advancing the fake clock in lockstep. */
function feed(adapter: MemoryDeviceAdapter, clock: ManualClock, ms: number, loud: boolean): void {
  for (let t = 0; t < ms; t += 20) {
    adapter.emitAudio(loud ? tone(20) : silence(20));
    clock.advance(20);
  }
}

function setup(caps: ConstructorParameters<typeof MemoryDeviceAdapter>[0] = {}) {
  const clock = new ManualClock();
  const adapter = new MemoryDeviceAdapter({ kind: "glasses", ...caps });
  const driver = new FakeDriver();
  const session = new LiveDeviceSession({ adapter, driver, clock });
  const events: HostMessage[] = [];
  session.onEvent((e) => events.push(e));
  return { clock, adapter, driver, session, events };
}

describe("FramePolicy", () => {
  it("attaches a frame ≤ 1.5 s old on speech start and refuses older ones", () => {
    const clock = new ManualClock();
    const p = new FramePolicy({ enabled: true, clock });
    p.onFrame({ jpeg: jpeg(), capturedAtMs: clock.now() - 1500 });
    expect(p.onSpeechStart().images).toHaveLength(1);
    p.reset();
    p.onFrame({ jpeg: jpeg(), capturedAtMs: clock.now() - 1600 });
    expect(p.onSpeechStart()).toEqual({ images: [], notes: [] });
  });

  it("never sends a frame > 2 s old and notes [camera paused] once", () => {
    const clock = new ManualClock();
    const p = new FramePolicy({ enabled: true, clock });
    p.onFrame({ jpeg: jpeg(), capturedAtMs: clock.now() - 2001 });
    expect(p.onSpeechStart()).toEqual({ images: [], notes: [CAMERA_PAUSED_NOTE] });
    expect(p.refresh()).toEqual({ images: [], notes: [] });
    expect(p.onSpeechStart()).toEqual({ images: [], notes: [] });
    // A fresh frame resets the episode.
    p.onFrame({ jpeg: jpeg(), capturedAtMs: clock.now() });
    expect(p.refresh().images).toHaveLength(1);
    clock.advance(2500);
    expect(p.refresh()).toEqual({ images: [], notes: [CAMERA_PAUSED_NOTE] });
  });

  it("does nothing at all when videoIn is false", () => {
    const clock = new ManualClock();
    const p = new FramePolicy({ enabled: false, clock });
    p.onFrame({ jpeg: jpeg(), capturedAtMs: clock.now() });
    expect(p.onSpeechStart()).toEqual({ images: [], notes: [] });
    expect(p.refresh()).toEqual({ images: [], notes: [] });
    expect(p.latestAgeMs()).toBeNull();
  });
});

describe("Session frame policy with a fake clock", () => {
  it("attaches on speech start, refreshes every 2 s while speaking, and stops on silence", async () => {
    const { clock, adapter, driver, session } = setup();
    await session.start();
    let n = 0;
    const camera = () => adapter.emitFrame({ jpeg: jpeg(100, n++), capturedAtMs: clock.now() });
    camera();
    feed(adapter, clock, 200, false);
    camera();
    // Speak for 5 s with a camera running at 2 fps.
    for (let t = 0; t < 5000; t += 20) {
      if (t % 500 === 0) camera();
      adapter.emitAudio(tone(20));
      clock.advance(20);
    }
    feed(adapter, clock, 1000, false);
    expect(driver.speechStarts).toBe(1);
    expect(driver.speechEnds).toBe(1);
    // Speech start + refreshes at +2 s and +4 s (and once more inside the hangover window at most).
    expect(driver.images.length).toBeGreaterThanOrEqual(3);
    expect(driver.images.length).toBeLessThanOrEqual(4);
    for (const img of driver.images) expect(img.ageMs).toBeLessThanOrEqual(1500);
    expect(driver.notes).toEqual([]);
  });

  it("injects [camera paused] once instead of a stale frame", async () => {
    const { clock, adapter, driver, session } = setup();
    await session.start();
    adapter.emitFrame({ jpeg: jpeg(), capturedAtMs: clock.now() });
    feed(adapter, clock, 3000, false);
    feed(adapter, clock, 5000, true);
    feed(adapter, clock, 1000, false);
    expect(driver.images).toEqual([]);
    expect(driver.notes).toEqual([CAMERA_PAUSED_NOTE]);
  });

  it("audio-only devices (videoIn: false) run turns with zero [camera paused] notes", async () => {
    const { clock, adapter, driver, session } = setup({ kind: "audio", capabilities: { videoIn: false } });
    await session.start();
    for (let turn = 0; turn < 3; turn++) {
      feed(adapter, clock, 3000, true);
      feed(adapter, clock, 1000, false);
    }
    expect(driver.speechStarts).toBe(3);
    expect(driver.speechEnds).toBe(3);
    expect(driver.notes).toEqual([]);
    expect(driver.images).toEqual([]);
    expect(session.getDisclosure().framesSent).toBe(0);
  });
});

describe("History image pruning", () => {
  it("keeps only the newest 4 images", () => {
    const history: ChatMessage[] = [];
    for (let i = 0; i < 6; i++) {
      history.push({ role: "user", parts: [{ type: "image", jpeg: jpeg(10, i), mimeType: "image/jpeg" }, { type: "text", text: `q${i}` }] });
      history.push({ role: "assistant", text: `a${i}` });
    }
    expect(pruneImages(history)).toBe(2);
    expect(countImages(history)).toBe(4);
    const first = history[0];
    expect(first?.role === "user" && first.parts[0]).toEqual({ type: "text", text: "[earlier image omitted]" });
    const last = history[10];
    expect(last?.role === "user" && last.parts[0]?.type).toBe("image");
  });
});

describe("SensorStore", () => {
  it("keeps the latest entry per key and drops expired ttl entries", () => {
    const clock = new ManualClock();
    const s = new SensorStore({ enabled: true, clock });
    s.update({ key: "battery", capturedAtMs: clock.now() - 10, data: { percent: 80 } });
    s.update({ key: "battery", capturedAtMs: clock.now(), data: { percent: 79 } });
    s.update({ key: "battery", capturedAtMs: clock.now() - 50, data: { percent: 99 } }); // out of order: ignored
    s.update({ key: "hinge", capturedAtMs: clock.now(), ttlMs: 1000, data: { open: true } });
    expect(s.snapshot()).toEqual({
      battery: { capturedAtMs: clock.now(), ageMs: 0, data: { percent: 79 } },
      hinge: { capturedAtMs: clock.now(), ageMs: 0, data: { open: true } },
    });
    clock.advance(1001);
    expect(Object.keys(s.snapshot() ?? {})).toEqual(["battery"]);
    expect(s.update({ key: "old", capturedAtMs: clock.now() - 5000, ttlMs: 100, data: {} })).toBe(false);
  });

  it("caps the store at 16 keys and 16 KB, evicting the oldest", () => {
    const clock = new ManualClock();
    const s = new SensorStore({ enabled: true, clock });
    for (let i = 0; i < 20; i++) s.update({ key: `k${i}`, capturedAtMs: clock.now() + i, data: { i } });
    expect(s.size).toBe(16);
    expect(Object.keys(s.snapshot() ?? {})).not.toContain("k0");
    const big = { blob: "x".repeat(6000) };
    for (let i = 0; i < 3; i++) s.update({ key: `big${i}`, capturedAtMs: clock.now() + 100 + i, data: big });
    expect(s.totalBytes).toBeLessThanOrEqual(16 * 1024);
    expect(Object.keys(s.snapshot() ?? {})).toContain("big2");
    expect(s.update({ key: "huge", capturedAtMs: clock.now() + 200, data: { blob: "x".repeat(17_000) } })).toBe(false);
  });

  it("ignores updates when sensorIn is false", () => {
    const s = new SensorStore({ enabled: false, clock: new ManualClock() });
    expect(s.update({ key: "a", capturedAtMs: 0, data: {} })).toBe(false);
    expect(s.snapshot()).toBeUndefined();
  });

  it("attaches the sensor snapshot to the turn when sensorIn is true", async () => {
    const { clock, adapter, driver, session } = setup({ capabilities: { sensorIn: true, videoIn: false } });
    await session.start();
    adapter.emitSensor({ key: "battery", capturedAtMs: clock.now(), data: { percent: 64 } });
    adapter.emitSensor({ key: "hinge", capturedAtMs: clock.now(), ttlMs: 100, data: { open: true } });
    clock.advance(200);
    feed(adapter, clock, 400, true);
    expect(driver.contexts).toHaveLength(1);
    const text = driver.contexts[0]?.sensorsText ?? "";
    expect(text).toContain('"battery"');
    expect(text).toContain('"percent":64');
    expect(text).not.toContain("hinge");
    expect(session.getDisclosure().sensorUpdatesSent).toBe(1);
  });
});

describe("ToolRouter", () => {
  it("routes device__ and app__ tools and enforces a 15 s timeout", async () => {
    const clock = new ManualClock();
    const deviceCalls: string[] = [];
    const router = new ToolRouter({
      clock,
      device: {
        specs: [{ name: "read_battery", description: "Battery level" }, { name: "stuck", description: "Never answers" }],
        invoke: async (name, _args, ctx) => {
          deviceCalls.push(name);
          if (name === "stuck") return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("aborted"))));
          return { percent: 82 };
        },
      },
      hostTools: [{ name: "lookup", description: "Cloud lookup", execute: async (args) => ({ echo: args.q }) }],
    });
    expect(router.specs().map((s) => s.name)).toEqual(["device__read_battery", "device__stuck", "app__lookup"]);
    expect(await router.call({ callId: "1", name: "device__read_battery", arguments: {} })).toEqual({ ok: true, result: { percent: 82 } });
    expect(await router.call({ callId: "2", name: "app__lookup", arguments: { q: "x" } })).toEqual({ ok: true, result: { echo: "x" } });
    expect((await router.call({ callId: "3", name: "device__missing", arguments: {} })).ok).toBe(false);

    const pending = router.call({ callId: "4", name: "device__stuck", arguments: {} });
    await Promise.resolve();
    clock.advance(14_999);
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    clock.advance(1);
    expect(await pending).toEqual({ ok: false, error: "tool device__stuck timed out after 15000 ms" });
    expect(deviceCalls).toEqual(["read_battery", "stuck"]);
    expect(clock.pendingTimers()).toBe(0);
  });
});
