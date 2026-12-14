import type { ResponseLike, WebSocketLike } from "../src/index.js";

export function tone(ms: number, amplitude = 8000, rate = 16_000, freq = 300): Int16Array {
  const n = Math.round((ms * rate) / 1000);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / rate));
  return out;
}

export function silence(ms: number, rate = 16_000): Int16Array {
  return new Int16Array(Math.round((ms * rate) / 1000));
}

export function jpeg(size = 100, marker = 0): Uint8Array {
  const b = new Uint8Array(size);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = marker;
  return b;
}

/** In-memory WebSocket that records what was sent. */
export class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  binaryType?: string;
  sent: Array<string | Uint8Array | ArrayBuffer> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  peer: FakeWebSocket | null = null;
  closed = false;

  constructor(
    readonly url = "ws://fake",
    readonly init: { protocols?: string[]; headers?: Record<string, string> } = {},
  ) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(data);
    this.peer?.onmessage?.({ data: typeof data === "string" ? data : data instanceof Uint8Array ? data.slice().buffer : data });
  }

  close(code = 1000): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
    if (this.peer && !this.peer.closed) this.peer.close(code);
  }

  receive(data: unknown): void {
    this.onmessage?.({ data: typeof data === "string" || data instanceof Uint8Array || data instanceof ArrayBuffer ? data : JSON.stringify(data) });
  }

  json(): Array<Record<string, unknown>> {
    return this.sent.filter((d): d is string => typeof d === "string").map((d) => JSON.parse(d) as Record<string, unknown>);
  }

  ofType(type: string): Array<Record<string, unknown>> {
    return this.json().filter((m) => m.type === type);
  }
}

/** Two connected sockets, both open. */
export function socketPair(): [FakeWebSocket, FakeWebSocket] {
  const a = new FakeWebSocket();
  const b = new FakeWebSocket();
  a.peer = b;
  b.peer = a;
  a.readyState = 1;
  b.readyState = 1;
  return [a, b];
}

/** A streaming HTTP response whose chunks the test pushes by hand. */
export function controlledResponse(): { response: ResponseLike; push(text: string): void; end(): void; error(err: unknown): void } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const enc = new TextEncoder();
  return {
    response: { ok: true, status: 200, body, text: async () => "" },
    push: (text) => controller.enqueue(enc.encode(text)),
    end: () => controller.close(),
    error: (err) => controller.error(err),
  };
}

export function sseResponse(events: Array<string | Record<string, unknown>>, opts: { named?: boolean } = {}): ResponseLike {
  const text = events
    .map((e) => {
      if (typeof e === "string") return `data: ${e}\n\n`;
      const name = opts.named && typeof e.type === "string" ? `event: ${e.type}\n` : "";
      return `${name}data: ${JSON.stringify(e)}\n\n`;
    })
    .join("");
  const bytes = new TextEncoder().encode(text);
  // Split into awkward chunks to exercise the parser.
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.subarray(i, i + 7));
      c.close();
    },
  });
  return { ok: true, status: 200, body, text: async () => text };
}

export async function until(cond: () => boolean, label = "condition", timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}
