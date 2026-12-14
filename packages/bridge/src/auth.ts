import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** Query parameters that look like credentials. Tokens in URLs leak into logs and history, so they are refused. */
const CREDENTIAL_PARAMS = ["token", "access_token", "key", "api_key", "auth", "authorization", "bearer"];

export type AuthResult = { ok: true } | { ok: false; reason: "missing" | "malformed" | "mismatch" | "query_token" };

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time comparison (hashing first makes the lengths equal). */
export function tokensEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export function checkBearer(req: Pick<IncomingMessage, "headers" | "url">, expected: string): AuthResult {
  const url = new URL(req.url ?? "/", "http://bridge.local");
  for (const name of url.searchParams.keys()) {
    if (CREDENTIAL_PARAMS.includes(name.toLowerCase())) return { ok: false, reason: "query_token" };
  }
  const header = req.headers.authorization;
  if (!header) return { ok: false, reason: "missing" };
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match?.[1]) return { ok: false, reason: "malformed" };
  return tokensEqual(match[1], expected) ? { ok: true } : { ok: false, reason: "mismatch" };
}
