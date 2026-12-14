import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToPcm16,
  ClauseChunker,
  encodeWav,
  EnergyVad,
  heardPrefix,
  parseSse,
  pcm16ToBytes,
  Resampler,
  resamplePcm16,
} from "../src/index.js";
import { silence, sseResponse, tone } from "./helpers.js";

describe("PCM helpers", () => {
  it("resamples 16 kHz ↔ 24 kHz with the right length", () => {
    const up = resamplePcm16(tone(1000), 16_000, 24_000);
    expect(Math.abs(up.length - 24_000)).toBeLessThanOrEqual(2);
    const down = resamplePcm16(up, 24_000, 16_000);
    expect(Math.abs(down.length - 16_000)).toBeLessThanOrEqual(2);
  });

  it("gives the same output streamed in chunks as in one shot", () => {
    const input = tone(200);
    const whole = resamplePcm16(input, 16_000, 24_000);
    const r = new Resampler(16_000, 24_000);
    const parts: number[] = [];
    for (let i = 0; i < input.length; i += 97) parts.push(...r.process(input.subarray(i, i + 97)));
    expect(parts.length).toBe(whole.length);
    expect(parts).toEqual(Array.from(whole));
  });

  it("round-trips base64 and PCM bytes", () => {
    const bytes = Uint8Array.from({ length: 257 }, (_, i) => (i * 37) & 0xff);
    for (let n = 0; n < 6; n++) {
      const slice = bytes.subarray(0, bytes.length - n);
      expect(bytesToBase64(slice)).toBe(Buffer.from(slice).toString("base64"));
      expect(Array.from(base64ToBytes(bytesToBase64(slice)))).toEqual(Array.from(slice));
    }
    const pcm = Int16Array.from([0, 1, -1, 32767, -32768]);
    expect(Array.from(bytesToPcm16(pcm16ToBytes(pcm)))).toEqual(Array.from(pcm));
  });

  it("writes a valid WAV header", () => {
    const wav = encodeWav(Int16Array.from([1, 2, 3]), 16_000);
    const v = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint32(40, true)).toBe(6);
  });
});

describe("EnergyVad", () => {
  it("reports speech within 50 ms of its onset and ends after the hangover", () => {
    const vad = new EnergyVad({ hangoverMs: 400 });
    expect(vad.process(silence(500))).toEqual([]);
    const events = [];
    for (let i = 0; i < 10; i++) events.push(...vad.process(tone(10)));
    const started = events.find((e) => e.type === "speech_started");
    expect(started).toBeDefined();
    expect(started!.atMs - 500).toBeLessThan(50);
    const ended = vad.process(silence(600)).find((e) => e.type === "speech_ended");
    expect(ended).toBeDefined();
    expect(ended!.atMs - 600).toBeGreaterThanOrEqual(400);
  });

  it("ignores a single loud click", () => {
    const vad = new EnergyVad();
    vad.process(silence(200));
    expect(vad.process(Int16Array.from({ length: 160 }, () => 20000))).toEqual([]);
    expect(vad.process(silence(100))).toEqual([]);
  });
});

describe("ClauseChunker", () => {
  it("emits the first sentence as soon as it ends", () => {
    const c = new ClauseChunker();
    expect(c.push("The silver bar")).toEqual([]);
    expect(c.push(" on the right. The")).toEqual(["The silver bar on the right."]);
    expect(c.push(" copper one")).toEqual([]);
    expect(c.flush()).toEqual(["The copper one"]);
  });

  it("splits long clauses at commas, then hard at ~80 chars", () => {
    const c = new ClauseChunker();
    expect(c.push("When you look at the panel closely, you will see")).toEqual(["When you look at the panel closely,"]);
    const long = "word ".repeat(30);
    const out = c.push(long);
    expect(out.length).toBeGreaterThan(0);
    for (const clause of out) expect(clause.length).toBeLessThanOrEqual(80);
  });

  it("does not split decimals", () => {
    const c = new ClauseChunker();
    expect(c.push("It is 3.5 volts")).toEqual([]);
  });

  it("cuts heard prefixes at word boundaries", () => {
    expect(heardPrefix("one two three four", 500, 1000)).toBe("one two");
    expect(heardPrefix("one two", 0, 1000)).toBe("");
    expect(heardPrefix("one two", 1000, 1000)).toBe("one two");
  });
});

describe("parseSse", () => {
  it("parses named and unnamed events split across chunks", async () => {
    const events = [];
    for await (const e of parseSse(sseResponse([{ type: "text", delta: "hi" }, "[DONE]"], { named: true }))) events.push(e);
    expect(events).toEqual([{ event: "text", data: '{"type":"text","delta":"hi"}' }, { data: "[DONE]" }]);
  });
});
