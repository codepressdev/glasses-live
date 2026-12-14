/**
 * Minimal WebSocket surface shared by browsers, React Native, Node's global
 * WebSocket and the `ws` package. Drivers accept a factory so hosts can add
 * headers (Node) or use platform sockets (React Native).
 */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface WebSocketOpenOptions {
  protocols?: string[];
  headers?: Record<string, string>;
}

export type WebSocketFactory = (url: string, options: WebSocketOpenOptions) => WebSocketLike;

export const WS_OPEN = 1;

type GlobalWebSocketCtor = new (url: string, protocols?: string | string[], options?: unknown) => WebSocketLike;

/**
 * Uses the platform WebSocket. React Native honours `headers` in the third
 * argument; browsers ignore it (use subprotocol or ephemeral-token auth there).
 */
export const defaultWebSocketFactory: WebSocketFactory = (url, options) => {
  const Ctor = (globalThis as { WebSocket?: GlobalWebSocketCtor }).WebSocket;
  if (!Ctor) throw new Error("No global WebSocket; pass a webSocketFactory");
  const socket = options.headers
    ? new Ctor(url, options.protocols ?? [], { headers: options.headers })
    : new Ctor(url, options.protocols);
  socket.binaryType = "arraybuffer";
  return socket;
};

export function waitForOpen(socket: WebSocketLike, signal?: AbortSignal): Promise<void> {
  if (socket.readyState === WS_OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const prevOpen = socket.onopen;
    const prevError = socket.onerror;
    const prevClose = socket.onclose;
    const restore = () => {
      socket.onopen = prevOpen;
      socket.onerror = prevError;
      socket.onclose = prevClose;
    };
    socket.onopen = (e) => {
      restore();
      prevOpen?.(e);
      resolve();
    };
    socket.onerror = (e) => {
      restore();
      prevError?.(e);
      reject(new Error("WebSocket failed to open"));
    };
    socket.onclose = (e) => {
      restore();
      prevClose?.(e);
      reject(new Error(`WebSocket closed before opening (${e.code ?? "?"})`));
    };
    signal?.addEventListener("abort", () => {
      restore();
      reject(new Error("aborted"));
    });
  });
}

/** Normalise a message event payload to text or bytes. */
export async function messageData(data: unknown): Promise<string | Uint8Array> {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) {
    const parts = data.filter((d): d is Uint8Array => d instanceof Uint8Array);
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
  const blob = data as { arrayBuffer?: () => Promise<ArrayBuffer> };
  if (blob && typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  return String(data);
}
