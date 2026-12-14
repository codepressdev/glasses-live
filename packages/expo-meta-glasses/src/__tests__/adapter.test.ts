import { describe, expect, it, vi } from "vitest";

vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));

import { createMetaWearablesDeviceAdapter } from "../adapter";
import { bytesToBase64 } from "../base64";
import type { LiveAudioFrame, LiveDeviceAdapter, LiveDeviceEvent, LiveSensorUpdate, LiveVideoFrame } from "../types";
import { createFakeNative, SAMPLE_STATUS } from "./fakeNative";

function setup() {
  const native = createFakeNative();
  const adapter = createMetaWearablesDeviceAdapter({ nativeModule: native, startOptions: { jpegMaxFps: 1 } });
  return { native, adapter };
}

describe("LiveDeviceAdapter conformance", () => {
  it("declares glasses capabilities with both device tools", () => {
    const { adapter } = setup();
    // Compile-time: the adapter is a LiveDeviceAdapter.
    const generic: LiveDeviceAdapter = adapter;
    expect(generic.kind).toBe("glasses");
    expect(generic.id).toBe("meta-glasses");
    expect(generic.capabilities).toMatchObject({ audioIn: true, audioOut: true, videoIn: true, sensorIn: true });
    expect(generic.capabilities.deviceTools.map((t) => t.name)).toEqual(["read_glasses_status", "capture_latest_frame_info"]);
    expect(generic.listDeviceTools()).toEqual(generic.capabilities.deviceTools);
    for (const tool of generic.listDeviceTools()) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.parameters).toMatchObject({ type: "object" });
    }
  });

  it("does nothing native before startSession()", async () => {
    const { native, adapter } = setup();
    adapter.pushAudio(new Uint8Array([1, 2, 3, 4]));
    expect(native.calls).toEqual([]);
    await adapter.connect();
    expect(native.calls.map((c) => c.method)).toEqual(["configure"]);
  });

  it("starts with merged options and reports state transitions", async () => {
    const { native, adapter } = setup();
    const events: LiveDeviceEvent[] = [];
    adapter.onEvent((e) => events.push(e));
    await adapter.startSession({ jpegMaxDimension: 512 });
    expect(native.calls.find((c) => c.method === "start")?.args[0]).toEqual({ jpegMaxFps: 1, jpegMaxDimension: 512 });
    expect(adapter.getSessionState()).toBe("running");
    expect(events.filter((e) => e.type === "state").map((e) => e.state)).toEqual(["starting", "running"]);
    expect(events.find((e) => e.type === "started")).toMatchObject({ hfpLeadMs: 2000, videoStarted: true });
  });

  it("drops capture events outside a running session and decodes them inside", async () => {
    const { native, adapter } = setup();
    const audio: LiveAudioFrame[] = [];
    const video: LiveVideoFrame[] = [];
    adapter.onAudioFrame((f) => audio.push(f));
    adapter.onVideoFrame((f) => video.push(f));
    await adapter.connect();
    native.emit("onAudioChunk", { data: bytesToBase64(new Uint8Array([9, 9])), sampleRate: 16000, capturedAtMs: 1, seq: 0 });
    expect(audio).toHaveLength(0);

    await adapter.startSession();
    native.emit("onAudioChunk", { data: bytesToBase64(new Uint8Array([1, 0, 2, 0])), sampleRate: 16000, capturedAtMs: 5, seq: 1 });
    native.emit("onVideoFrame", { data: bytesToBase64(new Uint8Array([0xff, 0xd8, 0xff])), width: 432, height: 768, capturedAtMs: 6, seq: 1 });
    expect(audio).toEqual([{ pcm16: new Uint8Array([1, 0, 2, 0]), sampleRate: 16000, channels: 1, capturedAtMs: 5, seq: 1 }]);
    expect(video[0]).toMatchObject({ mimeType: "image/jpeg", width: 432, height: 768, seq: 1 });
    expect(Array.from(video[0]!.jpeg)).toEqual([0xff, 0xd8, 0xff]);

    await adapter.stopSession();
    native.emit("onAudioChunk", { data: bytesToBase64(new Uint8Array([7, 7])), sampleRate: 16000, capturedAtMs: 9, seq: 2 });
    expect(audio).toHaveLength(1);
    expect(native.calls.find((c) => c.method === "stop")?.args[0]).toBe("requested");
  });

  it("emits sensor telemetry as protocol sensor.update messages", async () => {
    const { native, adapter } = setup();
    const updates: LiveSensorUpdate[] = [];
    adapter.onSensorUpdate((u) => updates.push(u));
    await adapter.connect();
    native.emit("onSensorUpdate", { key: "glasses.battery", capturedAtMs: 10, data: { level: 41, charging: "notCharging" } });
    native.emit("onSensorUpdate", { key: "glasses.hinges", capturedAtMs: 11, ttlMs: 60000, data: { state: "closed" } });
    expect(updates).toEqual([
      { type: "sensor.update", key: "glasses.battery", capturedAtMs: 10, data: { level: 41, charging: "notCharging" } },
      { type: "sensor.update", key: "glasses.hinges", capturedAtMs: 11, ttlMs: 60000, data: { state: "closed" } },
    ]);
  });

  it("follows a native stop when the hinges close", async () => {
    const { native, adapter } = setup();
    const events: LiveDeviceEvent[] = [];
    const audio: LiveAudioFrame[] = [];
    adapter.onEvent((e) => events.push(e));
    adapter.onAudioFrame((f) => audio.push(f));
    await adapter.startSession();
    native.emit("onDeviceEvent", { type: "hinges_closed" });
    native.emit("onDeviceEvent", { type: "state", state: "idle", reason: "hinges_closed" });
    expect(adapter.getSessionState()).toBe("idle");
    native.emit("onAudioChunk", { data: bytesToBase64(new Uint8Array([1, 1])), sampleRate: 16000, capturedAtMs: 1, seq: 3 });
    expect(audio).toHaveLength(0);
    expect(events.map((e) => e.type)).toContain("hinges_closed");
    expect(events.at(-1)).toEqual({ type: "state", state: "idle", reason: "hinges_closed" });
  });

  it("executes read_glasses_status and capture_latest_frame_info", async () => {
    const { native, adapter } = setup();
    await expect(adapter.invokeDeviceTool("read_glasses_status")).resolves.toEqual({ ok: true, result: SAMPLE_STATUS });
    await expect(adapter.invokeDeviceTool("capture_latest_frame_info", { includeImage: true })).resolves.toMatchObject({
      ok: true,
      result: { width: 432, height: 768 },
    });
    expect(native.calls.find((c) => c.method === "captureLatestFrameInfo")?.args).toEqual([true]);
    await expect(adapter.invokeDeviceTool("self_destruct")).resolves.toEqual({ ok: false, error: "Unknown device tool: self_destruct" });
  });

  it("turns native tool failures into tool errors", async () => {
    const native = createFakeNative();
    native.readGlassesStatus = async () => {
      throw new Error("glasses asleep");
    };
    native.captureLatestFrameInfo = async () => null;
    const adapter = createMetaWearablesDeviceAdapter({ nativeModule: native });
    await expect(adapter.invokeDeviceTool("read_glasses_status")).resolves.toEqual({ ok: false, error: "glasses asleep" });
    await expect(adapter.invokeDeviceTool("capture_latest_frame_info")).resolves.toMatchObject({ ok: false });
  });

  it("pushes reply audio as base64 PCM16 and flushes with playedMs", async () => {
    const { native, adapter } = setup();
    await adapter.startSession();
    adapter.pushAudio(new Uint8Array([1, 2, 3, 4]));
    adapter.pushAudio(new Uint8Array([5, 6]), 16000);
    adapter.pushAudio(new Uint8Array());
    const pushes = native.calls.filter((c) => c.method === "pushAudio");
    expect(pushes.map((c) => c.args)).toEqual([
      ["AQIDBA==", 24000],
      ["BQY=", 16000],
    ]);
    expect(adapter.flushAudio()).toEqual({ playedMs: 1234, droppedMs: 560, flushLatencyMs: 3 });
  });

  it("resets to idle when native start fails", async () => {
    const native = createFakeNative();
    native.start = async () => {
      throw new Error("audio_not_on_glasses");
    };
    const adapter = createMetaWearablesDeviceAdapter({ nativeModule: native });
    await expect(adapter.startSession({ requireGlassesAudioRoute: true })).rejects.toThrow("audio_not_on_glasses");
    expect(adapter.getSessionState()).toBe("idle");
  });

  it("removes native listeners on disconnect", async () => {
    const { native, adapter } = setup();
    await adapter.connect();
    expect(native.listenerCount()).toBe(4);
    await adapter.startSession();
    await adapter.disconnect();
    expect(native.listenerCount()).toBe(0);
    expect(native.calls.map((c) => c.method)).toContain("stop");
  });

  it("isolates a throwing listener", async () => {
    const { native, adapter } = setup();
    const seen: string[] = [];
    adapter.onSensorUpdate(() => {
      throw new Error("bad listener");
    });
    adapter.onSensorUpdate((u) => seen.push(u.key));
    await adapter.connect();
    native.emit("onSensorUpdate", { key: "glasses.battery", capturedAtMs: 1, data: {} });
    expect(seen).toEqual(["glasses.battery"]);
  });
});
