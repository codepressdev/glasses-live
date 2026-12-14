/** Portable HTTP helpers (fetch + streamed bodies + SSE) with no Node built-ins. */

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string | Uint8Array | FormData; signal?: AbortSignal },
) => Promise<ResponseLike>;

export interface ResponseLike {
  ok: boolean;
  status: number;
  body?: unknown;
  text(): Promise<string>;
  json?(): Promise<unknown>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

/** Error carrying only the HTTP status — provider error bodies are never kept or logged. */
export class HttpError extends Error {
  override readonly name = "HttpError";
  constructor(
    readonly status: number,
    label: string,
  ) {
    super(`${label} failed with HTTP ${status}`);
  }
}

export function resolveFetch(custom?: FetchLike): FetchLike {
  if (custom) return custom;
  const f = (globalThis as { fetch?: unknown }).fetch;
  if (typeof f !== "function") throw new Error("No global fetch; pass a fetch implementation");
  return f as FetchLike;
}

export async function ensureOk(res: ResponseLike, label: string): Promise<void> {
  if (res.ok) return;
  try {
    await res.text();
  } catch {
    // body discarded on purpose
  }
  throw new HttpError(res.status, label);
}

/** Iterate a response body as byte chunks, whatever the platform gives us. */
export async function* bodyChunks(res: ResponseLike): AsyncGenerator<Uint8Array> {
  const body = res.body as
    | { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; releaseLock(): void; cancel?(): Promise<void> } }
    | AsyncIterable<Uint8Array>
    | null
    | undefined;
  if (body && typeof (body as { getReader?: unknown }).getReader === "function") {
    const reader = (body as { getReader: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; releaseLock(): void; cancel?(): Promise<void> } }).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value) yield value;
      }
    } finally {
      await reader.cancel?.().catch(() => {});
    }
  }
  if (body && Symbol.asyncIterator in (body as object)) {
    for await (const chunk of body as AsyncIterable<Uint8Array>) yield chunk;
    return;
  }
  // Platforms without streaming bodies: deliver the whole payload at once.
  if (res.arrayBuffer) {
    yield new Uint8Array(await res.arrayBuffer());
    return;
  }
  yield new TextEncoder().encode(await res.text());
}

export interface SseEvent {
  event?: string;
  data: string;
}

/** Parse a `text/event-stream` body into events. */
export async function* parseSse(res: ResponseLike): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | undefined;
  let data: string[] = [];
  const dispatch = (): SseEvent | null => {
    if (data.length === 0) {
      event = undefined;
      return null;
    }
    const out: SseEvent = { data: data.join("\n") };
    if (event) out.event = event;
    event = undefined;
    data = [];
    return out;
  };
  const lines = function* (final: boolean): Generator<string> {
    for (;;) {
      const nl = buffer.search(/\r\n|\r|\n/);
      if (nl < 0) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + (buffer.startsWith("\r\n", nl) ? 2 : 1));
      yield line;
    }
    if (final && buffer) {
      const line = buffer;
      buffer = "";
      yield line;
    }
  };
  const handleLine = (line: string): SseEvent | null => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    return null;
  };
  for await (const chunk of bodyChunks(res)) {
    buffer += decoder.decode(chunk, { stream: true });
    for (const line of lines(false)) {
      const ev = handleLine(line);
      if (ev) yield ev;
    }
  }
  buffer += decoder.decode();
  for (const line of lines(true)) {
    const ev = handleLine(line);
    if (ev) yield ev;
  }
  const last = dispatch();
  if (last) yield last;
}
