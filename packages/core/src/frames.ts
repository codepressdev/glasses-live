import {
  CAMERA_PAUSED_NOTE,
  FRAME_ATTACH_MAX_AGE_MS,
  FRAME_HARD_MAX_AGE_MS,
} from "@glasses-live/protocol";
import type { Clock } from "./clock.js";

export interface CameraFrame {
  jpeg: Uint8Array;
  /** Capture time, Unix epoch milliseconds (same time base as the host clock). */
  capturedAtMs: number;
  width?: number;
  height?: number;
}

export interface AttachedImage {
  jpeg: Uint8Array;
  capturedAtMs: number;
  /** Age of the frame when it was attached. */
  ageMs: number;
}

export interface VisualContext {
  images: AttachedImage[];
  notes: string[];
}

export interface FramePolicyOptions {
  /** `capabilities.videoIn`. When false frames are ignored and no notes are produced. */
  enabled: boolean;
  clock: Clock;
  attachMaxAgeMs?: number;
  hardMaxAgeMs?: number;
}

const EMPTY: VisualContext = Object.freeze({ images: [], notes: [] }) as VisualContext;

/**
 * Decides which camera frame (if any) accompanies a user turn.
 *
 * - On speech start the latest frame is attached only if it is ≤ 1.5 s old.
 * - While the user keeps speaking the session calls `refresh()` every 2 s; a
 *   newer frame ≤ 2 s old is attached.
 * - A frame older than 2 s is never sent. Instead `[camera paused]` is noted
 *   once, until a fresh frame is attached again.
 */
export class FramePolicy {
  private latest: CameraFrame | null = null;
  private lastSent: CameraFrame | null = null;
  private pausedNoted = false;
  private readonly attachMax: number;
  private readonly hardMax: number;

  constructor(private readonly options: FramePolicyOptions) {
    this.attachMax = options.attachMaxAgeMs ?? FRAME_ATTACH_MAX_AGE_MS;
    this.hardMax = options.hardMaxAgeMs ?? FRAME_HARD_MAX_AGE_MS;
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  onFrame(frame: CameraFrame): void {
    if (!this.options.enabled) return;
    if (this.latest && frame.capturedAtMs < this.latest.capturedAtMs) return;
    this.latest = frame;
  }

  latestAgeMs(): number | null {
    return this.latest ? this.age(this.latest) : null;
  }

  onSpeechStart(): VisualContext {
    if (!this.options.enabled) return EMPTY;
    const frame = this.latest;
    if (frame && this.age(frame) <= this.attachMax) return this.attach(frame);
    if (!frame || this.age(frame) > this.hardMax) return this.pausedNote();
    return EMPTY;
  }

  refresh(): VisualContext {
    if (!this.options.enabled) return EMPTY;
    const frame = this.latest;
    if (!frame || this.age(frame) > this.hardMax) return this.pausedNote();
    if (frame === this.lastSent) return EMPTY;
    return this.attach(frame);
  }

  reset(): void {
    this.latest = null;
    this.lastSent = null;
    this.pausedNoted = false;
  }

  private age(frame: CameraFrame): number {
    return Math.max(0, this.options.clock.now() - frame.capturedAtMs);
  }

  private attach(frame: CameraFrame): VisualContext {
    this.lastSent = frame;
    this.pausedNoted = false;
    return { images: [{ jpeg: frame.jpeg, capturedAtMs: frame.capturedAtMs, ageMs: this.age(frame) }], notes: [] };
  }

  private pausedNote(): VisualContext {
    if (this.pausedNoted) return EMPTY;
    this.pausedNoted = true;
    return { images: [], notes: [CAMERA_PAUSED_NOTE] };
  }
}
