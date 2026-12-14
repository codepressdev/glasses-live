import { MAX_HISTORY_IMAGES } from "@glasses-live/protocol";
import type { ChatMessage } from "./types.js";

export const OMITTED_IMAGE_NOTE = "[earlier image omitted]";

/** Keep only the newest `max` images in the conversation; older ones become a short text note. */
export function pruneImages(history: ChatMessage[], max = MAX_HISTORY_IMAGES): number {
  let seen = 0;
  let pruned = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || m.role !== "user") continue;
    for (let j = m.parts.length - 1; j >= 0; j--) {
      const p = m.parts[j];
      if (p?.type !== "image") continue;
      seen++;
      if (seen > max) {
        m.parts[j] = { type: "text", text: OMITTED_IMAGE_NOTE };
        pruned++;
      }
    }
  }
  return pruned;
}

export function countImages(history: readonly ChatMessage[]): number {
  let n = 0;
  for (const m of history) if (m.role === "user") for (const p of m.parts) if (p.type === "image") n++;
  return n;
}
