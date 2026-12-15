import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  decodeBinary,
  decodeDeviceMessage,
  decodeHostMessage,
  DEFAULT_CAPABILITIES,
  encodeBinary,
  encodeMessage,
  encodeMicAudio,
  encodeSpeakerAudio,
  encodeVideoFrame,
  normalizeCapabilities,
  resolveDevice,
  type BinaryPacket,
} from "../src/index.js";

const fixtures = JSON.parse(readFileSync(new URL("../fixtures/v1.json", import.meta.url), "utf8")) as {
  json: { name: string; direction: "device" | "host"; text: string }[];
  binary: { name: string; hex: string; decoded: Record<string, unknown> }[];
  invalidJson: { name: string; direction: "device" | "host"; text: string }[];
  invalidBinary: { name: string; hex: string }[];
};

const hex = (h: string) => Uint8Array.from((h.match(/../g) ?? []).map((b) => parseInt(b, 16)));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

describe("protocol v1 golden fixtures — JSON", () => {
  for (const c of fixtures.json) {
    it(`decodes and re-encodes ${c.name}`, () => {
      const decode = c.direction === "device" ? decodeDeviceMessage : decodeHostMessage;
      const result = decode(c.text);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.message).toEqual(JSON.parse(c.text));
      expect(JSON.parse(encodeMessage(result.message))).toEqual(JSON.parse(c.text));
    });
  }

  for (const c of fixtures.invalidJson) {
    it(`rejects ${c.name} without throwing`, () => {
      const result = c.direction === "device" ? decodeDeviceMessage(c.text) : decodeHostMessage(c.text);
      expect(result.ok).toBe(false);
    });
  }
});

describe("protocol v1 golden fixtures — binary", () => {
  for (const c of fixtures.binary) {
    it(`encodes ${c.name} byte-for-byte`, () => {
      const d = c.decoded;
      const packet: BinaryPacket =
        d.kind === "mic"
          ? { kind: "mic", pcm: hex(d.pcmHex as string) }
          : d.kind === "frame"
            ? { kind: "frame", capturedAtMs: d.capturedAtMs as number, jpeg: hex(d.jpegHex as string) }
            : { kind: "speaker", seq: d.seq as number, pcm: hex(d.pcmHex as string) };
      expect(toHex(encodeBinary(packet))).toBe(c.hex);
      const decoded = decodeBinary(hex(c.hex));
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      const m = decoded.message;
      expect(m.kind).toBe(d.kind);
      if (m.kind === "frame") {
        expect(m.capturedAtMs).toBe(d.capturedAtMs);
        expect(toHex(m.jpeg)).toBe(d.jpegHex);
      } else {
        expect(toHex(m.pcm)).toBe(d.pcmHex);
        if (m.kind === "speaker") expect(m.seq).toBe(d.seq);
      }
    });
  }

  for (const c of fixtures.invalidBinary) {
    it(`rejects ${c.name}`, () => {
      expect(decodeBinary(hex(c.hex)).ok).toBe(false);
    });
  }

  it("decodes from an ArrayBuffer and from an offset view", () => {
    const frame = encodeVideoFrame(2 ** 40 + 5, new Uint8Array([9, 9]));
    const padded = new Uint8Array(frame.length + 3);
    padded.set(frame, 3);
    for (const input of [frame.buffer, padded.subarray(3)]) {
      const r = decodeBinary(input);
      expect(r.ok && r.message.kind === "frame" && r.message.capturedAtMs).toBe(2 ** 40 + 5);
    }
  });

  it("validates header ranges", () => {
    expect(() => encodeVideoFrame(-1, new Uint8Array())).toThrow(RangeError);
    expect(() => encodeSpeakerAudio(2 ** 32, new Uint8Array())).toThrow(RangeError);
    expect(encodeMicAudio(new Uint8Array([1, 2]))[0]).toBe(0x01);
  });
});

describe("capability handshake", () => {
  it("defaults capabilities when the device omits them", () => {
    expect(normalizeCapabilities(undefined)).toEqual({ audioIn: true, audioOut: true, videoIn: true, sensorIn: false });
    const r = decodeDeviceMessage(JSON.stringify({ type: "hello", protocol: 1, device: { id: "a", kind: "camera", name: "Cam" } }));
    expect(r.ok && r.message.type === "hello" && r.message.device?.capabilities).toEqual(DEFAULT_CAPABILITIES);
  });

  it("accepts a desktop device", () => {
    const r = decodeDeviceMessage(JSON.stringify({ type: "hello", protocol: 1, device: { id: "mac", kind: "desktop", name: "This machine" } }));
    expect(r.ok && r.message.type === "hello" && r.message.device?.kind).toBe("desktop");
  });

  it("fills omitted booleans individually", () => {
    expect(normalizeCapabilities({ videoIn: false })).toEqual({ audioIn: true, audioOut: true, videoIn: false, sensorIn: false });
  });

  it("assumes a default device when hello has none", () => {
    expect(resolveDevice({}).capabilities).toEqual(DEFAULT_CAPABILITIES);
  });

  it("rejects bad tool names and oversized sensor payloads", () => {
    const badTool = { type: "hello", protocol: 1, device: { id: "a", kind: "robot", name: "R", capabilities: { deviceTools: [{ name: "has space", description: "" }] } } };
    expect(decodeDeviceMessage(JSON.stringify(badTool)).ok).toBe(false);
    const big = { type: "sensor.update", key: "lidar", capturedAtMs: 1, data: { blob: "x".repeat(17 * 1024) } };
    expect(decodeDeviceMessage(JSON.stringify(big)).ok).toBe(false);
  });
});
