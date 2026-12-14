import { describe, expect, it } from "vitest";

import { base64ToBytes, bytesToBase64 } from "../base64";

describe("base64", () => {
  it("round-trips every length against Node's encoder", () => {
    for (let len = 0; len < 70; len += 1) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37 + len) & 255);
      const encoded = bytesToBase64(bytes);
      expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
      expect(base64ToBytes(encoded)).toEqual(bytes);
    }
  });

  it("accepts whitespace and the URL-safe alphabet", () => {
    expect(base64ToBytes("AQID\nBA==")).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(base64ToBytes("-_8")).toEqual(new Uint8Array([251, 255]));
  });

  it("rejects garbage", () => {
    expect(() => base64ToBytes("A$B")).toThrow();
  });
});
