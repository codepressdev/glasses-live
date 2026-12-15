import { describe, expect, it } from "vitest";
import {
  bytesToBase64,
  GeminiLiveDriver,
  LiveDeviceSession,
  ManualClock,
  MemoryDeviceAdapter,
  OpenAIRealtimeDriver,
  pcm16ToBytes,
  type HostMessage,
  type ModelDriver,
} from "../src/index.js";
import { FakeWebSocket, jpeg, silence, tone, until } from "./helpers.js";

function rig(makeDriver: (factory: (url: string, init: { protocols?: string[]; headers?: Record<string, string> }) => FakeWebSocket) => ModelDriver) {
  const sockets: FakeWebSocket[] = [];
  const factory = (url: string, init: { protocols?: string[]; headers?: Record<string, string> }) => {
    const s = new FakeWebSocket(url, init);
    sockets.push(s);
    queueMicrotask(() => s.open());
    return s;
  };
  const driver = makeDriver(factory);
  const clock = new ManualClock();
  const adapter = new MemoryDeviceAdapter({
    kind: "glasses",
    capabilities: { deviceTools: [{ name: "read_battery", description: "Battery level" }] },
    toolHandlers: { read_battery: () => ({ percent: 82 }) },
  });
  const session = new LiveDeviceSession({ adapter, driver, clock, voice: "marin" });
  const events: HostMessage[] = [];
  session.onEvent((e) => events.push(e));
  const feed = (ms: number, loud: boolean) => {
    for (let t = 0; t < ms; t += 20) {
      adapter.emitAudio(loud ? tone(20) : silence(20));
      clock.advance(20);
    }
  };
  const finals = () => events.filter((e): e is Extract<HostMessage, { type: "transcript" }> => e.type === "transcript" && e.final);
  return { sockets, driver, clock, adapter, session, events, feed, finals, socket: () => sockets[0]! };
}

const pcmB64 = (samples: number) => bytesToBase64(pcm16ToBytes(new Int16Array(samples)));

describe("OpenAIRealtimeDriver", () => {
  it("configures gpt-realtime with 24 kHz PCM, voice, tools and server VAD", async () => {
    const r = rig((webSocketFactory) => new OpenAIRealtimeDriver({ apiKey: "sk-test", webSocketFactory }));
    await r.session.start();
    const s = r.socket();
    expect(s.url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime");
    expect(s.init.headers).toEqual({ Authorization: "Bearer sk-test" });
    const update = s.ofType("session.update")[0]!.session as Record<string, any>;
    expect(update.type).toBe("realtime");
    expect(update.audio.input.format).toEqual({ type: "audio/pcm", rate: 24000 });
    expect(update.audio.output).toEqual({ format: { type: "audio/pcm", rate: 24000 }, voice: "marin" });
    expect(update.audio.input.turn_detection.type).toBe("server_vad");
    expect(update.tools).toEqual([{ type: "function", name: "device__read_battery", description: "Battery level", parameters: { type: "object", properties: {} } }]);
  });

  it("streams 24 kHz audio, attaches fresh frames as input_image and prunes beyond 4 images", async () => {
    const r = rig((webSocketFactory) => new OpenAIRealtimeDriver({ apiKey: "k", webSocketFactory }));
    await r.session.start();
    r.feed(200, false);
    for (let turn = 0; turn < 6; turn++) {
      r.adapter.emitFrame({ jpeg: jpeg(64, turn), capturedAtMs: r.clock.now() });
      r.feed(300, true);
      r.feed(800, false);
    }
    const s = r.socket();
    const appends = s.ofType("input_audio_buffer.append");
    expect(appends.length).toBeGreaterThan(0);
    // 16 kHz device audio was resampled to 24 kHz: 20 ms → 480 samples → 960 bytes → 1280 base64 chars.
    expect((appends[0]!.audio as string).length).toBe(1280);
    const images = s.ofType("conversation.item.create").filter((m) => (m.item as any).content[0].type === "input_image");
    expect(images).toHaveLength(6);
    expect((images[0]!.item as any).content[0].image_url).toMatch(/^data:image\/jpeg;base64,/);
    const deletes = s.ofType("conversation.item.delete").map((m) => m.item_id);
    expect(deletes).toEqual([(images[0]!.item as any).id, (images[1]!.item as any).id]);
    expect(r.session.getDisclosure().audioSecondsSent).toBeCloseTo(0.2 + 6 * 1.1, 1);
  });

  it("dispatches tool calls through the router and resumes the response", async () => {
    const r = rig((webSocketFactory) => new OpenAIRealtimeDriver({ apiKey: "k", webSocketFactory }));
    await r.session.start();
    const s = r.socket();
    s.receive({ type: "response.created", response: { id: "resp_1" } });
    s.receive({
      type: "response.done",
      response: { id: "resp_1", status: "completed", output: [{ type: "function_call", call_id: "call_1", name: "device__read_battery", arguments: "{}" }] },
    });
    await until(() => s.ofType("response.create").length === 1, "response.create");
    expect(r.adapter.toolCalls).toEqual([{ name: "read_battery", args: {} }]);
    expect(s.ofType("conversation.item.create").at(-1)).toEqual({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ ok: true, result: { percent: 82 } }) },
    });
  });

  it("barge-in cancels, truncates at playedMs and records only the heard prefix", async () => {
    const r = rig((webSocketFactory) => new OpenAIRealtimeDriver({ apiKey: "k", webSocketFactory }));
    await r.session.start();
    const s = r.socket();
    s.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_u", transcript: "Which bar is neutral?" });
    s.receive({ type: "response.created", response: { id: "resp_1" } });
    s.receive({ type: "response.output_audio_transcript.delta", response_id: "resp_1", delta: "The silver bar on the right is the neutral bus." });
    for (let i = 0; i < 20; i++) s.receive({ type: "response.output_audio.delta", response_id: "resp_1", item_id: "item_a", delta: pcmB64(2400) });
    await until(() => r.adapter.playedMs(1) === 2000, "2 s of audio");
    r.clock.advance(800);
    r.feed(60, true);
    await until(() => s.ofType("conversation.item.truncate").length === 1, "truncate");
    expect(s.ofType("response.cancel")).toHaveLength(1);
    // The VAD needs 30 ms of speech, so it fires on the second 20 ms chunk, 820 ms into playback.
    expect(s.ofType("conversation.item.truncate")[0]).toEqual({ type: "conversation.item.truncate", item_id: "item_a", content_index: 0, audio_end_ms: 820 });
    expect(r.adapter.flushes).toEqual([{ seq: 1, reason: "barge_in" }]);
    expect(r.events.some((e) => e.type === "playback.flush")).toBe(true);
    expect(r.finals().map((f) => [f.role, f.text, f.interrupted ?? false])).toEqual([
      ["user", "Which bar is neutral?", false],
      ["assistant", "The silver bar on", true],
    ]);
    // Late deltas for the cancelled response are dropped.
    s.receive({ type: "response.output_audio.delta", response_id: "resp_1", item_id: "item_a", delta: pcmB64(2400) });
    await new Promise((res) => setTimeout(res, 5));
    expect(r.adapter.playedMs(1)).toBe(2000);
  });
});

describe("GeminiLiveDriver", () => {
  it("sets up BidiGenerateContent with sliding-window compression, tools and transcription", async () => {
    const r = rig((webSocketFactory) => new GeminiLiveDriver({ apiKey: "g-key", webSocketFactory }));
    const started = r.session.start();
    await until(() => (r.sockets[0]?.json().length ?? 0) > 0, "setup");
    const s = r.socket();
    expect(s.url).toContain("GenerativeService.BidiGenerateContent?key=g-key");
    const setup = s.json()[0]!.setup as Record<string, any>;
    expect(setup.contextWindowCompression).toEqual({ slidingWindow: {} });
    expect(setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("marin");
    expect(setup.tools[0].functionDeclarations[0].name).toBe("device__read_battery");
    expect(setup.inputAudioTranscription).toEqual({});
    s.receive(new TextEncoder().encode(JSON.stringify({ setupComplete: {} }))); // Live API sends JSON in binary frames
    await started;
    r.adapter.emitFrame({ jpeg: jpeg(10), capturedAtMs: r.clock.now() });
    r.feed(300, true);
    const realtime = s.json().filter((m) => m.realtimeInput);
    expect(realtime.some((m) => (m.realtimeInput as any).audio?.mimeType === "audio/pcm;rate=16000")).toBe(true);
    expect(realtime.some((m) => (m.realtimeInput as any).video?.mimeType === "image/jpeg")).toBe(true);
  });

  it("plays audio, answers tool calls and handles barge-in", async () => {
    const r = rig((webSocketFactory) => new GeminiLiveDriver({ apiKey: "g", webSocketFactory }));
    const started = r.session.start();
    await until(() => (r.sockets[0]?.json().length ?? 0) > 0, "setup");
    const s = r.socket();
    s.receive({ setupComplete: {} });
    await started;

    s.receive({ toolCall: { functionCalls: [{ id: "fc_1", name: "device__read_battery", args: {} }] } });
    await until(() => s.json().some((m) => m.toolResponse), "toolResponse");
    expect(s.json().find((m) => m.toolResponse)).toEqual({
      toolResponse: { functionResponses: [{ id: "fc_1", name: "device__read_battery", response: { result: { percent: 82 } } }] },
    });

    s.receive({ serverContent: { inputTranscription: { text: "Which bar is neutral?" } } });
    for (let i = 0; i < 10; i++) {
      s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcmB64(4800) } }] } } });
    }
    s.receive({ serverContent: { outputTranscription: { text: "The silver bar on the right is the neutral bus." } } });
    await until(() => r.adapter.playedMs() === 2000, "audio");
    r.clock.advance(1000);
    r.feed(60, true);
    expect(r.adapter.flushes).toEqual([{ seq: 1, reason: "barge_in" }]);
    const interrupted = r.finals().find((f) => f.interrupted);
    expect(interrupted?.text).toBe("The silver bar on the");
    expect(r.finals()[0]).toMatchObject({ role: "user", text: "Which bar is neutral?" });
    s.receive({ serverContent: { interrupted: true } });
    s.receive({ serverContent: { turnComplete: true } });
    await new Promise((res) => setTimeout(res, 5));
    expect(r.finals().filter((f) => f.role === "assistant")).toHaveLength(1);
  });
});
