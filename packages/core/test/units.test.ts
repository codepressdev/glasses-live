import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToPcm16,
  ClauseChunker,
  DEFAULT_VAD_OPTIONS,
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

/** A 300 Hz sine whose RMS level is `dbfs`. */
const level = (ms: number, dbfs: number) => tone(ms, Math.round(32768 * Math.SQRT2 * 10 ** (dbfs / 20)));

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

  it("uses HFP-friendly defaults", () => {
    expect(DEFAULT_VAD_OPTIONS).toMatchObject({ hangoverMs: 450, minSpeechDbfs: -38, startFrames: 3, maxUtteranceMs: 15_000, noiseFloorMinDbfs: -65, noiseFloorMaxDbfs: -20 });
  });

  it("survives all-zero HFP startup frames, ignores -42 dBFS room noise and still hears -22 dBFS speech", () => {
    const vad = new EnergyVad();
    expect(vad.process(silence(500))).toEqual([]);
    expect(vad.noiseFloorDbfs).toBeGreaterThanOrEqual(-65);
    expect(vad.process(level(1000, -42))).toEqual([]);
    expect(vad.noiseFloorDbfs).toBeGreaterThanOrEqual(-65);
    expect(vad.noiseFloorDbfs).toBeLessThanOrEqual(-20);
    const started = vad.process(level(300, -22));
    expect(started).toEqual([{ type: "speech_started", atMs: 1530 }]);
    const ended = vad.process(level(1000, -42));
    expect(ended).toHaveLength(1);
    expect(ended[0]!.type).toBe("speech_ended");
    expect(ended[0]!.atMs - 1800).toBeGreaterThanOrEqual(450);
    expect(ended[0]!.atMs - 1800).toBeLessThan(550);
    expect(vad.isSpeaking).toBe(false);
  });

  it("does not trigger on two-frame clicks", () => {
    const vad = new EnergyVad();
    vad.process(silence(200));
    expect(vad.process(level(20, -10))).toEqual([]);
    expect(vad.process(silence(200))).toEqual([]);
  });

  it("caps an utterance at maxUtteranceMs in continuous noise and then recovers", () => {
    const vad = new EnergyVad();
    vad.process(silence(200));
    const events = [];
    for (let i = 0; i < 60; i++) events.push(...vad.process(level(1000, -25)));
    const first = events.findIndex((e) => e.type === "speech_ended");
    expect(events[0]?.type).toBe("speech_started");
    expect(first).toBe(1);
    expect(events[1]!.atMs - events[0]!.atMs).toBeCloseTo(15_000, -1);
    // The floor rises toward the steady noise so it stops counting as speech.
    expect(events.filter((e) => e.type === "speech_started").length).toBeLessThanOrEqual(3);
    expect(events.at(-1)?.type).toBe("speech_ended");
    expect(vad.isSpeaking).toBe(false);
    // Louder speech over the noise is still heard.
    expect(vad.process(level(200, -8)).map((e) => e.type)).toEqual(["speech_started"]);
  });

  it("forceEnd() ends an utterance in progress", () => {
    const vad = new EnergyVad();
    expect(vad.forceEnd()).toBeNull();
    vad.process(silence(100));
    vad.process(tone(200));
    expect(vad.isSpeaking).toBe(true);
    expect(vad.forceEnd()).toEqual({ type: "speech_ended", atMs: 300 });
    expect(vad.isSpeaking).toBe(false);
    expect(vad.forceEnd()).toBeNull();
  });

  it("still accepts explicit legacy options", () => {
    const vad = new EnergyVad({ minSpeechDbfs: -45, startFrames: 2, maxUtteranceMs: 0 });
    vad.process(silence(200));
    expect(vad.process(level(20, -30)).map((e) => e.type)).toEqual(["speech_started"]);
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

  it("splits a long first clause at a comma, then hard at ~90 chars", () => {
    const c = new ClauseChunker();
    expect(c.push("When you look at the panel closely, you will see")).toEqual(["When you look at the panel closely,"]);
    const d = new ClauseChunker();
    const out = d.push("word ".repeat(30));
    expect(out.length).toBeGreaterThan(0);
    expect(out[0]!.length).toBeLessThanOrEqual(90);
  });

  it("keeps the first clause short, then coalesces later sentences into fuller clauses", () => {
    const reply =
      "Yes, that's the neutral bus. The copper bar below it is the ground bar. " +
      "Both bond together in the main panel. Never work on it while the main breaker is on. " +
      "If you are unsure, call a licensed electrician.";
    const c = new ClauseChunker();
    const out: string[] = [];
    for (const word of reply.split(/(?<= )/)) out.push(...c.push(word));
    out.push(...c.flush());
    // The first clause is out as soon as its sentence ends.
    expect(out[0]).toBe("Yes, that's the neutral bus.");
    // Later clauses join short sentences: at least 60 characters (bar the final flush), at most 200.
    for (const clause of out.slice(1, -1)) {
      expect(clause.length).toBeGreaterThanOrEqual(60);
      expect(clause.length).toBeLessThanOrEqual(200);
    }
    expect(out.join(" ")).toBe(reply);
    // Five sentences make three TTS requests instead of five.
    expect(out).toHaveLength(3);

    const legacy = new ClauseChunker({ minClauseChars: 24, maxClauseChars: 80 });
    const legacyOut: string[] = [];
    for (const word of reply.split(/(?<= )/)) legacyOut.push(...legacy.push(word));
    legacyOut.push(...legacy.flush());
    expect(legacyOut.length).toBeGreaterThan(out.length);
  });

  it("splits a long later clause at a sentence end or comma within maxClauseChars", () => {
    const c = new ClauseChunker();
    expect(c.push("Sure. ")).toEqual(["Sure."]);
    const long =
      "The main breaker sits at the top of the panel and controls every circuit in the house, " +
      "so switch it off before you remove the dead front cover and keep one hand in your pocket while you work near the live bus bars at the top ";
    const out = c.push(long);
    expect(out).toEqual(["The main breaker sits at the top of the panel and controls every circuit in the house,"]);
    expect(c.flush()[0]).toMatch(/^so switch it off/);
    const words = new ClauseChunker();
    words.push("Okay. ");
    for (const clause of words.push("word ".repeat(80))) expect(clause.length).toBeLessThanOrEqual(200);
  });

  it("respects explicit minClauseChars/maxClauseChars as single thresholds for every clause", () => {
    const c = new ClauseChunker({ minClauseChars: 24, maxClauseChars: 80 });
    expect(c.push("Yes. That is it. ")).toEqual(["Yes.", "That is it."]);
    expect(c.push("When you look at the panel closely, you will see")).toEqual(["When you look at the panel closely,"]);
    for (const clause of c.push("word ".repeat(30))) expect(clause.length).toBeLessThanOrEqual(80);

    const custom = new ClauseChunker({ firstMinClauseChars: 10, firstMaxClauseChars: 40, minClauseChars: 30, maxClauseChars: 100 });
    expect(custom.push("Okay, here it goes. Short one. ")).toEqual(["Okay, here it goes."]);
    expect(custom.push("Another short one. ")).toEqual(["Short one. Another short one."]);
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
