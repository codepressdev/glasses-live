#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  decodeBinary,
  decodeHostMessage,
  encodeMessage,
  encodeMicAudio,
  MIC_SAMPLE_RATE,
  PROTOCOL_VERSION,
  type DeviceMessage,
  type HostMessage,
  type SessionPreferences,
} from "@glasses-live/protocol";

export interface ExampleDeviceOptions {
  /** For example ws://127.0.0.1:8787/v1/session, or a LAN / Tailscale address. */
  url: string;
  token: string;
  preferences?: SessionPreferences;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export interface ExampleDeviceResult {
  provider?: string;
  lane?: string;
  userText: string;
  assistantText: string;
  speakerBytes: number;
  toolCalls: string[];
}

/** 20 ms of PCM16LE at 16 kHz: a 300 Hz tone stands in for speech, zeros for silence. */
function micChunk(voiced: boolean, index: number): Uint8Array {
  const samples = MIC_SAMPLE_RATE / 50;
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  if (!voiced) return bytes;
  for (let i = 0; i < samples; i++) {
    const t = (index * samples + i) / MIC_SAMPLE_RATE;
    view.setInt16(i * 2, Math.round(8000 * Math.sin(2 * Math.PI * 300 * t)), true);
  }
  return bytes;
}

/**
 * A complete protocol-v1 device in one function: hello → session.start →
 * sensor.update + mic audio → reply → device tool results → session.stop.
 */
export function runExampleDevice(options: ExampleDeviceOptions): Promise<ExampleDeviceResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const result: ExampleDeviceResult = { userText: "", assistantText: "", speakerBytes: 0, toolCalls: [] };
  const ws = new WebSocket(options.url, { headers: { Authorization: `Bearer ${options.token}` } });
  const send = (message: DeviceMessage) => {
    ws.send(encodeMessage(message));
    log(`→ ${message.type}`);
  };

  const streamUtterance = async () => {
    send({ type: "sensor.update", key: "battery", capturedAtMs: Date.now(), ttlMs: 60_000, data: { percent: 81 } });
    log("→ mic: 0.3 s silence, 0.6 s speech, 0.9 s silence (real time)");
    const plan = [...Array(15).fill(false), ...Array(30).fill(true), ...Array(45).fill(false)] as boolean[];
    for (const [i, voiced] of plan.entries()) {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(encodeMicAudio(micChunk(voiced, i)));
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`no reply within ${options.timeoutMs ?? 20_000} ms`));
    }, options.timeoutMs ?? 20_000);
    let streaming = false;

    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`bridge refused the connection: HTTP ${res.statusCode}`));
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on("open", () => {
      log(`connected to ${new URL(options.url).host}`);
      send({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        device: {
          id: "example-robot",
          kind: "robot",
          name: "Example protocol-v1 device",
          capabilities: {
            audioIn: true,
            audioOut: true,
            videoIn: false,
            sensorIn: true,
            deviceTools: [{ name: "blink_led", description: "Blink the status light", parameters: { type: "object", properties: {} } }],
          },
        },
        ...(options.preferences ? { preferences: options.preferences } : {}),
      });
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const packet = decodeBinary(new Uint8Array(data as Buffer));
        if (packet.ok && packet.message.kind === "speaker") result.speakerBytes += packet.message.pcm.length;
        return;
      }
      const decoded = decodeHostMessage(String(data));
      if (!decoded.ok) return log(`! ignored message: ${decoded.error}`);
      const message: HostMessage = decoded.message;
      switch (message.type) {
        case "state":
          log(`← state ${message.state}${message.provider ? ` (provider ${message.provider}, lane ${message.lane})` : ""}`);
          if (message.provider) result.provider = message.provider;
          if (message.lane) result.lane = message.lane;
          if (message.state === "ready") send({ type: "session.start" });
          if (message.state === "listening" && !streaming) {
            streaming = true;
            void streamUtterance();
          }
          if (message.state === "stopped" && streaming) {
            clearTimeout(timer);
            ws.close();
            log(`speaker audio received: ${result.speakerBytes} bytes`);
            resolve(result);
          }
          break;
        case "transcript":
          if (!message.final) break;
          log(`← transcript ${message.role}: ${message.text}`);
          if (message.role === "user") result.userText = message.text;
          else {
            result.assistantText = message.text;
            setTimeout(() => send({ type: "session.stop" }), 300);
          }
          break;
        case "device.tool_call":
          result.toolCalls.push(message.name);
          send({ type: "device.tool_result", callId: message.callId, ok: true, result: { blinked: true } });
          break;
        case "error":
          log(`← error ${message.code}: ${message.message}`);
          if (message.fatal) {
            clearTimeout(timer);
            ws.close();
            reject(new Error(message.code));
          }
          break;
        default:
          break;
      }
    });
  });
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv: string[]): Promise<void> {
  const envFile = argValue(argv, "--env-file") ?? "glasses-live.env";
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const url = argValue(argv, "--url") ?? `ws://127.0.0.1:${process.env.GLASSES_LIVE_PORT ?? 8787}/v1/session`;
  const token = process.env.GLASSES_LIVE_TOKEN;
  if (!token) {
    console.error(`GLASSES_LIVE_TOKEN is not set: export it or put it in ${envFile}.`);
    process.exit(1);
  }
  const provider = argValue(argv, "--provider");
  const lane = argValue(argv, "--lane") as SessionPreferences["lane"] | undefined;
  const preferences: SessionPreferences = { ...(provider ? { provider } : {}), ...(lane ? { lane } : {}) };
  const result = await runExampleDevice({ url, token, preferences });
  console.log(result.assistantText ? "OK: the device got a spoken reply." : "FAILED: no reply.");
  process.exit(result.assistantText ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((err: Error) => {
    console.error(`FAILED: ${err.message}`);
    process.exit(1);
  });
}
