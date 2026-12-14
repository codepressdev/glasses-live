import { MIC_SAMPLE_RATE } from "@glasses-live/protocol";

export interface VadOptions {
  sampleRate?: number;
  /** Analysis frame length. */
  frameMs?: number;
  /** Speech must exceed the noise floor by this many dB. */
  thresholdDb?: number;
  /** Absolute floor below which nothing counts as speech (dBFS). */
  minSpeechDbfs?: number;
  /** Consecutive loud frames required to declare speech. */
  startFrames?: number;
  /** Quiet time after speech before declaring the end. */
  hangoverMs?: number;
}

export type VadEvent = { type: "speech_started"; atMs: number } | { type: "speech_ended"; atMs: number };

/**
 * Frame-energy voice activity detector with an adaptive noise floor and a
 * hangover. With the defaults (10 ms frames, 2 frames to trigger) speech is
 * reported within 20–30 ms of audio, fast enough for local barge-in.
 * `atMs` is measured on the audio timeline (samples received so far).
 */
export class EnergyVad {
  private readonly frameSamples: number;
  private readonly opts: Required<VadOptions>;
  private pending: Int16Array = new Int16Array(0);
  private samplesSeen = 0;
  private noiseDb = -60;
  private loudFrames = 0;
  private quietMs = 0;
  private speaking = false;

  constructor(options: VadOptions = {}) {
    this.opts = {
      sampleRate: MIC_SAMPLE_RATE,
      frameMs: 10,
      thresholdDb: 12,
      minSpeechDbfs: -45,
      startFrames: 2,
      hangoverMs: 600,
      ...options,
    };
    this.frameSamples = Math.round((this.opts.sampleRate * this.opts.frameMs) / 1000);
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  process(pcm: Int16Array): VadEvent[] {
    const events: VadEvent[] = [];
    const buf = new Int16Array(this.pending.length + pcm.length);
    buf.set(this.pending);
    buf.set(pcm, this.pending.length);
    let offset = 0;
    while (offset + this.frameSamples <= buf.length) {
      const ev = this.frame(buf.subarray(offset, offset + this.frameSamples));
      offset += this.frameSamples;
      this.samplesSeen += this.frameSamples;
      if (ev) events.push(ev);
    }
    this.pending = buf.slice(offset);
    return events;
  }

  reset(): void {
    this.pending = new Int16Array(0);
    this.loudFrames = 0;
    this.quietMs = 0;
    this.speaking = false;
  }

  private frame(frame: Int16Array): VadEvent | null {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) {
      const s = (frame[i] ?? 0) / 32768;
      sum += s * s;
    }
    const rms = Math.sqrt(sum / frame.length);
    const db = 20 * Math.log10(rms + 1e-9);
    const atMs = ((this.samplesSeen + frame.length) * 1000) / this.opts.sampleRate;
    const loud = db > Math.max(this.noiseDb + this.opts.thresholdDb, this.opts.minSpeechDbfs);

    if (!this.speaking) {
      if (loud) {
        this.loudFrames++;
        if (this.loudFrames >= this.opts.startFrames) {
          this.speaking = true;
          this.quietMs = 0;
          return { type: "speech_started", atMs };
        }
      } else {
        this.loudFrames = 0;
        // Track the noise floor only while not speaking (fast down, slow up).
        this.noiseDb = db < this.noiseDb ? db : this.noiseDb * 0.95 + db * 0.05;
      }
      return null;
    }
    if (loud) {
      this.quietMs = 0;
      return null;
    }
    this.quietMs += this.opts.frameMs;
    if (this.quietMs >= this.opts.hangoverMs) {
      this.speaking = false;
      this.loudFrames = 0;
      return { type: "speech_ended", atMs };
    }
    return null;
  }
}
