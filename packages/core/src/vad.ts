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
  /**
   * Longest utterance before `speech_ended` is forced, so continuous noise
   * above the gate can never keep the detector in speech forever. 0 disables.
   */
  maxUtteranceMs?: number;
  /** Lowest value the tracked noise floor may take (dBFS). */
  noiseFloorMinDbfs?: number;
  /** Highest value the tracked noise floor may take (dBFS). */
  noiseFloorMaxDbfs?: number;
}

export type VadEvent = { type: "speech_started"; atMs: number } | { type: "speech_ended"; atMs: number };

/** Defaults tuned for Bluetooth HFP microphones with iOS voice processing (AGC lifts room noise). */
export const DEFAULT_VAD_OPTIONS: Readonly<Required<VadOptions>> = Object.freeze({
  sampleRate: MIC_SAMPLE_RATE,
  frameMs: 10,
  thresholdDb: 12,
  minSpeechDbfs: -38,
  startFrames: 3,
  hangoverMs: 450,
  maxUtteranceMs: 15_000,
  noiseFloorMinDbfs: -65,
  noiseFloorMaxDbfs: -20,
});

/**
 * Frame-energy voice activity detector with an adaptive noise floor and a
 * hangover. With the defaults (10 ms frames, 3 frames to trigger) speech is
 * reported within 30–40 ms of audio, fast enough for local barge-in.
 * `atMs` is measured on the audio timeline (samples received so far).
 *
 * The noise floor is clamped to `[noiseFloorMinDbfs, noiseFloorMaxDbfs]` and
 * smoothed in both directions, so digital silence (all-zero frames, common
 * while a Bluetooth HFP link comes up) cannot drag it to -180 dB.
 */
export class EnergyVad {
  private readonly frameSamples: number;
  private readonly opts: Required<VadOptions>;
  private pending: Int16Array = new Int16Array(0);
  private samplesSeen = 0;
  private noiseDb: number;
  private loudFrames = 0;
  private quietMs = 0;
  private speechMs = 0;
  /** Smoothed energy of frames heard while speaking (for recovery after `maxUtteranceMs`). */
  private speechDb = -60;
  private speaking = false;

  constructor(options: VadOptions = {}) {
    const defined = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) as VadOptions;
    this.opts = { ...DEFAULT_VAD_OPTIONS, ...defined };
    this.frameSamples = Math.max(1, Math.round((this.opts.sampleRate * this.opts.frameMs) / 1000));
    this.noiseDb = this.clampNoise(-60);
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  /** Current noise-floor estimate in dBFS (diagnostics and tests). */
  get noiseFloorDbfs(): number {
    return this.noiseDb;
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

  /**
   * Ends the current utterance now (for a host "Send now" control). Returns the
   * `speech_ended` event, or null when no speech is in progress.
   */
  forceEnd(): VadEvent | null {
    if (!this.speaking) return null;
    this.endSpeech();
    return { type: "speech_ended", atMs: (this.samplesSeen * 1000) / this.opts.sampleRate };
  }

  reset(): void {
    this.pending = new Int16Array(0);
    this.loudFrames = 0;
    this.quietMs = 0;
    this.speechMs = 0;
    this.speaking = false;
  }

  private clampNoise(db: number): number {
    return Math.min(this.opts.noiseFloorMaxDbfs, Math.max(this.opts.noiseFloorMinDbfs, db));
  }

  private endSpeech(): void {
    this.speaking = false;
    this.loudFrames = 0;
    this.quietMs = 0;
    this.speechMs = 0;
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
          this.speechMs = 0;
          this.speechDb = db;
          return { type: "speech_started", atMs };
        }
      } else {
        this.loudFrames = 0;
        // Track the noise floor only while not speaking: smoothed both ways
        // (faster down than up), never below the clamp, so one silent frame
        // cannot collapse the gate.
        const level = this.clampNoise(db);
        const weight = level < this.noiseDb ? 0.15 : 0.05;
        this.noiseDb = this.clampNoise(this.noiseDb * (1 - weight) + level * weight);
      }
      return null;
    }

    this.speechMs += this.opts.frameMs;
    this.speechDb = this.speechDb * 0.95 + Math.max(db, this.opts.noiseFloorMinDbfs) * 0.05;
    if (this.opts.maxUtteranceMs > 0 && this.speechMs >= this.opts.maxUtteranceMs) {
      // Continuous sound above the gate: send what we have and lift the floor
      // halfway toward the recent energy so steady noise stops re-triggering.
      if (this.speechDb > this.noiseDb) this.noiseDb = this.clampNoise((this.noiseDb + this.speechDb) / 2);
      this.endSpeech();
      return { type: "speech_ended", atMs };
    }
    if (loud) {
      this.quietMs = 0;
      return null;
    }
    this.quietMs += this.opts.frameMs;
    if (this.quietMs >= this.opts.hangoverMs) {
      this.endSpeech();
      return { type: "speech_ended", atMs };
    }
    return null;
  }
}
