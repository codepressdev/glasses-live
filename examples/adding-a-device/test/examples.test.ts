import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createBridgeServer, type BridgeServer } from "@glasses-live/bridge";
import {
  ComposedTurnDriver,
  LiveDeviceSession,
  MockSttAdapter,
  MockTtsAdapter,
  MockVisionLlmAdapter,
  type HostMessage,
} from "@glasses-live/core";
import { ExamplePinAdapter, type PinSdk } from "../src/minimal-adapter.js";
import { runExampleDevice } from "../src/protocol-device.js";

class FakePinSdk implements PinSdk {
  mic: ((pcm: Int16Array, sampleRate: number) => void) | null = null;
  battery: ((percent: number) => void) | null = null;
  playedSamples = 0;
  stops = 0;
  connected = false;
  async connect() {
    this.connected = true;
  }
  async disconnect() {
    this.connected = false;
  }
  startMic(onPcm: (pcm: Int16Array, sampleRate: number) => void) {
    this.mic = onPcm;
  }
  stopMic() {
    this.mic = null;
  }
  play(pcm: Int16Array) {
    this.playedSamples += pcm.length;
  }
  stopPlayback() {
    this.stops++;
  }
  async readBatteryPercent() {
    return 64;
  }
  onBatteryChange(listener: (percent: number) => void) {
    this.battery = listener;
    return () => {
      this.battery = null;
    };
  }
  onLinkLost() {
    return () => {};
  }
}

const tone = (ms: number, rate: number) =>
  Int16Array.from({ length: (ms * rate) / 1000 }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / rate)));
const until = async (pred: () => boolean, label: string, ms = 5000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("docs/adding-a-device.md: minimal LiveDeviceAdapter", () => {
  it("runs a composed turn with sensors, a device tool and reply audio, and captures nothing before start", async () => {
    const sdk = new FakePinSdk();
    const llm = new MockVisionLlmAdapter({
      reply: (req, round) => {
        if (round === 0) return { toolCalls: [{ id: "c1", name: "device__read_battery", arguments: {} }] };
        const sensors = req.messages.some((m) => m.role === "user" && m.parts.some((p) => p.type === "text" && p.text.includes('"percent":64')));
        return `Battery is at 64 percent.${sensors ? " Sensors received." : ""}`;
      },
    });
    const driver = new ComposedTurnDriver({ stt: new MockSttAdapter({ transcripts: ["How is my battery?"] }), llm, tts: new MockTtsAdapter() });
    const adapter = new ExamplePinAdapter(sdk);
    const session = new LiveDeviceSession({ adapter, driver });
    const events: HostMessage[] = [];
    session.onEvent((e) => events.push(e));

    await session.connect();
    expect(sdk.connected).toBe(true);
    expect(sdk.mic).toBeNull(); // nothing captured before an explicit start
    await session.start();
    expect(sdk.mic).not.toBeNull();

    sdk.battery!(64);
    const rate = 48_000; // device-native rate; the session resamples to 16 kHz
    sdk.mic!(new Int16Array((rate * 300) / 1000), rate);
    for (let i = 0; i < 30; i++) sdk.mic!(tone(20, rate), rate);
    sdk.mic!(new Int16Array((rate * 900) / 1000), rate);

    await until(() => events.some((e) => e.type === "transcript" && e.role === "assistant" && e.final), "assistant reply");
    const reply = events.find((e) => e.type === "transcript" && e.role === "assistant" && e.final);
    expect(reply).toMatchObject({ text: "Battery is at 64 percent. Sensors received." });
    expect(llm.requests[0]!.tools?.map((t) => t.name)).toContain("device__read_battery");
    await until(() => sdk.playedSamples > 0, "reply audio");

    await session.stop();
    expect(sdk.mic).toBeNull();
    expect(sdk.battery).toBeNull();
    await session.dispose();
    expect(sdk.connected).toBe(false);
  });
});

let bridge: BridgeServer | null = null;
afterEach(async () => {
  await bridge?.close();
  bridge = null;
});

describe("docs/adding-a-device.md: protocol-v1 WebSocket device", () => {
  it("gets a spoken reply from `glasses-live-bridge --mock`", async () => {
    const token = "example-token-0123456789abcdef";
    bridge = createBridgeServer({ token, mock: true, logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const { port } = await bridge.listen(0, "127.0.0.1");
    const lines: string[] = [];
    const result = await runExampleDevice({ url: `ws://127.0.0.1:${port}/v1/session`, token, log: (l) => lines.push(l) });
    expect(result).toMatchObject({ provider: "mock", lane: "composed", userText: "Mock transcript 1." });
    expect(result.assistantText).toContain("I have no camera view.");
    expect(result.assistantText).toContain("sensor readings");
    expect(result.speakerBytes).toBeGreaterThan(0);
    expect(lines.some((l) => l.startsWith("← state stopped"))).toBe(true);
  });

  it("reports a wrong token as HTTP 401", async () => {
    bridge = createBridgeServer({ token: "example-token-0123456789abcdef", mock: true, logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const { port } = await bridge.listen(0, "127.0.0.1");
    await expect(runExampleDevice({ url: `ws://127.0.0.1:${port}/v1/session`, token: "wrong-token-0123456789", log: () => {} })).rejects.toThrow(
      "HTTP 401",
    );
  });
});

describe("docs/device-checklist.md", () => {
  it("has at most 12 rows, each typed Simulated or Hardware", () => {
    const doc = readFileSync(new URL("../../../docs/device-checklist.md", import.meta.url), "utf8");
    const rows = doc.split("\n").filter((line) => /^\| \d+ \|/.test(line));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(12);
    for (const row of rows) expect(row.split("|")[2]!.trim()).toMatch(/^(Simulated|Hardware)$/);
    expect(rows.some((r) => r.includes("| Simulated |"))).toBe(true);
    expect(rows.some((r) => r.includes("| Hardware |"))).toBe(true);
  });
});
