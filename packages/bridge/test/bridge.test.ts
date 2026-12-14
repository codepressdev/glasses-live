import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  decodeBinary,
  encodeMicAudio,
  encodeVideoFrame,
  pcm16ToBytes,
  type BridgeRemoteDeviceAdapter,
  type LiveDeviceSession,
} from "@glasses-live/core";
import { checkBearer, tokensEqual } from "../src/auth.js";
import { envTemplate, parseArgs } from "../src/cli.js";
import { createJsonLogger } from "../src/log.js";
import { applyLane, configuredProviders, createDriver, resolveProvider } from "../src/providers.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";

const TOKEN = "test-token-0123456789abcdef";

function tone(ms: number, amp = 8000): Int16Array {
  const n = (ms * 16_000) / 1000;
  return Int16Array.from({ length: n }, (_, i) => Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / 16_000)));
}

let bridge: BridgeServer | null = null;
afterEach(async () => {
  await bridge?.close();
  bridge = null;
});

async function start(opts: Partial<Parameters<typeof createBridgeServer>[0]> = {}) {
  const logs: string[] = [];
  let observed: { session: LiveDeviceSession; adapter: BridgeRemoteDeviceAdapter } | null = null;
  bridge = createBridgeServer({
    token: TOKEN,
    mock: true,
    logger: createJsonLogger({ level: "debug", write: (l) => logs.push(l) }),
    onSession: (session, adapter) => (observed = { session, adapter }),
    ...opts,
  });
  const addr = await bridge.listen(0);
  const base = `127.0.0.1:${addr.port}`;
  return { base, logs, observed: () => observed };
}

function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => {
      resolve(101);
      ws.close();
    });
    ws.on("error", () => {});
  });
}

class Device {
  readonly messages: Array<Record<string, any>> = [];
  readonly audio: Array<{ seq: number; bytes: number }> = [];
  constructor(readonly ws: WebSocket) {
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const p = decodeBinary(new Uint8Array(data as Buffer));
        if (p.ok && p.message.kind === "speaker") this.audio.push({ seq: p.message.seq, bytes: p.message.pcm.length });
      } else this.messages.push(JSON.parse(String(data)));
    });
  }
  static async open(base: string): Promise<Device> {
    const ws = new WebSocket(`ws://${base}/v1/session`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const d = new Device(ws);
    await new Promise((res, rej) => {
      ws.once("open", res);
      ws.once("error", rej);
    });
    return d;
  }
  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }
  mic(pcm: Int16Array) {
    this.ws.send(encodeMicAudio(pcm16ToBytes(pcm)));
  }
  async waitFor(pred: (m: Record<string, any>) => boolean, label: string, ms = 3000) {
    const startAt = Date.now();
    for (;;) {
      const hit = this.messages.find(pred);
      if (hit) return hit;
      if (Date.now() - startAt > ms) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}

describe("bridge auth", () => {
  it("serves /healthz without auth", async () => {
    const { base } = await start();
    const res = await fetch(`http://${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, protocol: 1 });
  });

  it("returns 401 for a missing, wrong or query-string bearer token", async () => {
    const { base, logs } = await start();
    const url = `ws://${base}/v1/session`;
    expect(await upgradeStatus(url)).toBe(401);
    expect(await upgradeStatus(url, { Authorization: "Bearer wrong-token-0123456789" })).toBe(401);
    expect(await upgradeStatus(url, { Authorization: `Basic ${TOKEN}` })).toBe(401);
    expect(await upgradeStatus(`${url}?token=${TOKEN}`)).toBe(401);
    expect(await upgradeStatus(`${url}?access_token=${TOKEN}`, { Authorization: `Bearer ${TOKEN}` })).toBe(401);
    expect((await fetch(`http://${base}/v1/session`)).status).toBe(401);
    expect((await fetch(`http://${base}/v1/session?token=${TOKEN}`)).status).toBe(401);
    expect((await fetch(`http://${base}/v1/session`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(426);
    expect(await upgradeStatus(url, { Authorization: `Bearer ${TOKEN}` })).toBe(101);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("compares tokens in constant time regardless of length", () => {
    expect(tokensEqual("abc", "abc")).toBe(true);
    expect(tokensEqual("abc", "abcd")).toBe(false);
    expect(checkBearer({ headers: { authorization: `Bearer ${TOKEN}` }, url: "/v1/session" }, TOKEN)).toEqual({ ok: true });
    expect(checkBearer({ headers: {}, url: "/v1/session?key=x" }, TOKEN)).toEqual({ ok: false, reason: "query_token" });
  });

  it("refuses short tokens", () => {
    expect(() => createBridgeServer({ token: "short" })).toThrow();
  });
});

describe("bridge --mock session", () => {
  it("runs a full turn: explicit start, frames, sensors, transcripts, audio and disclosure", async () => {
    const { base, logs, observed } = await start();
    const device = await Device.open(base);
    device.send({
      type: "hello",
      protocol: 1,
      device: { id: "g1", kind: "glasses", name: "Test glasses", capabilities: { audioIn: true, audioOut: true, videoIn: true, sensorIn: true } },
    });
    const ready = await device.waitFor((m) => m.type === "state" && m.state === "ready", "ready");
    expect(ready).toMatchObject({ lane: "composed", provider: "mock" });

    // Before session.start everything is dropped.
    device.mic(tone(500));
    device.ws.send(encodeVideoFrame(Date.now(), new Uint8Array([0xff, 0xd8, 1])));
    device.send({ type: "sensor.update", key: "battery", capturedAtMs: Date.now(), data: { percent: 70 } });
    await new Promise((r) => setTimeout(r, 50));
    expect(observed()!.adapter.dropped).toEqual({ audio: 1, frames: 1, sensors: 1 });

    device.send({ type: "session.start" });
    await device.waitFor((m) => m.type === "state" && m.state === "listening", "listening");
    device.send({ type: "sensor.update", key: "battery", capturedAtMs: Date.now(), data: { percent: 69 } });
    device.mic(new Int16Array(16_000 * 0.3));
    device.ws.send(encodeVideoFrame(Date.now(), new Uint8Array(2048).fill(7)));
    for (let i = 0; i < 30; i++) device.mic(tone(20));
    device.mic(new Int16Array(16_000 * 0.9));

    const user = await device.waitFor((m) => m.type === "transcript" && m.role === "user" && m.final, "user transcript");
    expect(user.text).toBe("Mock transcript 1.");
    const reply = await device.waitFor((m) => m.type === "transcript" && m.role === "assistant" && m.final, "assistant transcript");
    expect(reply.text).toContain("I can see 1 fresh frame");
    expect(reply.text).toContain("sensor readings");
    expect(device.audio.length).toBeGreaterThan(0);
    expect(device.audio.every((a) => a.seq === 1)).toBe(true);
    expect(device.messages.some((m) => m.type === "pipeline.stage" && m.stage === "tts")).toBe(true);

    await new Promise((r) => setTimeout(r, 300));
    const disclosure = device.messages.findLast((m) => m.type === "disclosure");
    expect(disclosure).toMatchObject({ provider: "mock", lane: "composed", deviceKind: "glasses", framesSent: 1, imageBytesSent: 2048, sensorUpdatesSent: 1 });
    // Clauses are sent to TTS without the spaces between them.
    expect(disclosure!.ttsCharsSent).toBeLessThanOrEqual(reply.text.length);
    expect(disclosure!.ttsCharsSent).toBeGreaterThanOrEqual(reply.text.replace(/ /g, "").length);
    expect(disclosure!.audioSecondsSent).toBeGreaterThan(0.6);

    device.send({ type: "session.stop" });
    await device.waitFor((m) => m.type === "state" && m.state === "stopped", "stopped");
    device.mic(tone(200));
    await new Promise((r) => setTimeout(r, 50));
    expect(observed()!.adapter.dropped.audio).toBe(2);

    // Logs carry metadata only.
    const all = logs.join("\n");
    expect(all).not.toContain("Mock transcript");
    expect(all).not.toContain("percent");
    for (const line of logs) expect(Object.keys(JSON.parse(line))).toContain("event");
    device.ws.close();
  });

  it("audio-only devices get text and audio without camera notes", async () => {
    const { base } = await start();
    const device = await Device.open(base);
    device.send({ type: "hello", protocol: 1, device: { id: "pin", kind: "audio", name: "Pin", capabilities: { videoIn: false } } });
    await device.waitFor((m) => m.type === "state" && m.state === "ready", "ready");
    device.send({ type: "session.start" });
    await device.waitFor((m) => m.type === "state" && m.state === "listening", "listening");
    device.mic(new Int16Array(16_000 * 0.3));
    for (let i = 0; i < 30; i++) device.mic(tone(20));
    device.mic(new Int16Array(16_000 * 0.9));
    const reply = await device.waitFor((m) => m.type === "transcript" && m.role === "assistant" && m.final, "reply");
    expect(reply.text).toContain("I have no camera view");
    expect(reply.text).not.toContain("paused");
    device.ws.close();
  });

  it("closes with a clear error when hello never arrives or no provider is configured", async () => {
    const { base } = await start({ helloTimeoutMs: 100 });
    const silent = await Device.open(base);
    const err = await silent.waitFor((m) => m.type === "error", "no_hello error");
    expect(err.code).toBe("no_hello");
    await bridge!.close();

    const second = await start({ mock: false, env: {} });
    const device = await Device.open(second.base);
    device.send({ type: "hello", protocol: 1 });
    const err2 = await device.waitFor((m) => m.type === "error", "provider error");
    expect(err2).toMatchObject({ code: "provider_unavailable", fatal: true });
  });
});

describe("provider routing", () => {
  const env = { OPENAI_API_KEY: "sk", ANTHROPIC_API_KEY: "ak", GEMINI_API_KEY: "gk" };

  it("lists configured providers", () => {
    expect(configuredProviders(env)).toEqual(["openai-realtime", "gemini-live", "anthropic", "gemini", "openai"]);
    expect(configuredProviders({ ANTHROPIC_API_KEY: "ak" })).toEqual([]); // composed needs STT
    expect(configuredProviders({ ANTHROPIC_API_KEY: "ak", GLASSES_LIVE_STT: "http", GLASSES_LIVE_STT_URL: "https://stt.local" })).toEqual(["anthropic"]);
    expect(configuredProviders({}, true)).toEqual(["mock"]);
  });

  it("honours device preferences and lanes, never unknown keys", () => {
    expect(resolveProvider(env, { provider: "anthropic", model: "claude-opus-5-5" })).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(resolveProvider(env, { provider: "gemini", lane: "realtime" }).provider).toBe("gemini-live");
    expect(resolveProvider(env, { provider: "openai-realtime", lane: "composed" }).provider).toBe("openai");
    expect(resolveProvider({ ...env, GLASSES_LIVE_PROVIDER: "anthropic" }, undefined).provider).toBe("anthropic");
    expect(() => resolveProvider(env, { provider: "xai" })).toThrow(/not configured/);
    expect(applyLane("anthropic", "realtime")).toBe("anthropic");
  });

  it("builds the right driver for each lane", () => {
    const caps = { audioIn: true, audioOut: true, videoIn: true, sensorIn: false };
    expect(createDriver(env, { provider: "openai-realtime" }, caps).lane).toBe("realtime");
    expect(createDriver(env, { provider: "gemini-live" }, caps).provider).toBe("gemini-live");
    const claude = createDriver(env, { provider: "anthropic" }, caps);
    expect([claude.lane, claude.provider, claude.model]).toEqual(["composed", "anthropic", "claude-sonnet-5-5"]);
    expect(createDriver({ XAI_API_KEY: "x", OPENAI_API_KEY: "s" }, { provider: "xai" }, caps).provider).toBe("xai");
    expect(() => createDriver({ ANTHROPIC_API_KEY: "a", GLASSES_LIVE_STT: "mock" }, { provider: "anthropic" }, caps)).toThrow(/TTS/);
    expect(createDriver({ ANTHROPIC_API_KEY: "a", GLASSES_LIVE_STT: "mock" }, { provider: "anthropic" }, { ...caps, audioOut: false }).lane).toBe("composed");
  });
});

describe("cli", () => {
  it("parses commands and flags", () => {
    expect(parseArgs(["--mock", "--port", "9000", "--host", "0.0.0.0"])).toMatchObject({ command: "serve", mock: true, port: 9000, host: "0.0.0.0" });
    expect(parseArgs(["init", "--force"])).toMatchObject({ command: "init", force: true });
    expect(() => parseArgs(["--bogus"])).toThrow();
  });

  it("writes a template that holds only the token", () => {
    const t = envTemplate("abc");
    expect(t).toContain("GLASSES_LIVE_TOKEN=abc");
    expect(t).not.toMatch(/API_KEY=\S/);
  });

  it("caps long log strings", () => {
    const lines: string[] = [];
    createJsonLogger({ write: (l) => lines.push(l) }).info("x", { s: "y".repeat(500), n: 3 });
    const rec = JSON.parse(lines[0]!);
    expect(rec.s.length).toBeLessThanOrEqual(81);
    expect(rec.n).toBe(3);
  });
});
