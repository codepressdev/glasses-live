import { describe, expect, it } from "vitest";
import { LiveDeviceSession, ManualClock, MemoryDeviceAdapter, type HostMessage } from "../src/index.js";
import { FakeDriver } from "./fake-driver.js";
import { jpeg, silence, tone } from "./helpers.js";

function setup(opts: ConstructorParameters<typeof MemoryDeviceAdapter>[0] = {}, rate = 16_000) {
  const clock = new ManualClock();
  const adapter = new MemoryDeviceAdapter({ kind: "glasses", ...opts });
  const driver = new FakeDriver(rate);
  const session = new LiveDeviceSession({ adapter, driver, clock });
  const events: HostMessage[] = [];
  session.onEvent((e) => events.push(e));
  return { clock, adapter, driver, session, events };
}

describe("explicit-start capture gate", () => {
  it("drops audio, frames and sensor updates before start and after stop", async () => {
    const { clock, adapter, driver, session } = setup({ capabilities: { sensorIn: true } });
    const burst = () => {
      adapter.emitAudio(tone(100));
      adapter.emitFrame({ jpeg: jpeg(), capturedAtMs: clock.now() });
      adapter.emitSensor({ key: "battery", capturedAtMs: clock.now(), data: { percent: 1 } });
    };
    burst();
    expect(driver.audioCalls).toBe(0);
    expect(session.droppedCounts).toEqual({ audio: 1, frames: 1, sensors: 1 });

    await session.start();
    adapter.emitAudio(silence(100));
    expect(driver.audioCalls).toBe(1);

    await session.stop();
    burst();
    clock.advance(5000);
    expect(driver.audioCalls).toBe(1);
    expect(driver.contexts).toEqual([]);
    expect(session.droppedCounts).toEqual({ audio: 2, frames: 2, sensors: 2 });
    expect(session.getDisclosure()).toMatchObject({ framesSent: 0, sensorUpdatesSent: 0 });
  });

  it("starts and stops when the device asks", async () => {
    const { adapter, session } = setup();
    adapter.emitEvent({ type: "session.start.requested" });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.isActive).toBe(true);
    adapter.emitEvent({ type: "session.stop.requested" });
    await Promise.resolve();
    expect(session.isActive).toBe(false);
  });

  it("resamples device audio to the driver's rate", async () => {
    const { adapter, driver, session } = setup({}, 24_000);
    await session.start();
    adapter.emitAudio(tone(100, 0, 48_000), 48_000);
    expect(Math.abs(driver.audioSamples - 2400)).toBeLessThanOrEqual(3);
  });
});

describe("barge-in", () => {
  it("flushes playback, interrupts the driver at the played position and emits playback.flush", async () => {
    const { clock, adapter, driver, session, events } = setup();
    await session.start();
    const ctx = driver.ctx!;
    ctx.emit({ type: "state", state: "speaking" });
    ctx.emit({ type: "audio", responseSeq: 1, pcm: new Int16Array(24_000 * 3) }); // 3 s of reply audio
    expect(adapter.playedMs(1)).toBe(3000);
    clock.advance(1200);
    for (let i = 0; i < 4; i++) adapter.emitAudio(tone(10));
    expect(adapter.flushes).toEqual([{ seq: 1, reason: "barge_in" }]);
    expect(driver.interrupts).toEqual([{ responseSeq: 1, playedMs: 1200 }]);
    expect(events.filter((e) => e.type === "playback.flush")).toEqual([{ type: "playback.flush", seq: 1, reason: "barge_in" }]);
    // Late audio for the flushed response never reaches the speaker.
    ctx.emit({ type: "audio", responseSeq: 1, pcm: new Int16Array(2400) });
    expect(adapter.playedMs(1)).toBe(3000);
  });

  it("prefers the device's reported playback position", async () => {
    const { clock, adapter, driver, session } = setup();
    await session.start();
    driver.ctx!.emit({ type: "audio", responseSeq: 4, pcm: new Int16Array(24_000 * 2) });
    adapter.emitEvent({ type: "playback.progress", seq: 4, playedMs: 640 });
    clock.advance(1500);
    session.interrupt();
    expect(driver.interrupts).toEqual([{ responseSeq: 4, playedMs: 640 }]);
    expect(adapter.flushes).toEqual([{ seq: 4, reason: "interrupt" }]);
  });

  it("does not barge in when nothing is playing", async () => {
    const { clock, adapter, driver, session } = setup();
    await session.start();
    driver.ctx!.emit({ type: "audio", responseSeq: 1, pcm: new Int16Array(2400) });
    clock.advance(500);
    for (let i = 0; i < 4; i++) adapter.emitAudio(tone(10));
    expect(driver.interrupts).toEqual([]);
  });

  it("never pushes audio to devices without audioOut", async () => {
    const { adapter, driver, session } = setup({ capabilities: { audioOut: false } });
    await session.start();
    driver.ctx!.emit({ type: "audio", responseSeq: 1, pcm: new Int16Array(2400) });
    expect(adapter.played).toEqual([]);
    expect(driver.ctx!.audioOut).toBe(false);
  });
});

describe("disclosure counters", () => {
  it("reports exact counts of what left the device", async () => {
    const { clock, adapter, driver, session, events } = setup({ capabilities: { sensorIn: true } });
    await session.start();
    adapter.emitFrame({ jpeg: jpeg(1234), capturedAtMs: clock.now() - 400 });
    adapter.emitSensor({ key: "battery", capturedAtMs: clock.now(), data: { percent: 50 } });
    for (let i = 0; i < 5; i++) adapter.emitAudio(tone(10));
    driver.ctx!.emit({ type: "usage", audioMs: 1500 });
    driver.ctx!.emit({ type: "usage", audioMs: 250, ttsChars: 42 });
    expect(session.getDisclosure()).toEqual({
      provider: "fake",
      model: "fake-1",
      lane: "composed",
      deviceKind: "glasses",
      framesSent: 1,
      imageBytesSent: 1234,
      audioSecondsSent: 1.75,
      sensorUpdatesSent: 1,
      ttsCharsSent: 42,
      lastFrameAgeMs: 400,
    });
    clock.advance(300);
    const last = events.filter((e) => e.type === "disclosure").at(-1);
    expect(last).toMatchObject({ framesSent: 1, audioSecondsSent: 1.75, ttsCharsSent: 42 });
    // Session status is mirrored to the device for on-device UI.
    expect(adapter.notifications.some((n) => n.type === "disclosure")).toBe(true);
  });
});
