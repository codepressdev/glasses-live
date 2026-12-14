import {
  BINARY_MIC_AUDIO,
  BINARY_SPEAKER_AUDIO,
  BINARY_VIDEO_FRAME,
  type BinaryPacket,
  type MicAudioPacket,
  type SpeakerAudioPacket,
  type VideoFramePacket,
} from "./types.js";
import type { DecodeResult } from "./json.js";

const TWO_32 = 2 ** 32;

/**
 * Binary frame layout (all header integers are big-endian):
 *
 *   0x01 | PCM16LE @16 kHz mono                      — mic audio, device → host
 *   0x02 | uint64 capturedAtMs | JPEG bytes          — camera frame, device → host
 *   0x11 | uint32 response seq | PCM16LE @24 kHz     — reply audio, host → device
 */
export function encodeMicAudio(pcm: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + pcm.length);
  out[0] = BINARY_MIC_AUDIO;
  out.set(pcm, 1);
  return out;
}

export function encodeVideoFrame(capturedAtMs: number, jpeg: Uint8Array): Uint8Array {
  if (!Number.isSafeInteger(capturedAtMs) || capturedAtMs < 0) throw new RangeError("capturedAtMs must be a non-negative safe integer");
  const out = new Uint8Array(9 + jpeg.length);
  const view = new DataView(out.buffer);
  out[0] = BINARY_VIDEO_FRAME;
  view.setUint32(1, Math.floor(capturedAtMs / TWO_32));
  view.setUint32(5, capturedAtMs % TWO_32);
  out.set(jpeg, 9);
  return out;
}

export function encodeSpeakerAudio(seq: number, pcm: Uint8Array): Uint8Array {
  if (!Number.isInteger(seq) || seq < 0 || seq >= TWO_32) throw new RangeError("seq must be a uint32");
  const out = new Uint8Array(5 + pcm.length);
  out[0] = BINARY_SPEAKER_AUDIO;
  new DataView(out.buffer).setUint32(1, seq);
  out.set(pcm, 5);
  return out;
}

export function encodeBinary(packet: BinaryPacket): Uint8Array {
  switch (packet.kind) {
    case "mic":
      return encodeMicAudio(packet.pcm);
    case "frame":
      return encodeVideoFrame(packet.capturedAtMs, packet.jpeg);
    case "speaker":
      return encodeSpeakerAudio(packet.seq, packet.pcm);
  }
}

/** Decode a binary WebSocket frame. Never throws. Payload views share the input buffer. */
export function decodeBinary(data: Uint8Array | ArrayBuffer): DecodeResult<BinaryPacket> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < 1) return { ok: false, error: "empty binary frame" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (bytes[0]) {
    case BINARY_MIC_AUDIO: {
      const pcm = bytes.subarray(1);
      if (pcm.length % 2 !== 0) return { ok: false, error: "mic audio must be whole PCM16 samples" };
      const message: MicAudioPacket = { kind: "mic", pcm };
      return { ok: true, message };
    }
    case BINARY_VIDEO_FRAME: {
      if (bytes.length < 9) return { ok: false, error: "video frame header truncated" };
      const capturedAtMs = view.getUint32(1) * TWO_32 + view.getUint32(5);
      if (!Number.isSafeInteger(capturedAtMs)) return { ok: false, error: "capturedAtMs out of range" };
      const message: VideoFramePacket = { kind: "frame", capturedAtMs, jpeg: bytes.subarray(9) };
      return { ok: true, message };
    }
    case BINARY_SPEAKER_AUDIO: {
      if (bytes.length < 5) return { ok: false, error: "speaker audio header truncated" };
      const pcm = bytes.subarray(5);
      if (pcm.length % 2 !== 0) return { ok: false, error: "speaker audio must be whole PCM16 samples" };
      const message: SpeakerAudioPacket = { kind: "speaker", seq: view.getUint32(1), pcm };
      return { ok: true, message };
    }
    default:
      return { ok: false, error: `unknown binary frame type 0x${(bytes[0] ?? 0).toString(16).padStart(2, "0")}` };
  }
}
