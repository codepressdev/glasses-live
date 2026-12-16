import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));

import { createMetaWearablesDeviceAdapter, PLAYBACK_PROGRESS_INTERVAL_MS } from "../adapter";
import { bytesToBase64 } from "../base64";
import type {
  AudioFrame,
  LiveDeviceAdapter,
  LiveDeviceEvent,
  MetaGlassesEvent,
  SensorUpdate,
  VideoFrame,
} from "../types";
import { createFakeNative, SAMPLE_STATUS } from "./fakeNative";

function setup() {
  const native = createFakeNative();
  const adapter = createMetaWearablesDeviceAdapter({ nativeModule: native, startOptions: { jpegMaxFps: 1 } });
  const events: LiveDeviceEvent[] = [];
  const glassesEvents: MetaGlassesEvent[] = [];
  adapter.onEvent((e) => events.push(e));
  adapter.onGlassesEvent((e) => glassesEvents.push(e));
  return { native, adapter, events, glassesEvents };
}

function pcmBase64(samples: number[]): string {
  return bytesToBase64(new Uint8Array(new Int16Array(samples).buffer));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("LiveDeviceAdapter conformance", () => {
  it("declares glasses capabilities with both device tools", () => {
    const { adapter } = setup();
    // Compile-time: the adapter is a LiveDeviceAdapter.
    const generic: LiveDeviceAdapter = adapter;
    expect(generic.kind).toBe("glasses");
    expect(generic.id).toBe("meta-glasses");
    expect(generic.capabilities).toMatchObject({ audioIn: true, audioOut: true, videoIn: true, sensorIn: true });
    expect(adapter.capabilities.deviceTools.map((t) => t.name)).toEqual(["read_glasses_status", "capture_latest_frame_info"]);
    expect(adapter.listDeviceTools()).toEqual(adapter.capabilities.deviceTools);
    for (const tool of adapter.listDeviceTools()) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.parameters).toMatchObject({ type: "object" });
    }
  });

  it("does nothing native before startSession()", async () => {
    const { native, adapter, events } = setup();
    adapter.pushAudio({ pcm: new Int16Array([1, 2]), sampleRate: 24000, seq: 1 });
    expect(native.calls).toEqual([]);
    await adapter.connect();
    expect(native.calls.map((c) => c.method)).toEqual(["configure"]);
    expect(events).toEqual([{ type: "connected" }]);
  });

  it("starts with merged options and reports state transitions as glasses events", async () => {
    const { native, adapter, events, glassesEvents } = setup();
    await adapter.startSession({ jpegMaxDimension: 512 });
    expect(native.calls.find((c) => c.method === "start")?.args[0]).toEqual({ jpegMaxFps: 1, jpegMaxDimension: 512 });
    expect(adapter.getSessionState()).toBe("running");
    expect(glassesEvents.filter((e) => e.type === "state").map((e) => e.state)).toEqual(["starting", "running"]);
    expect(glassesEvents.find((e) => e.type === "started")).toMatchObject({ hfpLeadMs: 2000, videoStarted: true });
    // Nothing a host session would misread.
    expect(events).toEqual([]);
  });

  it("drops capture outside a running session and decodes it inside", async () => {
    const { native, adapter } = setup();
    const audio: AudioFrame[] = [];
    const video: VideoFrame[] = [];
    adapter.onAudioFrame((f) => audio.push(f));
    adapter.onVideoFrame((f) => video.push(f));
    await adapter.connect();
    native.emit("onAudioChunk", { data: pcmBase64([9]), sampleRate: 16000, capturedAtMs: 1, seq: 0 });
    expect(audio).toHaveLength(0);

    await adapter.startSession();
    native.emit("onAudioChunk", { data: pcmBase64([1, -2, 32767]), sampleRate: 16000, capturedAtMs: 5, seq: 1 });
    native.emit("onVideoFrame", { data: bytesToBase64(new Uint8Array([0xff, 0xd8, 0xff])), width: 432, height: 768, capturedAtMs: 6, seq: 1 });
    expect(audio).toEqual([{ pcm: new Int16Array([1, -2, 32767]), sampleRate: 16000, capturedAtMs: 5, seq: 1 }]);
    expect(video[0]).toMatchObject({ width: 432, height: 768, capturedAtMs: 6, seq: 1 });
    expect(Array.from(video[0]!.jpeg)).toEqual([0xff, 0xd8, 0xff]);

    await adapter.stopSession();
    native.emit("onAudioChunk", { data: pcmBase64([7]), sampleRate: 16000, capturedAtMs: 9, seq: 2 });
    expect(audio).toHaveLength(1);
    expect(native.calls.find((c) => c.method === "stop")?.args[0]).toBe("requested");
  });

  it("emits sensor telemetry as protocol sensor.update fields", async () => {
    const { native, adapter } = setup();
    const updates: SensorUpdate[] = [];
    adapter.onSensorUpdate((u) => updates.push(u));
    await adapter.connect();
    native.emit("onSensorUpdate", { key: "glasses.battery", capturedAtMs: 10, data: { level: 41, charging: "notCharging" } });
    native.emit("onSensorUpdate", { key: "glasses.hinges", capturedAtMs: 11, ttlMs: 60000, data: { state: "closed" } });
    expect(updates).toEqual([
      { key: "glasses.battery", capturedAtMs: 10, data: { level: 41, charging: "notCharging" } },
      { key: "glasses.hinges", capturedAtMs: 11, ttlMs: 60000, data: { state: "closed" } },
    ]);
  });

  it("asks the host to stop once when the hinges close, and drops capture after", async () => {
    const { native, adapter, events, glassesEvents } = setup();
    const audio: AudioFrame[] = [];
    adapter.onAudioFrame((f) => audio.push(f));
    await adapter.startSession();
    native.emit("onDeviceEvent", { type: "hinges_closed" });
    native.emit("onDeviceEvent", { type: "state", state: "idle", reason: "hinges_closed" });
    expect(adapter.getSessionState()).toBe("idle");
    native.emit("onAudioChunk", { data: pcmBase64([1]), sampleRate: 16000, capturedAtMs: 1, seq: 3 });
    expect(audio).toHaveLength(0);
    expect(events).toEqual([{ type: "session.stop.requested" }]);
    expect(glassesEvents.map((e) => e.type)).toContain("hinges_closed");
    expect(glassesEvents.at(-1)).toEqual({ type: "state", state: "idle", reason: "hinges_closed" });
    // The host's follow-up stop is a no-op on an idle session.
    await adapter.stopSession();
    expect(native.calls.filter((c) => c.method === "stop")).toHaveLength(0);
  });

  it("does not echo its own stop back as a device request", async () => {
    const { native, adapter, events } = setup();
    await adapter.startSession();
    native.stop = async (reason) => {
      native.emit("onDeviceEvent", { type: "state", state: "stopping", reason });
      native.emit("onDeviceEvent", { type: "state", state: "idle", reason });
    };
    await adapter.stopSession("user");
    expect(events).toEqual([]);
  });

  it("maps native errors and a misrouted audio path to device errors", async () => {
    const { native, adapter, events } = setup();
    await adapter.startSession();
    native.emit("onDeviceEvent", { type: "audio_not_on_glasses", message: "Audio is Speaker instead of the glasses." });
    native.emit("onDeviceEvent", { type: "error", code: "camera_stream_failed", message: "stream died" });
    native.emit("onDeviceEvent", { type: "stream_state", state: "streaming" });
    expect(events).toEqual([
      { type: "error", code: "audio_not_on_glasses", message: "Audio is Speaker instead of the glasses." },
      { type: "error", code: "camera_stream_failed", message: "stream died" },
    ]);
  });

  it("runs read_glasses_status and capture_latest_frame_info, rejecting on failure", async () => {
    const { native, adapter } = setup();
    await expect(adapter.invokeDeviceTool("read_glasses_status")).resolves.toEqual(SAMPLE_STATUS);
    await expect(adapter.invokeDeviceTool("capture_latest_frame_info")).resolves.toMatchObject({
      width: 432,
      height: 768,
    });
    expect(native.calls.find((c) => c.method === "captureLatestFrameInfo")?.args).toEqual([false]);
    await expect(adapter.invokeDeviceTool("self_destruct")).rejects.toThrow("Unknown device tool: self_destruct");

    native.readGlassesStatus = async () => {
      throw new Error("glasses asleep");
    };
    native.captureLatestFrameInfo = async () => null;
    await expect(adapter.invokeDeviceTool("read_glasses_status")).rejects.toThrow("glasses asleep");
    await expect(adapter.invokeDeviceTool("capture_latest_frame_info")).rejects.toThrow(/No camera frame/);
  });

  it("capture_latest_frame_info never asks for the image, even if a model passes includeImage: true", async () => {
    const { native, adapter } = setup();
    const tool = adapter.listDeviceTools().find((t) => t.name === "capture_latest_frame_info");
    expect(tool?.parameters).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(tool?.description).not.toMatch(/includeImage|base64/);
    native.captureLatestFrameInfo = async (includeImage) => {
      native.calls.push({ method: "captureLatestFrameInfo", args: [includeImage] });
      return { width: 432, height: 768, bytes: 40_000, capturedAtMs: 1, ageMs: 80, seq: 9, ...(includeImage ? { jpegBase64: "A".repeat(150_000) } : {}) };
    };
    const info = (await adapter.invokeDeviceTool("capture_latest_frame_info", { includeImage: true })) as Record<string, unknown>;
    expect(native.calls.filter((c) => c.method === "captureLatestFrameInfo").map((c) => c.args)).toEqual([[false]]);
    expect(info.jpegBase64).toBeUndefined();
    expect(JSON.stringify(info).length).toBeLessThan(1024);
  });

  it("pushes reply audio as base64 PCM16 at the chunk's rate", async () => {
    const { native, adapter } = setup();
    await adapter.startSession();
    adapter.pushAudio({ pcm: new Int16Array([0x0201, 0x0403]), sampleRate: 24000, seq: 1 });
    adapter.pushAudio({ pcm: new Int16Array([0x0605]), sampleRate: 16000, seq: 1 });
    adapter.pushAudio({ pcm: new Int16Array(), sampleRate: 24000, seq: 1 });
    // A view into a larger buffer sends only its own samples.
    adapter.pushAudio({ pcm: new Int16Array([9, 0x0807, 9]).subarray(1, 2), sampleRate: 24000, seq: 2 });
    expect(native.calls.filter((c) => c.method === "pushAudio").map((c) => c.args)).toEqual([
      ["AQIDBA==", 24000],
      ["BQY=", 16000],
      ["Bwg=", 24000],
    ]);
    await adapter.stopSession();
  });

  it("reports exact playback.progress per response and a final value on flush", async () => {
    vi.useFakeTimers();
    const { native, adapter, events } = setup();
    let playedMs = 0;
    native.getPlaybackState = () => ({ playedMs, queuedMs: 0, playing: true });
    native.flushPlayback = () => ({ playedMs, droppedMs: 0, flushLatencyMs: 1 });
    await adapter.startSession();

    adapter.pushAudio({ pcm: new Int16Array(4800), sampleRate: 24000, seq: 1 }); // 200 ms
    adapter.pushAudio({ pcm: new Int16Array(2400), sampleRate: 24000, seq: 2 }); // 100 ms
    adapter.pushAudio({ pcm: new Int16Array(4800), sampleRate: 24000, seq: 2 }); // 200 ms
    playedMs = 150;
    vi.advanceTimersByTime(PLAYBACK_PROGRESS_INTERVAL_MS);
    playedMs = 260;
    vi.advanceTimersByTime(PLAYBACK_PROGRESS_INTERVAL_MS);
    vi.advanceTimersByTime(PLAYBACK_PROGRESS_INTERVAL_MS); // unchanged: no repeat
    playedMs = 275;
    adapter.flushAudio({ seq: 2, reason: "barge_in" });

    expect(events).toEqual([
      { type: "playback.progress", seq: 1, playedMs: 150 },
      { type: "playback.progress", seq: 1, playedMs: 200 },
      { type: "playback.progress", seq: 2, playedMs: 60 },
      { type: "playback.progress", seq: 2, playedMs: 75 },
    ]);
    // Polling stops after a flush.
    playedMs = 999;
    vi.advanceTimersByTime(10 * PLAYBACK_PROGRESS_INTERVAL_MS);
    expect(events).toHaveLength(4);
    await adapter.stopSession();
  });

  it("stops polling once everything queued has played", async () => {
    vi.useFakeTimers();
    const { native, adapter, events } = setup();
    let polls = 0;
    native.getPlaybackState = () => {
      polls++;
      return { playedMs: 100, queuedMs: 0, playing: false };
    };
    await adapter.startSession();
    adapter.pushAudio({ pcm: new Int16Array(2400), sampleRate: 24000, seq: 7 });
    vi.advanceTimersByTime(20 * PLAYBACK_PROGRESS_INTERVAL_MS);
    expect(polls).toBe(1);
    expect(events).toEqual([{ type: "playback.progress", seq: 7, playedMs: 100 }]);
    await adapter.stopSession();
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

  it("starts cleanly when native reports running before start() resolves", async () => {
    const { native, adapter, events, glassesEvents } = setup();
    const nativeStart = native.start;
    // The native controller emits `starting` and `running` before it returns its result.
    native.start = async (options) => {
      native.emit("onDeviceEvent", { type: "state", state: "starting" });
      await Promise.resolve();
      native.emit("onDeviceEvent", { type: "state", state: "running" });
      return nativeStart(options);
    };
    await expect(adapter.startSession()).resolves.toBeUndefined();
    expect(adapter.getSessionState()).toBe("running");
    expect(glassesEvents.filter((e) => e.type === "state").map((e) => e.state)).toEqual(["starting", "running"]);
    expect(glassesEvents.find((e) => e.type === "started")).toMatchObject({ hfpLeadMs: 2000, videoStarted: true });
    expect(events).toEqual([]);
  });

  it("surfaces the native start error without asking the host to stop", async () => {
    const { native, adapter, events } = setup();
    // The native controller emits `idle` / `start_failed` before its promise rejects.
    native.start = async () => {
      native.emit("onDeviceEvent", { type: "state", state: "starting" });
      await Promise.resolve();
      native.emit("onDeviceEvent", { type: "state", state: "idle", reason: "start_failed" });
      throw new Error("audio_session_failed: Microphone permission is off.");
    };
    await expect(adapter.startSession()).rejects.toThrow("audio_session_failed: Microphone permission is off.");
    expect(events.filter((e) => e.type === "session.stop.requested")).toEqual([]);
    expect(adapter.getSessionState()).toBe("idle");
    // A later start is not blocked by the failed one.
    native.start = createFakeNative().start;
    await adapter.startSession();
    expect(adapter.getSessionState()).toBe("running");
  });

  it("still fails the start and asks the host to stop when the hinges close while starting", async () => {
    const { native, adapter, events } = setup();
    const nativeStart = native.start;
    native.start = async (options) => {
      native.emit("onDeviceEvent", { type: "state", state: "starting" });
      await Promise.resolve();
      native.emit("onDeviceEvent", { type: "hinges_closed" });
      return nativeStart(options);
    };
    await expect(adapter.startSession()).rejects.toThrow("The glasses session ended while starting.");
    expect(events).toEqual([{ type: "session.stop.requested" }]);
  });

  it("fails the start when the hinges close and native then reports running", async () => {
    const { native, adapter, events } = setup();
    const nativeStart = native.start;
    native.start = async (options) => {
      native.emit("onDeviceEvent", { type: "hinges_closed" });
      native.emit("onDeviceEvent", { type: "state", state: "running" });
      return nativeStart(options);
    };
    await expect(adapter.startSession()).rejects.toThrow("The glasses session ended while starting.");
    expect(events).toEqual([{ type: "session.stop.requested" }]);
  });

  it("removes native listeners on disconnect", async () => {
    const { native, adapter, events } = setup();
    await adapter.connect();
    expect(native.listenerCount()).toBe(4);
    await adapter.startSession();
    await adapter.disconnect();
    expect(native.listenerCount()).toBe(0);
    expect(native.calls.map((c) => c.method)).toContain("stop");
    expect(events).toEqual([{ type: "connected" }, { type: "disconnected" }]);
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
