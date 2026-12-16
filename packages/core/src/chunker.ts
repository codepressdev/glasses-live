export interface ClauseChunkerOptions {
  /**
   * Clauses after the first: a sentence end or soft break (, ; : —) only
   * splits once the clause is at least this long, so short sentences coalesce
   * into one TTS request. Default 60.
   */
  minClauseChars?: number;
  /** Clauses after the first: force a split (at a soft break, else the last space) at this length. Default 200. */
  maxClauseChars?: number;
  /**
   * First clause of a stream: split at , ; : — once it is at least this long
   * (a sentence end always splits it), so the first audio starts quickly.
   * Default 24.
   */
  firstMinClauseChars?: number;
  /** First clause of a stream: force a split at this length. Default 90. */
  firstMaxClauseChars?: number;
}

export const DEFAULT_CLAUSE_CHUNKER_OPTIONS: Readonly<Required<ClauseChunkerOptions>> = Object.freeze({
  firstMinClauseChars: 24,
  firstMaxClauseChars: 90,
  minClauseChars: 60,
  maxClauseChars: 200,
});

const SENTENCE_END = /[.!?…。！？]["')\]]*\s/g;
const SOFT_BREAK = /[,;:—–]\s/g;

interface Limits {
  min: number;
  max: number;
  /** Coalesce sentences until `min` and split at soft breaks only near `max`. */
  coalesce: boolean;
}

/**
 * Turns a stream of LLM text deltas into speakable clauses so TTS can start
 * on the first clause while the model is still writing the rest.
 *
 * The first clause is cut early (first sentence end, or a comma past
 * `firstMinClauseChars`) for a fast time to first audio. Later clauses are
 * synthesised while earlier ones play, so they coalesce into fuller sentences
 * (at least `minClauseChars`, at most `maxClauseChars`) and a normal
 * two-to-three sentence reply costs one or two TTS requests instead of four
 * to six.
 *
 * Passing `minClauseChars` or `maxClauseChars` without the `first*` options
 * keeps the single-threshold behaviour of earlier versions: every clause is
 * cut at the first sentence end, at a soft break past `minClauseChars`, or
 * hard at `maxClauseChars`.
 */
export class ClauseChunker {
  private buffer = "";
  private emitted = 0;
  private readonly first: Limits;
  private readonly rest: Limits;

  constructor(options: ClauseChunkerOptions = {}) {
    const d = DEFAULT_CLAUSE_CHUNKER_OPTIONS;
    const legacy =
      (options.minClauseChars !== undefined || options.maxClauseChars !== undefined) &&
      options.firstMinClauseChars === undefined &&
      options.firstMaxClauseChars === undefined;
    if (legacy) {
      const min = options.minClauseChars ?? 24;
      const max = Math.max(1, options.maxClauseChars ?? 80);
      this.first = { min, max, coalesce: false };
      this.rest = this.first;
    } else {
      this.first = {
        min: options.firstMinClauseChars ?? d.firstMinClauseChars,
        max: Math.max(1, options.firstMaxClauseChars ?? d.firstMaxClauseChars),
        coalesce: false,
      };
      this.rest = {
        min: options.minClauseChars ?? d.minClauseChars,
        max: Math.max(1, options.maxClauseChars ?? d.maxClauseChars),
        coalesce: true,
      };
    }
  }

  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut(this.emitted === 0 ? this.first : this.rest);
      if (cut <= 0) break;
      const clause = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut).replace(/^\s+/, "");
      if (clause) {
        out.push(clause);
        this.emitted++;
      }
    }
    return out;
  }

  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (!rest) return [];
    this.emitted++;
    return [rest];
  }

  private findCut({ min, max, coalesce }: Limits): number {
    const b = this.buffer;
    // Sentence ends: the first one (or, when coalescing, the first past `min`) within `max`.
    for (const m of b.matchAll(SENTENCE_END)) {
      const end = (m.index ?? 0) + m[0].length;
      if (coalesce && end > max) break;
      if (!coalesce || end >= min) return end;
    }
    if (!coalesce && b.length >= min) {
      for (const m of b.matchAll(SOFT_BREAK)) {
        const end = (m.index ?? 0) + m[0].length;
        if (end >= min) return end;
      }
    }
    if (b.length < max) return 0;
    if (coalesce) {
      // Too long for one request: the last sentence end, else the last soft break, within `max`.
      let best = -1;
      for (const m of b.matchAll(SENTENCE_END)) {
        const end = (m.index ?? 0) + m[0].length;
        if (end > max) break;
        best = end;
      }
      if (best <= 0) {
        for (const m of b.matchAll(SOFT_BREAK)) {
          const end = (m.index ?? 0) + m[0].length;
          if (end > max) break;
          if (end >= min) best = end;
        }
      }
      if (best > 0) return best;
    }
    const space = b.lastIndexOf(" ", max);
    return space > 0 ? space + 1 : max;
  }
}

/**
 * Cut `text` to roughly the share that was heard, at a word boundary.
 * Used when only a playback duration is known (Realtime lanes).
 */
export function heardPrefix(text: string, playedMs: number, totalMs: number): string {
  if (totalMs <= 0 || playedMs <= 0) return "";
  if (playedMs >= totalMs) return text;
  const approx = Math.floor((text.length * playedMs) / totalMs);
  const space = text.lastIndexOf(" ", approx);
  return text.slice(0, space > 0 ? space : approx).trim();
}
