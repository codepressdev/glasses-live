#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonLogger } from "./log.js";
import { configuredProviders, PROVIDERS } from "./providers.js";
import { createBridgeServer, SESSION_PATH } from "./server.js";

export const DEFAULT_ENV_FILE = "glasses-live.env";

const HELP = `glasses-live-bridge — protocol-v1 WebSocket bridge for live devices

Usage:
  glasses-live-bridge [--port 8787] [--host 127.0.0.1] [--env-file glasses-live.env] [--mock]
  glasses-live-bridge init [--force] [--env-file glasses-live.env]

Commands:
  init           Write an env file with a fresh random bearer token (mode 0600).

Options:
  --mock         No provider keys needed: scripted STT, model and TTS.
  --port <n>     Listen port (env GLASSES_LIVE_PORT, default 8787).
  --host <addr>  Listen address (env GLASSES_LIVE_HOST, default 127.0.0.1).
                 Use a LAN or Tailscale address to reach devices on your network.
  --env-file <p> Load settings from this file if it exists (default ${DEFAULT_ENV_FILE}).
  --log-level    debug | info | warn | error (default info).

Environment:
  GLASSES_LIVE_TOKEN       Bearer token devices must send (Authorization header only).
  GLASSES_LIVE_PROVIDER    ${PROVIDERS.join(" | ")}
  GLASSES_LIVE_MODEL       Model id override.   GLASSES_LIVE_LANE  realtime | composed | auto
  GLASSES_LIVE_VOICE       Voice name for realtime / TTS.
  OPENAI_API_KEY  GEMINI_API_KEY (or GOOGLE_API_KEY)  ANTHROPIC_API_KEY  XAI_API_KEY  OPENROUTER_API_KEY
  OPENAI_COMPATIBLE_BASE_URL / _API_KEY / _MODEL / _LABEL   any other OpenAI-compatible API
  GLASSES_LIVE_STT  openai | http | mock     GLASSES_LIVE_STT_URL / _STT_TOKEN for http
  GLASSES_LIVE_TTS  openai | none | mock

Endpoints:
  GET /healthz        liveness, no auth
  GET ${SESSION_PATH}     WebSocket upgrade, Authorization: Bearer <token>
`;

export function envTemplate(token: string): string {
  return [
    "# glasses-live bridge settings. Keep this file private (it is git-ignored).",
    `GLASSES_LIVE_TOKEN=${token}`,
    "GLASSES_LIVE_HOST=127.0.0.1",
    "GLASSES_LIVE_PORT=8787",
    "# GLASSES_LIVE_PROVIDER=anthropic",
    "# GLASSES_LIVE_MODEL=",
    "# OPENAI_API_KEY=",
    "# ANTHROPIC_API_KEY=",
    "# GEMINI_API_KEY=",
    "# XAI_API_KEY=",
    "# OPENROUTER_API_KEY=",
    "",
  ].join("\n");
}

interface Args {
  command: "serve" | "init" | "help";
  mock: boolean;
  force: boolean;
  port?: number;
  host?: string;
  envFile: string;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { command: "serve", mock: false, force: false, envFile: DEFAULT_ENV_FILE, logLevel: "info" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "init":
        args.command = "init";
        break;
      case "-h":
      case "--help":
      case "help":
        args.command = "help";
        break;
      case "--mock":
        args.mock = true;
        break;
      case "--force":
        args.force = true;
        break;
      case "--port":
        args.port = Number(next());
        break;
      case "--host":
        args.host = next();
        break;
      case "--env-file":
        args.envFile = next();
        break;
      case "--log-level":
        args.logLevel = next() as Args["logLevel"];
        break;
      default:
        throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${HELP}`);
    process.exit(2);
  }
  if (args.command === "help") {
    process.stdout.write(HELP);
    return;
  }
  const envPath = resolve(args.envFile);
  if (args.command === "init") {
    if (existsSync(envPath) && !args.force) {
      process.stderr.write(`${args.envFile} already exists; pass --force to replace it.\n`);
      process.exit(1);
    }
    writeFileSync(envPath, envTemplate(randomBytes(32).toString("base64url")), { mode: 0o600 });
    process.stdout.write(`Wrote ${args.envFile} with a new bearer token. Add a provider key, then run glasses-live-bridge.\n`);
    return;
  }
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  const env = process.env;
  let token = env.GLASSES_LIVE_TOKEN;
  if (!token && args.mock) {
    token = randomBytes(24).toString("base64url");
    process.stdout.write(`Mock mode: temporary bearer token for this run:\n  ${token}\n`);
  }
  if (!token) {
    process.stderr.write("GLASSES_LIVE_TOKEN is not set. Run `glasses-live-bridge init` first.\n");
    process.exit(1);
  }
  if (!args.mock && configuredProviders(env).length === 0) {
    process.stderr.write("No provider key is configured. Set one (see --help) or use --mock.\n");
    process.exit(1);
  }
  const logger = createJsonLogger({ level: args.logLevel });
  const bridge = createBridgeServer({ token, env, mock: args.mock, logger });
  const address = await bridge.listen(args.port ?? Number(env.GLASSES_LIVE_PORT ?? 8787), args.host ?? env.GLASSES_LIVE_HOST ?? "127.0.0.1");
  process.stdout.write(`glasses-live bridge on ws://${address.address}:${address.port}${SESSION_PATH}${args.mock ? " (mock)" : ""}\n`);
  const shutdown = () => {
    void bridge.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) void main();
