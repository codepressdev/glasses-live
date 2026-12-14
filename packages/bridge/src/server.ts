import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  BridgeRemoteDeviceAdapter,
  errorKind,
  LiveDeviceSession,
  PROTOCOL_VERSION,
  silentLogger,
  type HostTool,
  type Logger,
  type WebSocketFactory,
  type WebSocketLike,
} from "@glasses-live/core";
import { WebSocket, WebSocketServer } from "ws";
import { checkBearer } from "./auth.js";
import { configuredProviders, createDriver, resolveProvider, type DriverDeps, type Env } from "./providers.js";

export interface BridgeServerOptions {
  token: string;
  env?: Env;
  mock?: boolean;
  logger?: Logger;
  maxSessions?: number;
  /** Max size of one WebSocket message. */
  maxPayloadBytes?: number;
  helloTimeoutMs?: number;
  hostTools?: HostTool[];
  instructions?: string;
  /** Overrides for outbound provider connections (tests). */
  deps?: DriverDeps;
  /** Observe sessions as they are created (tests, embedding). */
  onSession?: (session: LiveDeviceSession, adapter: BridgeRemoteDeviceAdapter) => void;
}

export interface BridgeServer {
  readonly server: Server;
  listen(port: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
  readonly activeSessions: number;
}

export const SESSION_PATH = "/v1/session";

/** Outbound WebSocket factory for provider connections (adds auth headers, which browsers cannot). */
export const nodeWebSocketFactory: WebSocketFactory = (url, options) => {
  const socket = new WebSocket(url, options.protocols ?? [], options.headers ? { headers: options.headers } : {});
  socket.binaryType = "arraybuffer";
  return socket as unknown as WebSocketLike;
};

function reject(socket: Duplex, status: number, text: string, extra = ""): void {
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n${extra}\r\n${text}`,
  );
  socket.destroy();
}

export function createBridgeServer(options: BridgeServerOptions): BridgeServer {
  if (!options.token || options.token.length < 16) throw new Error("Bridge token must be at least 16 characters");
  const env = options.env ?? {};
  const logger = options.logger ?? silentLogger;
  const deps: DriverDeps = { webSocketFactory: nodeWebSocketFactory, ...options.deps };
  const wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayloadBytes ?? 2 * 1024 * 1024 });
  const sessions = new Set<LiveDeviceSession>();
  let connections = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://bridge.local").pathname;
    if (req.method === "GET" && path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION, sessions: connections }));
      return;
    }
    if (path === SESSION_PATH) {
      const auth = checkBearer(req, options.token);
      if (!auth.ok) {
        logger.warn("http.unauthorized", { reason: auth.reason });
        res.writeHead(401, { "content-type": "text/plain", "www-authenticate": "Bearer" });
        res.end("Unauthorized");
        return;
      }
      res.writeHead(426, { "content-type": "text/plain", upgrade: "websocket" });
      res.end("Upgrade Required");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found");
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://bridge.local").pathname;
    if (req.method !== "GET" || path !== SESSION_PATH) return reject(socket, 404, "Not Found");
    const auth = checkBearer(req, options.token);
    if (!auth.ok) {
      logger.warn("ws.unauthorized", { reason: auth.reason });
      return reject(socket, 401, "Unauthorized", "WWW-Authenticate: Bearer\r\n");
    }
    if (connections >= (options.maxSessions ?? 4)) return reject(socket, 503, "Service Unavailable");
    wss.handleUpgrade(req, socket, head, (ws) => {
      connections++;
      ws.once("close", () => connections--);
      void handleConnection(ws as unknown as WebSocketLike & WebSocket);
    });
  });

  async function handleConnection(ws: WebSocketLike & WebSocket): Promise<void> {
    const adapter = new BridgeRemoteDeviceAdapter({
      socket: ws,
      logger,
      helloTimeoutMs: options.helloTimeoutMs ?? 10_000,
    });
    try {
      await adapter.connect();
    } catch {
      logger.warn("ws.no_hello");
      ws.send(JSON.stringify({ type: "error", code: "no_hello", message: "Send hello first", fatal: true }));
      ws.close(4400, "no hello");
      return;
    }
    let session: LiveDeviceSession;
    try {
      const resolved = resolveProvider(env, adapter.preferences, options.mock);
      const driver = createDriver(env, resolved, adapter.capabilities, deps);
      session = new LiveDeviceSession({
        adapter,
        driver,
        logger,
        hostTools: options.hostTools ?? [],
        ...(options.instructions ? { instructions: options.instructions } : {}),
        ...((adapter.preferences?.voice ?? env.GLASSES_LIVE_VOICE) ? { voice: adapter.preferences?.voice ?? env.GLASSES_LIVE_VOICE } : {}),
        ...(adapter.preferences?.language ? { language: adapter.preferences.language } : {}),
      });
    } catch (err) {
      logger.warn("ws.provider_unavailable", { error: errorKind(err) });
      const message = err instanceof Error && err.name === "ProviderConfigError" ? err.message : "No model provider available";
      ws.send(JSON.stringify({ type: "error", code: "provider_unavailable", message, fatal: true }));
      ws.close(4403, "provider unavailable");
      return;
    }
    sessions.add(session);
    options.onSession?.(session, adapter);
    logger.info("ws.ready", {
      deviceKind: adapter.kind,
      provider: session.driver.provider,
      lane: session.driver.lane,
      audioIn: adapter.capabilities.audioIn,
      videoIn: adapter.capabilities.videoIn,
      sensorIn: adapter.capabilities.sensorIn,
    });
    adapter.notify({
      type: "state",
      state: "ready",
      lane: session.driver.lane,
      provider: session.driver.provider,
      model: session.driver.model,
    });
    ws.on("close", () => {
      sessions.delete(session);
      void session.dispose();
      logger.info("ws.closed", { dropped: adapter.dropped.audio + adapter.dropped.frames + adapter.dropped.sensors });
    });
  }

  return {
    server,
    get activeSessions() {
      return connections;
    },
    listen(port, host = "127.0.0.1") {
      return new Promise((resolve, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          const address = server.address() as AddressInfo;
          logger.info("bridge.listening", {
            host: address.address,
            port: address.port,
            providers: configuredProviders(env, options.mock).join(","),
          });
          resolve(address);
        });
      });
    },
    async close() {
      await Promise.allSettled([...sessions].map((s) => s.dispose()));
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
