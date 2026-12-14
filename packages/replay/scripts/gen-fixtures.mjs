#!/usr/bin/env node
/**
 * Regenerates the synthetic replay fixtures in ../fixtures:
 *
 *   scene-*.jpg   320×240 baseline JPEG camera frames: a coloured shape and a
 *                 large printed label (for example "RED SQUARE" / "CIRCUIT A").
 *                 The label is also stored in a JPEG comment segment so mock
 *                 vision models can "see" it without decoding pixels.
 *   say-*.wav     16 kHz mono PCM16 voice-like utterances. Each one has its own
 *                 fundamental frequency, which mock STT uses to tell them apart.
 *   manifest.json What each fixture shows or says.
 *
 * Pure Node: no ffmpeg, no native modules, no network. The output is
 * byte-for-byte deterministic, so CI can check it is up to date:
 *
 *   node scripts/gen-fixtures.mjs           # write fixtures
 *   node scripts/gen-fixtures.mjs --check   # exit 1 if a committed fixture differs
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
export const JPEG_LABEL_PREFIX = "glasses-live-replay label=";

// ---------------------------------------------------------------------------
// What the fixtures contain
// ---------------------------------------------------------------------------

const SCENES = [
  { id: "scene-a", label: "RED SQUARE · CIRCUIT A", shape: "square", color: [214, 40, 40] },
  { id: "scene-b", label: "BLUE CIRCLE · CIRCUIT B", shape: "circle", color: [36, 92, 214] },
];

/** f0 values stay inside one octave (150–285 Hz) so harmonics never land on another utterance's f0. */
const UTTERANCES = [
  { id: "what-is-this", text: "What am I looking at right now?", f0Hz: 150, durationMs: 1200 },
  { id: "what-now", text: "And what am I looking at now?", f0Hz: 165, durationMs: 1100 },
  { id: "explain-panel", text: "Tell me everything about this panel in detail.", f0Hz: 180, durationMs: 1400 },
  { id: "which-circuit", text: "Wait, which circuit is this?", f0Hz: 195, durationMs: 1000 },
  { id: "hello", text: "Hi, can you hear me?", f0Hz: 210, durationMs: 900 },
  { id: "dinner", text: "What should I cook for dinner tonight?", f0Hz: 225, durationMs: 1300 },
  { id: "how-long", text: "Thanks, and how long will that take?", f0Hz: 240, durationMs: 1200 },
  { id: "robot-status", text: "Which room are you in and how much battery is left?", f0Hz: 255, durationMs: 1500 },
  { id: "robot-dock", text: "Please go back to your dock.", f0Hz: 270, durationMs: 1000 },
];

// ---------------------------------------------------------------------------
// Raster drawing
// ---------------------------------------------------------------------------

const WIDTH = 320;
const HEIGHT = 240;

/** 5×7 bitmap glyphs for the characters the labels use. */
const GLYPHS = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
  D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  I: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "#####"],
  L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
};

function canvas() {
  const px = new Uint8Array(WIDTH * HEIGHT * 3);
  for (let i = 0; i < WIDTH * HEIGHT; i++) px.set([242, 240, 235], i * 3);
  return px;
}

function setPixel(px, x, y, rgb) {
  if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) return;
  px.set(rgb, (y * WIDTH + x) * 3);
}

function drawShape(px, shape, rgb) {
  const cx = WIDTH / 2;
  const cy = 82;
  const r = 52;
  for (let y = cy - r; y < cy + r; y++) {
    for (let x = cx - r; x < cx + r; x++) {
      const inside = shape === "square" ? true : (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r;
      if (inside) setPixel(px, x, y, rgb);
    }
  }
}

function drawText(px, text, top, scale = 3) {
  const advance = 6 * scale;
  const width = text.length * advance - scale;
  let x0 = Math.round((WIDTH - width) / 2);
  for (const ch of text) {
    const glyph = GLYPHS[ch];
    if (!glyph) throw new Error(`no glyph for ${JSON.stringify(ch)}`);
    glyph.forEach((row, gy) => {
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] !== "#") continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) setPixel(px, x0 + gx * scale + dx, top + gy * scale + dy, [20, 20, 20]);
      }
    });
    x0 += advance;
  }
}

function renderScene(scene) {
  const px = canvas();
  drawShape(px, scene.shape, scene.color);
  const [first, second] = scene.label.split(" · ");
  drawText(px, first, 156);
  drawText(px, second, 192);
  return px;
}

// ---------------------------------------------------------------------------
// Baseline JPEG encoder (YCbCr 4:4:4, canonical fixed-length Huffman codes)
// ---------------------------------------------------------------------------

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57,
  50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

const LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56,
  68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CHROMA_Q = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  ...Array.from({ length: 32 }, () => 99),
];

function scaleQuant(table, quality) {
  const s = quality < 50 ? 5000 / quality : 200 - 2 * quality;
  return table.map((q) => Math.min(255, Math.max(1, Math.floor((q * s + 50) / 100))));
}

/**
 * Canonical Huffman table where every symbol gets the same code length.
 * Valid for any decoder (no all-ones code), simple and deterministic.
 */
function fixedHuffman(symbols, length) {
  const counts = Array.from({ length: 16 }, () => 0);
  counts[length - 1] = symbols.length;
  const codes = new Map();
  symbols.forEach((sym, i) => codes.set(sym, { code: i, length }));
  return { counts, symbols, codes };
}

const DC_SYMBOLS = Array.from({ length: 12 }, (_, i) => i);
const AC_SYMBOLS = [0x00, 0xf0];
for (let run = 0; run < 16; run++) for (let size = 1; size <= 10; size++) AC_SYMBOLS.push((run << 4) | size);
const DC_TABLE = fixedHuffman(DC_SYMBOLS, 4);
const AC_TABLE = fixedHuffman(AC_SYMBOLS, 8);

class BitWriter {
  bytes = [];
  acc = 0;
  n = 0;
  write(value, length) {
    for (let i = length - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((value >> i) & 1);
      if (++this.n === 8) this.flushByte();
    }
  }
  flushByte() {
    this.bytes.push(this.acc);
    if (this.acc === 0xff) this.bytes.push(0x00);
    this.acc = 0;
    this.n = 0;
  }
  finish() {
    while (this.n !== 0) this.write(1, 1);
    return this.bytes;
  }
}

const COS = Array.from({ length: 8 }, (_, x) => Array.from({ length: 8 }, (__, u) => Math.cos(((2 * x + 1) * u * Math.PI) / 16)));

function fdct(block) {
  const out = new Float64Array(64);
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      let sum = 0;
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) sum += block[y * 8 + x] * COS[x][u] * COS[y][v];
      const cu = u === 0 ? Math.SQRT1_2 : 1;
      const cv = v === 0 ? Math.SQRT1_2 : 1;
      out[v * 8 + u] = 0.25 * cu * cv * sum;
    }
  }
  return out;
}

function category(value) {
  let v = Math.abs(value);
  let n = 0;
  while (v > 0) {
    n++;
    v >>= 1;
  }
  return n;
}

function writeValue(bw, value, size) {
  if (size === 0) return;
  bw.write(value < 0 ? value + (1 << size) - 1 : value, size);
}

function encodeBlock(bw, coeffs, quant, prevDc) {
  const q = Array.from({ length: 64 }, () => 0);
  for (let k = 0; k < 64; k++) q[k] = Math.round(coeffs[ZIGZAG[k]] / quant[ZIGZAG[k]]);
  const diff = q[0] - prevDc;
  const dcSize = category(diff);
  const dc = DC_TABLE.codes.get(dcSize);
  bw.write(dc.code, dc.length);
  writeValue(bw, diff, dcSize);
  let run = 0;
  for (let k = 1; k < 64; k++) {
    if (q[k] === 0) {
      run++;
      continue;
    }
    while (run > 15) {
      const zrl = AC_TABLE.codes.get(0xf0);
      bw.write(zrl.code, zrl.length);
      run -= 16;
    }
    const size = category(q[k]);
    const ac = AC_TABLE.codes.get((run << 4) | size);
    bw.write(ac.code, ac.length);
    writeValue(bw, q[k], size);
    run = 0;
  }
  if (run > 0) {
    const eob = AC_TABLE.codes.get(0x00);
    bw.write(eob.code, eob.length);
  }
  return q[0];
}

function segment(marker, payload) {
  const len = payload.length + 2;
  return [0xff, marker, len >> 8, len & 0xff, ...payload];
}

function huffmanSegment(tableClassId, table) {
  return [tableClassId, ...table.counts, ...table.symbols];
}

export function encodeJpeg(rgb, width, height, { quality = 85, comment } = {}) {
  const lq = scaleQuant(LUMA_Q, quality);
  const cq = scaleQuant(CHROMA_Q, quality);
  const out = [0xff, 0xd8];
  out.push(...segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]));
  if (comment) out.push(...segment(0xfe, [...new TextEncoder().encode(comment)]));
  out.push(...segment(0xdb, [0x00, ...ZIGZAG.map((i) => lq[i]), 0x01, ...ZIGZAG.map((i) => cq[i])]));
  out.push(...segment(0xc0, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]));
  out.push(
    ...segment(0xc4, [
      ...huffmanSegment(0x00, DC_TABLE),
      ...huffmanSegment(0x10, AC_TABLE),
      ...huffmanSegment(0x01, DC_TABLE),
      ...huffmanSegment(0x11, AC_TABLE),
    ]),
  );
  out.push(...segment(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]));
  const bw = new BitWriter();
  const prev = [0, 0, 0];
  const planes = [new Float64Array(64), new Float64Array(64), new Float64Array(64)];
  for (let by = 0; by < height; by += 8) {
    for (let bx = 0; bx < width; bx += 8) {
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const px = Math.min(width - 1, bx + x);
          const py = Math.min(height - 1, by + y);
          const i = (py * width + px) * 3;
          const r = rgb[i];
          const g = rgb[i + 1];
          const b = rgb[i + 2];
          planes[0][y * 8 + x] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          planes[1][y * 8 + x] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          planes[2][y * 8 + x] = 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }
      for (let c = 0; c < 3; c++) prev[c] = encodeBlock(bw, fdct(planes[c]), c === 0 ? lq : cq, prev[c]);
    }
  }
  out.push(...bw.finish(), 0xff, 0xd9);
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// Voice-like WAV utterances
// ---------------------------------------------------------------------------

const MIC_RATE = 16_000;

function synthUtterance({ f0Hz, durationMs }) {
  const n = Math.round((durationMs * MIC_RATE) / 1000);
  const pcm = new Int16Array(n);
  const fade = Math.round(0.03 * MIC_RATE);
  for (let i = 0; i < n; i++) {
    const t = i / MIC_RATE;
    // Syllable-rate envelope (4 Hz) that never fully closes, so the utterance is one continuous phrase.
    const syllable = 0.65 + 0.35 * Math.cos(2 * Math.PI * 4 * t);
    const edge = Math.min(1, i / fade, (n - 1 - i) / fade);
    let s = 0;
    s += 1.0 * Math.sin(2 * Math.PI * f0Hz * t);
    s += 0.45 * Math.sin(2 * Math.PI * 2 * f0Hz * t + 0.3);
    s += 0.25 * Math.sin(2 * Math.PI * 3 * f0Hz * t + 0.9);
    s += 0.12 * Math.sin(2 * Math.PI * 4 * f0Hz * t + 1.7);
    pcm[i] = Math.round(5200 * syllable * edge * s);
  }
  return pcm;
}

function encodeWav(pcm, sampleRate) {
  const data = pcm.length * 2;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const ascii = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  v.setUint32(4, 36 + data, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, data, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, pcm[i], true);
  return new Uint8Array(buf);
}

// ---------------------------------------------------------------------------

export function buildFixtures() {
  const files = new Map();
  const manifest = { version: 1, generator: "scripts/gen-fixtures.mjs", scenes: [], utterances: [] };
  for (const scene of SCENES) {
    const file = `${scene.id}.jpg`;
    files.set(file, encodeJpeg(renderScene(scene), WIDTH, HEIGHT, { comment: `${JPEG_LABEL_PREFIX}${scene.label}` }));
    manifest.scenes.push({ id: scene.id, file, label: scene.label, width: WIDTH, height: HEIGHT });
  }
  for (const u of UTTERANCES) {
    const file = `say-${u.id}.wav`;
    files.set(file, encodeWav(synthUtterance(u), MIC_RATE));
    manifest.utterances.push({ id: u.id, file, text: u.text, f0Hz: u.f0Hz, durationMs: u.durationMs });
  }
  files.set("manifest.json", new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`));
  return files;
}

function main() {
  const check = process.argv.includes("--check");
  const files = buildFixtures();
  let total = 0;
  let stale = 0;
  if (!check) mkdirSync(OUT, { recursive: true });
  for (const [name, bytes] of files) {
    total += bytes.length;
    const path = join(OUT, name);
    if (check) {
      const same = existsSync(path) && Buffer.compare(readFileSync(path), Buffer.from(bytes)) === 0;
      if (!same) {
        stale++;
        process.stderr.write(`out of date: fixtures/${name}\n`);
      }
    } else {
      writeFileSync(path, bytes);
    }
  }
  process.stdout.write(`${files.size} fixtures, ${(total / 1024).toFixed(1)} KiB${check ? (stale ? `, ${stale} out of date` : ", up to date") : " written"}\n`);
  if (stale) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
