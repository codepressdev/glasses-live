import { describe, expect, it } from "vitest";
import { PlaybackTracker } from "../playbackTracker";

describe("PlaybackTracker", () => {
  it("splits the native counter over responses in queue order", () => {
    const t = new PlaybackTracker();
    t.push(1, 100);
    t.push(2, 50);
    t.push(1, 30); // more audio for response 1 after response 2 started
    expect(t.progress(120)).toEqual([
      { seq: 1, playedMs: 100 },
      { seq: 2, playedMs: 20 },
    ]);
    expect(t.progress(120)).toEqual([]);
    expect(t.progress(170)).toEqual([
      { seq: 1, playedMs: 120 },
      { seq: 2, playedMs: 50 },
    ]);
    expect(t.isDrained(170)).toBe(false);
    expect(t.isDrained(180)).toBe(true);
  });

  it("keeps a response's total when it gets more audio after a gap", () => {
    const t = new PlaybackTracker();
    for (let i = 0; i < 20; i++) t.push(4, 40);
    expect(t.progress(800)).toEqual([{ seq: 4, playedMs: 800 }]);
    t.push(4, 40);
    expect(t.progress(820)).toEqual([{ seq: 4, playedMs: 820 }]);
  });

  it("stays small over a long session without flushes", () => {
    const t = new PlaybackTracker();
    let played = 0;
    for (let seq = 1; seq <= 500; seq++) {
      t.push(seq, 20);
      played += 20;
      t.progress(played);
    }
    expect((t as unknown as { segments: unknown[] }).segments.length).toBe(1);
    expect((t as unknown as { reported: Map<number, number> }).reported.size).toBeLessThanOrEqual(10);
  });

  it("starts over after reset", () => {
    const t = new PlaybackTracker();
    t.push(1, 100);
    t.progress(100);
    t.reset();
    expect(t.isEmpty).toBe(true);
    t.push(2, 40);
    expect(t.progress(10)).toEqual([{ seq: 2, playedMs: 10 }]);
  });
});
