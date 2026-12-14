export interface ClauseChunkerOptions {
  /** Split at , ; : — once the clause is at least this long. */
  minClauseChars?: number;
  /** Force a split (at the last space) once the buffer reaches this length. */
  maxClauseChars?: number;
}

const SENTENCE_END = /[.!?…。！？]["')\]]*\s/;
const SOFT_BREAK = /[,;:—–]\s/g;

/**
 * Turns a stream of LLM text deltas into speakable clauses so TTS can start
 * on the first clause while the model is still writing the rest.
 */
export class ClauseChunker {
  private buffer = "";
  private readonly min: number;
  private readonly max: number;

  constructor(options: ClauseChunkerOptions = {}) {
    this.min = options.minClauseChars ?? 24;
    this.max = options.maxClauseChars ?? 80;
  }

  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut <= 0) break;
      const clause = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut).replace(/^\s+/, "");
      if (clause) out.push(clause);
    }
    return out;
  }

  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest ? [rest] : [];
  }

  private findCut(): number {
    const b = this.buffer;
    const sentence = SENTENCE_END.exec(b);
    if (sentence) return sentence.index + sentence[0].length;
    if (b.length >= this.min) {
      let soft = -1;
      for (const m of b.matchAll(SOFT_BREAK)) {
        const end = (m.index ?? 0) + m[0].length;
        if (end >= this.min) {
          soft = end;
          break;
        }
      }
      if (soft > 0) return soft;
    }
    if (b.length >= this.max) {
      const space = b.lastIndexOf(" ", this.max);
      return space > 0 ? space + 1 : this.max;
    }
    return 0;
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
