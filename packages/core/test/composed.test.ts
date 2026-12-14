import { describe, expect, it } from "vitest";
import {
  AnthropicVisionAdapter,
  ComposedTurnDriver,
  GeminiVisionAdapter,
  LiveDeviceSession,
  ManualClock,
  MemoryDeviceAdapter,
  MockSttAdapter,
  MockTtsAdapter,
  MockVisionLlmAdapter,
  OpenAICompatibleVisionAdapter,
  SseTurnEndpointAdapter,
  type FetchLike,
  type HostMessage,
  type ResponseLike,
  type VisionLlmAdapter,
} from "../src/index.js";
import { controlledResponse, jpeg, silence, sseResponse, tone, until } from "./helpers.js";

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}

function fakeFetch(responder: (req: Captured, index: number) => ResponseLike): { fetch: FetchLike; requests: Captured[] } {
  const requests: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    const req: Captured = { url, headers: init.headers, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    if (init.signal) req.signal = init.signal;
    requests.push(req);
    return responder(req, requests.length - 1);
  };
  return { fetch, requests };
}

function rig(llm: VisionLlmAdapter, opts: { audioOut?: boolean; tools?: boolean; transcript?: string } = {}) {
  const clock = new ManualClock();
  const adapter = new MemoryDeviceAdapter({
    kind: "glasses",
    capabilities: {
      audioOut: opts.audioOut ?? true,
      sensorIn: true,
      ...(opts.tools ? { deviceTools: [{ name: "read_battery", description: "Battery level", parameters: { type: "object", properties: {} } }] } : {}),
    },
    toolHandlers: { read_battery: () => ({ percent: 82 }) },
  });
  const tts = new MockTtsAdapter({ msPerChar: 60 });
  const stt = new MockSttAdapter({ transcripts: [opts.transcript ?? "Which bar is the neutral bus?", "Wait, what about the copper one?"] });
  const driver = new ComposedTurnDriver({ stt, llm, tts });
  const session = new LiveDeviceSession({ adapter, driver, clock });
  const events: HostMessage[] = [];
  session.onEvent((e) => events.push(e));
  const speak = (ms = 600) => {
    for (let t = 0; t < 200; t += 20) {
      adapter.emitAudio(silence(20));
      clock.advance(20);
    }
    for (let t = 0; t < ms; t += 20) {
      adapter.emitAudio(tone(20));
      clock.advance(20);
    }
    for (let t = 0; t < 800; t += 20) {
      adapter.emitAudio(silence(20));
      clock.advance(20);
    }
  };
  const finals = () => events.filter((e): e is Extract<HostMessage, { type: "transcript" }> => e.type === "transcript" && e.final);
  return { clock, adapter, tts, stt, driver, session, events, speak, finals };
}

const anthropicEvents = (text: string[]) => [
  { type: "message_start", message: { id: "msg_1" } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  ...text.map((t) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })),
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" } },
  { type: "message_stop" },
];

describe("ComposedTurnDriver × Anthropic Claude", () => {
  it("sends clause 1 to TTS before clause 2 has finished streaming", async () => {
    const stream = controlledResponse();
    const { fetch, requests } = fakeFetch(() => stream.response);
    const llm = new AnthropicVisionAdapter({ apiKey: "test-key", fetch });
    const { clock, adapter, tts, session, speak, finals } = rig(llm);
    await session.start();
    adapter.emitFrame({ jpeg: jpeg(321), capturedAtMs: clock.now() + 200 });
    speak();
    await until(() => requests.length === 1, "LLM request");

    const req = requests[0]!;
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req.headers["x-api-key"]).toBe("test-key");
    expect(req.headers["anthropic-version"]).toBe("2023-06-01");
    expect(req.body.stream).toBe(true);
    expect(req.body.model).toBe("claude-sonnet-5-5");
    const content = (req.body.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    expect(content[0]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/jpeg" } });
    expect(content.at(-1)).toEqual({ type: "text", text: "Which bar is the neutral bus?" });

    const sse = (e: Record<string, unknown>) => stream.push(`event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`);
    const [start, block, d1, d2, d3, stop, delta, end] = anthropicEvents([
      "The silver bar on the right ",
      "is the neutral bus. The copper",
      " bar is ground.",
    ]);
    for (const e of [start, block, d1, d2]) sse(e!);
    await until(() => tts.requests.length === 1, "first clause TTS");
    expect(tts.requests).toEqual(["The silver bar on the right is the neutral bus."]);
    expect(adapter.played.length).toBeGreaterThan(0);
    for (const e of [d3, stop, delta, end]) sse(e!);
    stream.end();
    await until(() => finals().some((f) => f.role === "assistant"), "assistant transcript");
    expect(tts.requests).toEqual(["The silver bar on the right is the neutral bus.", "The copper bar is ground."]);
    expect(finals().map((f) => [f.role, f.text])).toEqual([
      ["user", "Which bar is the neutral bus?"],
      ["assistant", "The silver bar on the right is the neutral bus. The copper bar is ground."],
    ]);
    expect(session.getDisclosure().ttsCharsSent).toBe(
      "The silver bar on the right is the neutral bus.".length + "The copper bar is ground.".length,
    );
  });

  it("barge-in aborts the in-flight request and keeps only the heard prefix", async () => {
    let call = 0;
    const streams = [controlledResponse(), controlledResponse()];
    const { fetch, requests } = fakeFetch((req) => {
      const s = streams[call++]!;
      req.signal?.addEventListener("abort", () => s.error(new DOMException("aborted", "AbortError")));
      return s.response;
    });
    const llm = new AnthropicVisionAdapter({ apiKey: "k", fetch });
    const { clock, adapter, driver, session, events, speak, finals } = rig(llm);
    await session.start();
    speak();
    await until(() => requests.length === 1, "LLM request");
    const first = streams[0]!;
    for (const e of anthropicEvents(["The silver bar on the right is the neutral bus. ", "And then"]).slice(0, 4)) {
      first.push(`data: ${JSON.stringify(e)}\n\n`);
    }
    await until(() => adapter.played.length > 0, "reply audio");
    const totalMs = adapter.playedMs(1);
    expect(totalMs).toBeCloseTo("The silver bar on the right is the neutral bus.".length * 60, 0);

    clock.advance(1000); // the user hears about 1 s, then talks over it
    speak();
    expect(requests[0]!.signal?.aborted).toBe(true);
    expect(adapter.flushes[0]).toEqual({ seq: 1, reason: "barge_in" });
    expect(events.some((e) => e.type === "playback.flush")).toBe(true);
    const interrupted = finals().find((f) => f.interrupted);
    expect(interrupted?.text).toBe("The silver bar on");
    const history = driver.getHistory();
    expect(history[1]).toEqual({ role: "assistant", text: "The silver bar on" });
    await until(() => requests.length === 2, "second request");
    const msgs = requests[1]!.body.messages as Array<{ role: string; content: Array<{ text?: string }> }>;
    expect(msgs[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "The silver bar on" }] });
    expect(msgs[2]!.content.at(-1)?.text).toBe("Wait, what about the copper one?");
  });

  it("runs device tools and feeds results back in a second round", async () => {
    const { fetch, requests } = fakeFetch((_req, i) =>
      i === 0
        ? sseResponse([
            { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "device__read_battery" } },
            { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "tool_use" } },
          ])
        : sseResponse(anthropicEvents(["Your battery is at 82 percent."])),
    );
    const { adapter, session, speak, finals } = rig(new AnthropicVisionAdapter({ apiKey: "k", fetch }), { tools: true, transcript: "Battery?" });
    await session.start();
    speak();
    await until(() => finals().some((f) => f.role === "assistant"), "answer");
    expect(adapter.toolCalls).toEqual([{ name: "read_battery", args: {} }]);
    expect((requests[0]!.body.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["device__read_battery"]);
    const second = requests[1]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(second[1]!.content[0]).toMatchObject({ type: "tool_use", id: "toolu_1", name: "device__read_battery" });
    expect(second[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1", is_error: false });
    expect(finals().at(-1)?.text).toBe("Your battery is at 82 percent.");
  });

  it("delivers text-only replies without TTS when audioOut is false", async () => {
    const { fetch } = fakeFetch(() => sseResponse(anthropicEvents(["Hello. ", "How can I help?"])));
    const { adapter, tts, session, speak, finals } = rig(new AnthropicVisionAdapter({ apiKey: "k", fetch }), { audioOut: false });
    await session.start();
    speak();
    await until(() => finals().some((f) => f.role === "assistant"), "answer");
    expect(tts.requests).toEqual([]);
    expect(adapter.played).toEqual([]);
    expect(finals().at(-1)?.text).toBe("Hello. How can I help?");
    expect(session.getDisclosure().ttsCharsSent).toBe(0);
  });
});

describe("ComposedTurnDriver × Google Gemini", () => {
  it("streams streamGenerateContent SSE and round-trips function calls", async () => {
    const { fetch, requests } = fakeFetch((_req, i) =>
      i === 0
        ? sseResponse([
            { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "device__read_battery", args: {} }, thoughtSignature: "sig" }] } }] },
            { candidates: [{ content: { parts: [] }, finishReason: "STOP" }] },
          ])
        : sseResponse([
            { candidates: [{ content: { parts: [{ text: "Battery is at " }] } }] },
            { candidates: [{ content: { parts: [{ text: "82 percent." }] }, finishReason: "STOP" }] },
          ]),
    );
    const llm = new GeminiVisionAdapter({ apiKey: "g-key", model: "gemini-test", fetch });
    const { clock, adapter, tts, session, speak, finals } = rig(llm, { tools: true });
    await session.start();
    adapter.emitFrame({ jpeg: jpeg(50), capturedAtMs: clock.now() + 200 });
    speak();
    await until(() => finals().some((f) => f.role === "assistant"), "answer");
    expect(requests[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse");
    expect(requests[0]!.headers["x-goog-api-key"]).toBe("g-key");
    const contents = requests[0]!.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[0]!.parts[0]).toMatchObject({ inlineData: { mimeType: "image/jpeg" } });
    const second = requests[1]!.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(second[1]).toEqual({ role: "model", parts: [{ functionCall: { name: "device__read_battery", args: {} }, thoughtSignature: "sig" }] });
    expect(second[2]).toEqual({ role: "user", parts: [{ functionResponse: { name: "device__read_battery", response: { result: { percent: 82 } } } }] });
    expect(tts.requests).toEqual(["Battery is at 82 percent."]);
  });
});

describe("ComposedTurnDriver × OpenAI-compatible (OpenRouter, Grok, OpenAI)", () => {
  it("streams chat completions with fragmented tool calls", async () => {
    const { fetch, requests } = fakeFetch((_req, i) =>
      i === 0
        ? sseResponse([
            { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "device__read_", arguments: "" } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "battery", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
            "[DONE]",
          ])
        : sseResponse([{ choices: [{ delta: { content: "It is 82 percent. " } }] }, { choices: [{ delta: { content: "Anything else?" }, finish_reason: "stop" }] }, "[DONE]"]),
    );
    const llm = new OpenAICompatibleVisionAdapter({ provider: "openrouter", apiKey: "or-key", model: "anthropic/claude-sonnet", fetch });
    const { clock, adapter, tts, session, speak, finals } = rig(llm, { tools: true });
    await session.start();
    adapter.emitFrame({ jpeg: jpeg(50), capturedAtMs: clock.now() + 200 });
    speak();
    await until(() => finals().some((f) => f.role === "assistant"), "answer");
    expect(requests[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(requests[0]!.headers.authorization).toBe("Bearer or-key");
    const messages = requests[0]!.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]!.role).toBe("system");
    expect((messages[1]!.content as Array<Record<string, unknown>>)[0]).toMatchObject({ type: "image_url" });
    const second = requests[1]!.body.messages as Array<Record<string, unknown>>;
    expect(second[2]).toMatchObject({ role: "assistant", tool_calls: [{ id: "call_9", function: { name: "device__read_battery", arguments: "{}" } }] });
    expect(second[3]).toMatchObject({ role: "tool", tool_call_id: "call_9" });
    expect(tts.requests).toEqual(["It is 82 percent.", "Anything else?"]);
  });

  it("knows the Grok and OpenAI presets", () => {
    expect(() => new OpenAICompatibleVisionAdapter({ provider: "xai" })).not.toThrow();
    expect(() => new OpenAICompatibleVisionAdapter({ provider: "unknown" })).toThrow();
    expect(new OpenAICompatibleVisionAdapter({ provider: "unknown", baseUrl: "https://llm.local/v1/", model: "m" }).model).toBe("m");
  });
});

describe("SseTurnEndpointAdapter", () => {
  it("speaks the neutral turn-stream format", async () => {
    const { fetch, requests } = fakeFetch(() =>
      sseResponse(
        [
          { type: "text", delta: "Hi there. " },
          { type: "done", stopReason: "end_turn" },
        ],
        { named: true },
      ),
    );
    const llm = new SseTurnEndpointAdapter({ url: "https://backend.example/v1/live-devices/turns/stream", model: "claude-sonnet-5-5", provider: "anthropic", fetch, getHeaders: () => ({ authorization: "Bearer short-lived" }) });
    const { session, speak, finals } = rig(llm);
    await session.start();
    speak();
    await until(() => finals().some((f) => f.role === "assistant"), "answer");
    expect(requests[0]!.headers.authorization).toBe("Bearer short-lived");
    expect(requests[0]!.body.model).toBe("claude-sonnet-5-5");
    expect(finals().at(-1)?.text).toBe("Hi there.");
  });
});

describe("ComposedTurnDriver STT edge cases", () => {
  it("keeps audio interrupted during transcription for the next utterance", async () => {
    const llm = new MockVisionLlmAdapter({ reply: "Sure." });
    const { session, speak, stt, driver, finals } = rig(llm);
    // Make the first transcription hang until aborted.
    let first = true;
    const original = stt.transcribe.bind(stt);
    stt.transcribe = async (req) => {
      if (first) {
        first = false;
        return new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      }
      return original(req);
    };
    await session.start();
    speak(400);
    speak(400);
    await until(() => finals().some((f) => f.role === "assistant"), "answer");
    // The second clip includes the first (two 400 ms bursts plus pre-roll and hangovers).
    expect(stt.clips[0]).toBeGreaterThan(2000);
    expect(driver.getHistory().filter((m) => m.role === "user")).toHaveLength(1);
  });
});
