# Adding a device

A new wearable SDK, audio accessory, camera or robot daemon joins glasses-live in one of two ways:

| | Implement `LiveDeviceAdapter` | Speak protocol v1 over WebSocket |
| --- | --- | --- |
| Runs | in the host's process: an Expo or React Native app, a browser, Node | anywhere: firmware, a Python daemon, a Raspberry Pi, another machine on the LAN or tailnet |
| Language | TypeScript, or a native module whose JS side matches the interface | any language with a WebSocket client or server |
| You write | one class (about 100 lines) | hello, start/stop, binary audio and frames, and tool replies |
| Host side | `new LiveDeviceSession({ adapter })` | `@glasses-live/bridge`, or `BridgeRemoteDeviceAdapter` in an app |

Either way the runtime does not change. The device inherits:

- **every model**: Lane A (OpenAI Realtime, Gemini Live) and Lane B (Claude, Gemini, OpenAI, Grok, OpenRouter, GLM, MiniMax and any OpenAI-compatible API, with STT and clause-chunked TTS);
- **local VAD and barge-in**: the host flushes reply audio within about 20–30 ms of the user speaking, and cuts the model's history to what was actually heard;
- **the capture and freshness policy**: nothing is used before an explicit start, frames are sent only while fresh (≤ 1.5 s, never > 2 s), at most 4 images stay in history, and sensors arrive as a JSON snapshot per turn;
- **tools**: the device's tools appear to the model as `device__<name>`. The host's app tools (in CodePress Mobile, the CodePress App tools) appear as `app__<name>`. Every call has a 15 s timeout;
- **disclosure counters** for a visible streaming indicator.

The code below is copied from [`examples/adding-a-device/src`](../examples/adding-a-device/src). `pnpm typecheck` checks it against `@glasses-live/core`, `pnpm test` runs it, and CI fails if this page drifts from the files. To change an example, edit the `.ts` file and run `pnpm docs:examples`.

## Option 1: implement `LiveDeviceAdapter`

### The contract

| Member | Rule |
| --- | --- |
| `id`, `kind`, `label` | `kind` is `glasses`, `audio`, `camera`, `robot`, `sensor`, `phone`, `desktop` (a computer whose screen is the video and whose input is the device tools) or `other`. It shows in disclosure and logs. |
| `capabilities` | Declare honestly. `audioIn`, `audioOut`, `videoIn` and `sensorIn` switch whole pipeline stages on or off. List `deviceTools` here too. |
| `connect()` / `disconnect()` | Link up and tear down. Emit `connected` and `disconnected` through `onEvent`. Connecting must not start capture. |
| `startSession()` | **The only place capture may begin.** The session calls it after an explicit user action. Anything the adapter emits before the session is live is dropped, so send sensor values from change callbacks or a timer, not once at start. |
| `stopSession()` | Stop the mic, camera and playback immediately. |
| `onAudioFrame` | PCM16 mono at any sample rate. The session resamples to 16 kHz. Emit small chunks (10–40 ms) continuously, silence included, so VAD can end turns. |
| `onVideoFrame` | JPEG bytes with `capturedAtMs` in Unix epoch milliseconds. About 768 px on the long side at 1–2 fps is plenty. |
| `onSensorUpdate` | `{ key, capturedAtMs, ttlMs?, data }`. The host keeps the latest value per key (at most 16 keys, 16 KB in total). |
| `pushAudio(chunk)` | Reply audio: PCM16 mono, normally 24 kHz, tagged with its response `seq`. |
| `flushAudio(info?)` | Drop queued and playing audio **now**. This is barge-in. |
| `onEvent` | `connected`, `disconnected`, `session.start.requested` / `session.stop.requested` (a button or a hinge), `playback.progress` (for exact barge-in truncation), `interrupt` and `error`. |
| `listDeviceTools` / `invokeDeviceTool` | Run the tool on the device and resolve with a JSON-serialisable result. Throw to report failure. |
| `notify(message)` | Optional. Receives session state, transcripts and disclosure for on-device UI such as LEDs or a display. |

### Minimal adapter

An audio-only pin with a battery sensor and one device tool. `PinSdk` stands in for your vendor SDK, native module or driver. The adapter only translates between it and the contract.

<!-- example:start examples/adding-a-device/src/minimal-adapter.ts -->
```ts
import {
  Emitter,
  type AudioChunk,
  type AudioFrame,
  type DeviceCapabilities,
  type DeviceToolContext,
  type DeviceToolSpec,
  type LiveDeviceAdapter,
  type LiveDeviceEvent,
  type SensorUpdate,
  type Unsubscribe,
} from "@glasses-live/core";

/**
 * Whatever your device's SDK, native module or driver gives you.
 * Replace this with the real thing; the adapter below only translates.
 */
export interface PinSdk {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  startMic(onPcm: (pcm: Int16Array, sampleRate: number) => void): void;
  stopMic(): void;
  play(pcm: Int16Array, sampleRate: number): void;
  stopPlayback(): void;
  readBatteryPercent(): Promise<number>;
  onBatteryChange(listener: (percent: number) => void): () => void;
  onLinkLost(listener: (reason: string) => void): () => void;
}

const READ_BATTERY: DeviceToolSpec = {
  name: "read_battery",
  description: "Read the pin's battery level in percent.",
  parameters: { type: "object", properties: {} },
};

/** An audio-only wearable pin: mic, speaker, a battery sensor and one device tool. */
export class ExamplePinAdapter implements LiveDeviceAdapter {
  readonly id = "example-pin";
  readonly kind = "audio" as const;
  readonly label = "Example audio pin";
  readonly capabilities: DeviceCapabilities = {
    audioIn: true,
    audioOut: true,
    videoIn: false,
    sensorIn: true,
    deviceTools: [READ_BATTERY],
  };

  private readonly audio = new Emitter<AudioFrame>();
  private readonly sensors = new Emitter<SensorUpdate>();
  private readonly events = new Emitter<LiveDeviceEvent>();
  private stopLinkWatch: (() => void) | null = null;
  private stopBatteryWatch: (() => void) | null = null;

  constructor(private readonly sdk: PinSdk) {}

  async connect(): Promise<void> {
    await this.sdk.connect();
    this.stopLinkWatch = this.sdk.onLinkLost((reason) => this.events.emit({ type: "disconnected", reason }));
    this.events.emit({ type: "connected" });
  }

  async disconnect(): Promise<void> {
    await this.stopSession();
    this.stopLinkWatch?.();
    await this.sdk.disconnect();
    this.events.emit({ type: "disconnected" });
  }

  /** Capture starts here and nowhere else. */
  async startSession(): Promise<void> {
    this.sdk.startMic((pcm, sampleRate) => this.audio.emit({ pcm, sampleRate, capturedAtMs: Date.now() }));
    this.stopBatteryWatch = this.sdk.onBatteryChange((percent) =>
      this.sensors.emit({ key: "battery", capturedAtMs: Date.now(), ttlMs: 60_000, data: { percent } }),
    );
  }

  async stopSession(): Promise<void> {
    this.stopBatteryWatch?.();
    this.stopBatteryWatch = null;
    this.sdk.stopMic();
    this.sdk.stopPlayback();
  }

  pushAudio(chunk: AudioChunk): void {
    this.sdk.play(chunk.pcm, chunk.sampleRate);
  }

  flushAudio(): void {
    this.sdk.stopPlayback();
  }

  onAudioFrame(listener: (frame: AudioFrame) => void): Unsubscribe {
    return this.audio.on(listener);
  }

  onSensorUpdate(listener: (update: SensorUpdate) => void): Unsubscribe {
    return this.sensors.on(listener);
  }

  onEvent(listener: (event: LiveDeviceEvent) => void): Unsubscribe {
    return this.events.on(listener);
  }

  listDeviceTools(): DeviceToolSpec[] {
    return [READ_BATTERY];
  }

  async invokeDeviceTool(name: string, _args: Record<string, unknown>, _context: DeviceToolContext): Promise<unknown> {
    if (name === "read_battery") return { percent: await this.sdk.readBatteryPercent() };
    throw new Error(`unknown device tool ${name}`);
  }
}
```
<!-- example:end -->

### Run it with any model

Choosing a model is the host's job, not the adapter's. The same adapter works with a Realtime driver or a composed driver, and app tools are added beside the device's tools.

<!-- example:start examples/adding-a-device/src/use-adapter.ts -->
```ts
import {
  AnthropicVisionAdapter,
  ComposedTurnDriver,
  LiveDeviceSession,
  OpenAIRealtimeDriver,
  OpenAISpeechTts,
  OpenAITranscribeStt,
  type HostTool,
  type ModelDriver,
} from "@glasses-live/core";
import { ExamplePinAdapter, type PinSdk } from "./minimal-adapter.js";

/** Lane A: one native speech-to-speech model. */
export function realtimeDriver(openaiKey: string): ModelDriver {
  return new OpenAIRealtimeDriver({ apiKey: openaiKey });
}

/** Lane B: VAD → STT → vision LLM → clause-chunked TTS. Swap the `llm` for any provider. */
export function composedDriver(keys: { openai: string; anthropic: string }): ModelDriver {
  return new ComposedTurnDriver({
    stt: new OpenAITranscribeStt({ apiKey: keys.openai }),
    llm: new AnthropicVisionAdapter({ apiKey: keys.anthropic }),
    tts: new OpenAISpeechTts({ apiKey: keys.openai }),
  });
}

/** App tools are offered to the model as `app__<name>`, next to the device's `device__<name>` tools. */
const appTools: HostTool[] = [
  {
    name: "add_note",
    description: "Save a short note for the user.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (args) => ({ saved: typeof args.text === "string" }),
  },
];

/** The adapter is all a new device needs: VAD, barge-in, frames, tools and disclosure come from the session. */
export async function startPinSession(sdk: PinSdk, driver: ModelDriver): Promise<LiveDeviceSession> {
  const session = new LiveDeviceSession({ adapter: new ExamplePinAdapter(sdk), driver, hostTools: appTools });
  session.onEvent((message) => {
    if (message.type === "transcript" && message.final) console.log(`${message.role}: ${message.text}`);
  });
  await session.connect();
  await session.start(); // only after an explicit user action
  return session;
}
```
<!-- example:end -->

### Variations

- **Camera.** Set `videoIn: true` and implement `onVideoFrame`. Emit `{ jpeg, capturedAtMs, width, height }`. The session decides which frames are fresh enough to send. Do not buffer old frames.
- **Robot or sensor rig.** Set `sensorIn: true`, emit `onSensorUpdate` with short `ttlMs` values for fast-changing readings, and expose actions such as `dock_device` as `deviceTools`. A device without `audioOut` gets replies as `transcript` text through `notify`.
- **Native module (Expo, React Native).** Keep the module's JS side plain data (`Int16Array`, `Uint8Array`, numbers), and match the interface structurally, so the package does not need to import `@glasses-live/core`. `@glasses-live/expo-meta-glasses` does this. Its `pnpm test:core-conformance` typechecks it against `packages/core` and runs it inside a real `LiveDeviceSession`.
- **Exact barge-in.** If the speaker can report what it has actually played, emit `{ type: "playback.progress", seq, playedMs }`. Otherwise the session estimates the position from wall time.

## Option 2: speak protocol v1 over WebSocket

A device that is not TypeScript, or that lives on another machine, speaks [protocol v1](protocol.md):

1. Open `ws://<bridge>:8787/v1/session` with `Authorization: Bearer <token>`. Never put the token in the URL.
2. Send `hello` with `protocol: 1`, your `device` descriptor and its `capabilities` (including `deviceTools`), and optional `preferences` (`provider`, `model`, `lane`, `voice`, `language`). The bridge answers with `state ready`.
3. Send `session.start` after a user action. The host confirms with `state listening`. The host may also start the session itself.
4. Stream binary frames: `0x01` + PCM16LE 16 kHz mono for the mic, and `0x02` + big-endian uint64 `capturedAtMs` + JPEG for the camera. Send JSON `sensor.update` for telemetry.
5. Play binary `0x11` frames (big-endian uint32 `seq` + PCM16LE 24 kHz). On `playback.flush`, drop that response's audio at once.
6. Answer each `device.tool_call` with a `device.tool_result` (`callId`, `ok`, `result` or `error`) within 15 s.
7. Send `session.stop` when the user stops. The host confirms with `state stopped`.

This is the complete example device that `pnpm example:device` runs in [setup step 2](setup.md#2-run-the-mock-bridge-and-a-device). It uses only `@glasses-live/protocol` for the codecs and `ws` for the socket:

<!-- example:start examples/adding-a-device/src/protocol-device.ts -->
```ts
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
```
<!-- example:end -->

Porting it to another language? Test against the golden messages in [`packages/protocol/fixtures/v1.json`](../packages/protocol/fixtures/v1.json), and remember three rules: header integers are big-endian, PCM samples are little-endian, and unknown fields must be ignored.

**The host dials instead.** When the device should be the server, as with a robot on the LAN or tailnet that a phone connects to, run a WebSocket server on the device that checks the bearer token and speaks the same messages. The app connects with `new BridgeRemoteDeviceAdapter({ url, token })` and uses it like any other adapter.

## Test without hardware

- **Unit level.** `MemoryDeviceAdapter` from `@glasses-live/core` is an in-process device you drive from code. [`examples/adding-a-device/test/examples.test.ts`](../examples/adding-a-device/test/examples.test.ts) runs the minimal adapter above through a composed turn, with a device tool call, sensor context and reply audio, and runs the protocol-v1 device against the bridge in `--mock` mode.
- **End to end.** Add a profile to `packages/replay/src/profiles.ts` and a scenario YAML, then `pnpm replay <scenario> --device-profile <yours>`. [packages/replay](../packages/replay) covers the format.
- **Against a bridge.** `node packages/bridge/dist/cli.js --mock` answers any protocol-v1 device with scripted STT, model and TTS. The reply says how many fresh frames and whether sensor readings arrived.

Then add Hardware rows for your device to a copy of the [device checklist](device-checklist.md).
