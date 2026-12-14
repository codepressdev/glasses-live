import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Prefix of the JPEG comment (COM) segment that carries a fixture's label. */
export const JPEG_LABEL_PREFIX = "glasses-live-replay label=";

export interface SceneFixture {
  id: string;
  label: string;
  jpeg: Uint8Array;
  width: number;
  height: number;
}

export interface UtteranceFixture {
  id: string;
  /** What the utterance "says" (mock STT returns this; live runs synthesise it). */
  text: string;
  f0Hz: number;
  durationMs: number;
  /** PCM16 mono at 16 kHz. */
  pcm: Int16Array;
}

export interface Fixtures {
  dir: string;
  scenes: Map<string, SceneFixture>;
  utterances: Map<string, UtteranceFixture>;
}

interface Manifest {
  version: number;
  scenes: Array<{ id: string; file: string; label: string; width: number; height: number }>;
  utterances: Array<{ id: string; file: string; text: string; f0Hz: number; durationMs: number }>;
}

/** `fixtures/` next to `src/` or `dist/`. */
export const DEFAULT_FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

let cached: Fixtures | null = null;

/** Read the fixtures into memory. Nothing is ever written back. */
export function loadFixtures(dir = DEFAULT_FIXTURES_DIR): Fixtures {
  if (cached && cached.dir === dir) return cached;
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  const scenes = new Map<string, SceneFixture>();
  for (const s of manifest.scenes) {
    scenes.set(s.id, { id: s.id, label: s.label, width: s.width, height: s.height, jpeg: new Uint8Array(readFileSync(join(dir, s.file))) });
  }
  const utterances = new Map<string, UtteranceFixture>();
  for (const u of manifest.utterances) {
    const wav = parseWav(new Uint8Array(readFileSync(join(dir, u.file))));
    if (wav.sampleRate !== 16_000) throw new Error(`${u.file}: expected 16 kHz, got ${wav.sampleRate}`);
    utterances.set(u.id, { id: u.id, text: u.text, f0Hz: u.f0Hz, durationMs: u.durationMs, pcm: wav.pcm });
  }
  cached = { dir, scenes, utterances };
  return cached;
}

/** Minimal RIFF/WAVE reader for mono PCM16. */
export function parseWav(bytes: Uint8Array): { sampleRate: number; pcm: Int16Array } {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = v.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (v.getUint16(body, true) !== 1) throw new Error("WAV is not PCM");
      channels = v.getUint16(body + 2, true);
      sampleRate = v.getUint32(body + 4, true);
      bits = v.getUint16(body + 14, true);
    } else if (id === "data") {
      if (channels !== 1 || bits !== 16) throw new Error("WAV must be mono PCM16");
      const pcm = new Int16Array(size / 2);
      for (let i = 0; i < pcm.length; i++) pcm[i] = v.getInt16(body + i * 2, true);
      return { sampleRate, pcm };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}

/** The label a fixture frame carries in its JPEG comment segment, if any. */
export function jpegLabel(jpeg: Uint8Array): string | null {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let o = 2;
  while (o + 4 <= jpeg.length && jpeg[o] === 0xff) {
    const marker = jpeg[o + 1] ?? 0;
    if (marker === 0xda || marker === 0xd9) break;
    const len = ((jpeg[o + 2] ?? 0) << 8) | (jpeg[o + 3] ?? 0);
    if (marker === 0xfe) {
      const text = new TextDecoder().decode(jpeg.subarray(o + 4, o + 2 + len));
      if (text.startsWith(JPEG_LABEL_PREFIX)) return text.slice(JPEG_LABEL_PREFIX.length);
    }
    o += 2 + len;
  }
  return null;
}

/** Power of one frequency in a PCM clip (Goertzel). */
export function tonePower(pcm: Int16Array, sampleRate: number, freq: number): number {
  const k = (2 * Math.PI * freq) / sampleRate;
  const coeff = 2 * Math.cos(k);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < pcm.length; i++) {
    const s0 = (pcm[i] ?? 0) / 32768 + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

/**
 * Which fixture utterance a clip contains: the one whose fundamental carries
 * the most energy. Returns null for silence. This is how mock STT and the
 * mock Realtime server "understand" speech that really travelled through
 * the pipeline (resampling, VAD pre-roll, barge-in carry-over and all).
 */
export function identifyUtterance(pcm: Int16Array, sampleRate: number, fixtures: Fixtures = loadFixtures()): UtteranceFixture | null {
  let best: UtteranceFixture | null = null;
  let bestPower = 0;
  for (const u of fixtures.utterances.values()) {
    const p = tonePower(pcm, sampleRate, u.f0Hz);
    if (p > bestPower) {
      bestPower = p;
      best = u;
    }
  }
  // Normalise by clip length so silence and noise do not match.
  return best && bestPower / Math.max(1, pcm.length) > 1e-4 ? best : null;
}
