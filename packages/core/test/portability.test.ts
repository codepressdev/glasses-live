import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComposedTurnDriver,
  LiveDeviceSession,
  ManualClock,
  MemoryDeviceAdapter,
  MockSttAdapter,
  MockTtsAdapter,
  MockVisionLlmAdapter,
  type Logger,
  type LogMeta,
} from "../src/index.js";
import { jpeg, silence, tone, until } from "./helpers.js";

const root = fileURLToPath(new URL("../../", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const portable = [...sources(join(root, "core/src")), ...sources(join(root, "protocol/src"))];

describe("portable bundle (React Native / browser safe)", () => {
  it("covers both packages", () => {
    expect(portable.length).toBeGreaterThan(20);
  });

  for (const file of portable) {
    const name = relative(root, file);
    it(`${name} imports only relative modules or @glasses-live/protocol`, () => {
      const code = readFileSync(file, "utf8");
      const specifiers = [...code.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);
      for (const s of specifiers) expect(s.startsWith(".") || s === "@glasses-live/protocol", `${name} imports ${s}`).toBe(true);
      expect(code).not.toMatch(/\brequire\s*\(/);
      expect(code).not.toMatch(/\bprocess\.|\bBuffer\b|__dirname|node:/);
      expect(code).not.toMatch(/\b(localStorage|indexedDB|writeFile|createWriteStream|caches\.)\b/);
      expect(code).not.toMatch(/console\.(log|info|warn|error|debug)/);
    });
  }
});

describe("zero payload logging", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs metadata only and never touches the console during a full turn", async () => {
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const lines: Array<{ event: string; meta?: LogMeta }> = [];
    const record = (event: string, meta?: LogMeta) => lines.push(meta ? { event, meta } : { event });
    const logger: Logger = { debug: record, info: record, warn: record, error: record };
    const secretQuestion = "What is the code on this secret badge?";
    const secretAnswer = "The badge code reads seven seven three.";
    const clock = new ManualClock();
    const adapter = new MemoryDeviceAdapter({
      kind: "glasses",
      capabilities: { sensorIn: true, deviceTools: [{ name: "read_badge", description: "Read" }] },
      toolHandlers: { read_badge: () => ({ code: "773" }) },
    });
    const driver = new ComposedTurnDriver({
      stt: new MockSttAdapter({ transcripts: [secretQuestion] }),
      llm: new MockVisionLlmAdapter({
        reply: (_req, round) =>
          round === 0 ? { toolCalls: [{ id: "c1", name: "device__read_badge", arguments: { zoom: "max" } }] } : secretAnswer,
      }),
      tts: new MockTtsAdapter(),
    });
    const session = new LiveDeviceSession({ adapter, driver, clock, logger });
    const transcripts: string[] = [];
    session.onEvent((e) => e.type === "transcript" && e.final && transcripts.push(e.text));
    await session.start();
    adapter.emitSensor({ key: "gps", capturedAtMs: clock.now(), data: { lat: 51.5, lon: -0.12 } });
    adapter.emitFrame({ jpeg: jpeg(500, 42), capturedAtMs: clock.now() });
    for (let t = 0; t < 600; t += 20) {
      adapter.emitAudio(tone(20));
      clock.advance(20);
    }
    for (let t = 0; t < 800; t += 20) {
      adapter.emitAudio(silence(20));
      clock.advance(20);
    }
    await until(() => transcripts.length === 2, "turn");
    await session.stop();

    expect(transcripts).toEqual([secretQuestion, secretAnswer]);
    expect(lines.length).toBeGreaterThan(0);
    const dump = JSON.stringify(lines);
    for (const needle of ["secret", "badge code", "773", "51.5", "zoom", "/9j", "base64"]) expect(dump).not.toContain(needle);
    for (const line of lines) {
      for (const v of Object.values(line.meta ?? {})) {
        if (typeof v === "string") expect(v.length).toBeLessThanOrEqual(64);
      }
    }
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
    expect(session.getDisclosure()).toMatchObject({
      framesSent: 1,
      imageBytesSent: 500,
      sensorUpdatesSent: 1,
      ttsCharsSent: secretAnswer.length,
    });
  });
});
