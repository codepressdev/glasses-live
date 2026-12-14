/**
 * Maps the native player's single "ms played since the last flush" counter
 * onto the response sequences that were queued, in order.
 *
 * The native queue plays chunks strictly first-in first-out and counts only
 * samples actually handed to the output, so splitting that counter over the
 * queued chunks gives exact per-response `playedMs`.
 */
export class PlaybackTracker {
  private readonly segments: Array<{ seq: number; startMs: number; ms: number }> = [];
  private readonly reported = new Map<number, number>();
  /** Played ms of segments already dropped, per response still queued. */
  private readonly finished = new Map<number, number>();
  private queuedMs = 0;

  /** Records `ms` of audio for response `seq`, queued after everything already pushed. */
  push(seq: number, ms: number): void {
    if (ms <= 0) return;
    const last = this.segments[this.segments.length - 1];
    if (last && last.seq === seq && last.startMs + last.ms === this.queuedMs) last.ms += ms;
    else this.segments.push({ seq, startMs: this.queuedMs, ms });
    this.queuedMs += ms;
  }

  /** Total audio pushed since the last reset, in ms. */
  get totalQueuedMs(): number {
    return this.queuedMs;
  }

  get isEmpty(): boolean {
    return this.segments.length === 0;
  }

  /**
   * Per-response progress for a native `playedMs`, returning only the
   * responses whose value grew since they were last reported.
   */
  progress(playedMs: number): Array<{ seq: number; playedMs: number }> {
    const totals = new Map<number, number>(this.finished);
    for (const segment of this.segments) {
      const heard = Math.min(segment.ms, Math.max(0, playedMs - segment.startMs));
      totals.set(segment.seq, (totals.get(segment.seq) ?? 0) + heard);
    }
    const changed: Array<{ seq: number; playedMs: number }> = [];
    for (const [seq, value] of totals) {
      const rounded = Math.round(value);
      if (rounded > (this.reported.get(seq) ?? 0)) {
        this.reported.set(seq, rounded);
        changed.push({ seq, playedMs: rounded });
      }
    }
    this.compact(playedMs);
    return changed;
  }

  /** Drops fully played segments so a long session without flushes stays small. */
  private compact(playedMs: number): void {
    while (this.segments.length > 1) {
      const head = this.segments[0]!;
      if (playedMs < head.startMs + head.ms) break;
      this.segments.shift();
      this.finished.set(head.seq, (this.finished.get(head.seq) ?? 0) + head.ms);
    }
    // A response may get more audio after a gap, so keep recent ones; forget
    // responses well behind the newest queued one.
    const newest = this.segments[this.segments.length - 1]?.seq ?? 0;
    for (const seq of [...this.reported.keys()]) {
      if (seq < newest - 8 && !this.segments.some((segment) => segment.seq === seq)) {
        this.finished.delete(seq);
        this.reported.delete(seq);
      }
    }
  }

  /** True once `playedMs` covers everything pushed. */
  isDrained(playedMs: number): boolean {
    return playedMs + 0.5 >= this.queuedMs;
  }

  /** Forget everything (after a flush or stop, when the native counter restarts at zero). */
  reset(): void {
    this.segments.length = 0;
    this.reported.clear();
    this.finished.clear();
    this.queuedMs = 0;
  }
}
