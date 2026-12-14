import { SPEAKER_SAMPLE_RATE, type FlushInfo, type HostMessage } from "@glasses-live/core";

export interface ContextRecord {
  at: number;
  images: Array<{ ageMs: number; bytes: number; label: string | null }>;
  notes: string[];
  sensorsText?: string;
}

export interface ToolRecord {
  at: number;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
}

export interface TeardownRecord {
  trigger: "stop" | "drop";
  startedAt: number;
  /** Time until the host reported `stopped` and every provider socket was closed. */
  ms: number | null;
}

/** Everything observed during one run, timestamped on the run's clock. */
export class Trace {
  readonly events: Array<{ at: number; msg: HostMessage }> = [];
  /** What the session handed the model driver (in-process runs only). */
  readonly contexts: ContextRecord[] = [];
  readonly tools: ToolRecord[] = [];
  readonly telemetry: Array<{ at: number; key: string; data: Record<string, unknown> }> = [];
  readonly marks = new Map<string, number>();
  readonly stepErrors: string[] = [];
  readonly teardowns: TeardownRecord[] = [];
  leakedSockets: number | null = null;
  /** Context records are only available when the driver runs in-process. */
  contextsObserved = false;

  answers(): Array<{ at: number; text: string }> {
    const out: Array<{ at: number; text: string }> = [];
    for (const { at, msg } of this.events) {
      if (msg.type === "transcript" && msg.role === "assistant" && msg.final && !msg.interrupted && msg.text.trim()) out.push({ at, text: msg.text });
    }
    return out;
  }

  interrupted(): Array<{ at: number; text: string }> {
    const out: Array<{ at: number; text: string }> = [];
    for (const { at, msg } of this.events) if (msg.type === "transcript" && msg.final && msg.interrupted) out.push({ at, text: msg.text });
    return out;
  }

  userTurns(): string[] {
    return this.events.flatMap(({ msg }) => (msg.type === "transcript" && msg.role === "user" && msg.final ? [msg.text] : []));
  }

  errors(): Array<{ at: number; code: string; message: string }> {
    return this.events.flatMap(({ at, msg }) => (msg.type === "error" ? [{ at, code: msg.code, message: msg.message }] : []));
  }

  lastState(): string | null {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const m = this.events[i]?.msg;
      if (m?.type === "state") return m.state;
    }
    return null;
  }
}

interface QueuedChunk {
  seq: number;
  start: number;
  end: number;
}

/**
 * A device speaker: plays queued reply audio in real time on the run's
 * clock, drops everything on `playback.flush`, and counts reply audio that
 * arrives for an already-flushed response (stale audio).
 */
export class SimSpeaker {
  readonly received: Array<{ at: number; seq: number; ms: number }> = [];
  readonly flushes: Array<{ at: number; seq?: number; reason: FlushInfo["reason"] }> = [];
  /** Chunks that arrived for a response the device had already flushed. */
  staleChunks = 0;
  staleMs = 0;
  private queue: QueuedChunk[] = [];
  private playUntil = 0;
  private flushedThrough = 0;
  private seen = 0;

  enqueue(at: number, seq: number, samples: number): void {
    const ms = (samples * 1000) / SPEAKER_SAMPLE_RATE;
    if (seq <= this.flushedThrough) {
      this.staleChunks++;
      this.staleMs += ms;
      return;
    }
    this.seen = Math.max(this.seen, seq);
    this.received.push({ at, seq, ms });
    const start = Math.max(at, this.playUntil);
    this.playUntil = start + ms;
    this.queue.push({ seq, start, end: this.playUntil });
  }

  flush(at: number, info: FlushInfo): void {
    this.flushes.push({ at, reason: info.reason, ...(info.seq !== undefined ? { seq: info.seq } : {}) });
    this.flushedThrough = Math.max(this.flushedThrough, info.seq ?? this.seen);
    this.queue = this.queue.filter((c) => c.seq > this.flushedThrough);
    this.playUntil = this.queue.reduce((end, c) => Math.max(end, c.end), at);
  }

  isPlaying(now: number): boolean {
    return this.playUntil > now;
  }

  /** Milliseconds of `seq` played by `now`. */
  playedMs(seq: number, now: number): number {
    let ms = 0;
    for (const c of this.queue) if (c.seq === seq && c.start < now) ms += Math.min(now, c.end) - c.start;
    return ms;
  }

  /** The response currently audible, if any. */
  currentSeq(now: number): number | null {
    for (const c of this.queue) if (c.start <= now && c.end > now) return c.seq;
    return null;
  }

  /** Drop chunks that finished playing long ago. */
  prune(now: number): void {
    if (this.queue.length > 256) this.queue = this.queue.filter((c) => c.end > now - 10_000);
  }
}
