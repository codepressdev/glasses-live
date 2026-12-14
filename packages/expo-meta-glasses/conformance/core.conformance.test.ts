/**
 * Runs this adapter inside the real `LiveDeviceSession` from `@glasses-live/core`
 * (resolved from this repository's `packages/core/src`), over a fake native
 * module. Type-checked by `tsc -p conformance` and run by
 * `vitest --config conformance/vitest.config.ts`; skipped outside the monorepo.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));

import { LiveDeviceSession, ManualClock, type HostMessage, type LiveDeviceAdapter } from "@glasses-live/core";
import { FakeDriver } from "../../core/test/fake-driver";
import { silence, tone } from "../../core/test/helpers";
import { createMetaWearablesDeviceAdapter, PLAYBACK_PROGRESS_INTERVAL_MS } from "../src/adapter";
import { bytesToBase64 } from "../src/base64";
import { createFakeNative } from "../src/__tests__/fakeNative";

function micChunk(pcm: Int16Array, seq: number) {
  return { data: bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)), sampleRate: 16_000, capturedAtMs: Date.now(), seq };
}

function setup() {
  const native = createFakeNative();
  // Compile-time conformance: the glasses adapter is a core LiveDeviceAdapter.
  const adapter: LiveDeviceAdapter = createMetaWearablesDeviceAdapter({ nativeModule: native });
  const clock = new ManualClock();
  const driver = new FakeDriver(16_000);
  const session = new LiveDeviceSession({ adapter, driver, clock });
  const messages: HostMessage[] = [];
  session.onEvent((m) => messages.push(m));
  return { native, adapter, clock, driver, session, messages };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Meta glasses adapter inside @glasses-live/core LiveDeviceSession", () => {
  it("captures nothing before start and streams mic audio while active", async () => {
    const { native, driver, session } = setup();
    await session.connect();
    native.emit("onAudioChunk", micChunk(silence(40), 0));
    expect(driver.audioCalls).toBe(0);
    expect(native.calls.map((c) => c.method)).not.toContain("start");

    await session.start();
    expect(native.calls.map((c) => c.method)).toContain("start");
    native.emit("onAudioChunk", micChunk(silence(40), 1));
    expect(driver.audioSamples).toBe(640);

    await session.stop();
    expect(native.calls.map((c) => c.method)).toContain("stop");
    native.emit("onAudioChunk", micChunk(silence(40), 2));
    expect(driver.audioSamples).toBe(640);
  });

  it("plays replies on the glasses and hands the exact playedMs to the model on barge-in", async () => {
    vi.useFakeTimers();
    const { native, driver, session, messages } = setup();
    let playedMs = 0;
    let flushes = 0;
    native.getPlaybackState = () => ({ playedMs, queuedMs: 0, playing: true });
    native.flushPlayback = () => {
      flushes++;
      return { playedMs, droppedMs: 0, flushLatencyMs: 1 };
    };
    await session.start();

    driver.ctx!.emit({ type: "audio", responseSeq: 1, pcm: new Int16Array(24_000) }); // 1 s of reply audio
    const pushes = native.calls.filter((c) => c.method === "pushAudio");
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.args[1]).toBe(24_000);

    playedMs = 430;
    vi.advanceTimersByTime(PLAYBACK_PROGRESS_INTERVAL_MS);

    // The user talks over the reply.
    for (let i = 0; i < 10; i++) native.emit("onAudioChunk", micChunk(tone(40), 10 + i));
    expect(flushes).toBe(1);
    expect(messages.filter((m) => m.type === "playback.flush")).toEqual([{ type: "playback.flush", seq: 1, reason: "barge_in" }]);
    expect(driver.interrupts).toEqual([{ responseSeq: 1, playedMs: 430 }]);
    await session.stop();
  });

  it("stops the session when the glasses are folded", async () => {
    const { native, session } = setup();
    await session.start();
    expect(session.isActive).toBe(true);
    native.emit("onDeviceEvent", { type: "hinges_closed" });
    native.emit("onDeviceEvent", { type: "state", state: "idle", reason: "hinges_closed" });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.isActive).toBe(false);
  });

  it("exposes both glasses tools to the model as device tools", async () => {
    const { driver, session } = setup();
    await session.start();
    const names = driver.ctx!.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["device__read_glasses_status", "device__capture_latest_frame_info"]));
    const status = await driver.ctx!.callTool({ callId: "c1", name: "device__read_glasses_status", arguments: {} });
    expect(status).toMatchObject({ ok: true, result: { batteryLevel: 62, hinges: "open" } });
    const frame = await driver.ctx!.callTool({ callId: "c2", name: "device__capture_latest_frame_info", arguments: {} });
    expect(frame).toMatchObject({ ok: true, result: { width: 432, height: 768 } });
    await session.stop();
  });
});
