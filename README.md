# glasses-live

Have hands-free conversations with **any multimodal AI model** through **any live device**: Ray-Ban Meta glasses, audio-only wearables, cameras, sensor rigs or robots.

- **Every model.** Two lanes cover every provider. Lane A uses native speech-to-speech models. Lane B composes speech-to-text, a vision LLM and text-to-speech for every other model.
- **Every device.** A device implements one small `LiveDeviceAdapter` interface, or speaks [protocol v1](docs/protocol.md) over a WebSocket. Either way, it gets every model, barge-in and tools with no runtime changes.
- **Private by default.** Nothing is captured before an explicit start, and no raw audio or image is written to disk. Live `disclosure` counters show exactly what left the device.

**Guides:** [Setup](docs/setup.md) · [Adding a device](docs/adding-a-device.md) · [Device checklist](docs/device-checklist.md) · [Protocol v1](docs/protocol.md) · [Licensing](docs/licensing.md)

## How it works

```
 device: LiveDeviceAdapter or protocol v1        LiveDeviceSession (@glasses-live/core)
┌───────────────────────────────┐                ┌──────────────────────────────────────┐
│ glasses · audio pin · camera  │  mic (16 kHz)  │ capture gate · local VAD · barge-in  │
│ sensor rig · robot            │──────────────▶ │ fresh frames (≤ 1.5 s, never > 2 s)  │
│                               │  JPEG frames   │ sensor snapshot · tool router        │
│ capabilities:                 │──────────────▶ │ disclosure counters                  │
│ audioIn · audioOut · videoIn  │ sensor.update  │ ┌ Lane A: Realtime ───────────────┐  │
│ sensorIn · deviceTools        │──────────────▶ │ │ OpenAI Realtime · Gemini Live   │  │
│                               │                │ └─────────────────────────────────┘  │
│                               │  reply 24 kHz  │ ┌ Lane B: Composed ───────────────┐  │
│                               │◀────────────── │ │ VAD → STT + JPEG + sensors →    │  │
│                               │  tool calls    │ │ vision LLM → clause TTS         │  │
│                               │◀────────────── │ └─────────────────────────────────┘  │
└───────────────────────────────┘                └──────────────────────────────────────┘
```

### Two model lanes

| Lane | Pipeline | Providers |
| --- | --- | --- |
| **A: Native Realtime** | Audio and frames stream to one speech-to-speech model. The model handles turn-taking. The host still flushes playback locally on barge-in. | OpenAI Realtime (`OpenAIRealtimeDriver`), Gemini Live (`GeminiLiveDriver`) |
| **B: Composed** | Local VAD ends the turn. STT transcribes the clip. The transcript, the freshest JPEG (if any) and the sensor snapshot go to a streaming vision LLM. TTS speaks each clause as soon as it is complete. | Anthropic Claude, Google Gemini, OpenAI, xAI Grok, OpenRouter, GLM, MiniMax, and any other OpenAI-compatible API (`ComposedTurnDriver`) |

Barge-in works the same way in both lanes. When the user starts speaking over a reply, the host sends `playback.flush`, interrupts the model at the position actually played, and keeps only the heard prefix in history. The model sees one tool namespace: `device__<name>` for actions on the device and `app__<name>` for host or app tools.

### `LiveDeviceAdapter`

A device declares what it can do, and the session adapts to it:

| Capability | Effect |
| --- | --- |
| `audioIn` | Mic audio at any sample rate. The session resamples it to 16 kHz and runs VAD on it. |
| `audioOut` | Reply audio is pushed to the device as 24 kHz PCM16. Without it, replies arrive as `transcript` text only and no TTS runs. |
| `videoIn` | JPEG frames. A frame is attached only while fresh. Without it, the model is never told "camera paused". |
| `sensorIn` | `sensor.update` telemetry, sent to the model as a JSON snapshot with each turn. |
| `deviceTools` | On-device actions the model can call as `device__<name>`. |

The adapter has about ten small methods: `connect`, `disconnect`, `startSession`, `stopSession`, `pushAudio`, `flushAudio`, `onAudioFrame`, `onVideoFrame`, `onSensorUpdate`, `onEvent` and the optional tool methods. [docs/adding-a-device.md](docs/adding-a-device.md) has a typechecked template.

## Packages

| Package | What it is |
| --- | --- |
| [`@glasses-live/protocol`](packages/protocol) | Protocol v1 types, JSON and binary codecs, and golden fixtures. |
| [`@glasses-live/core`](packages/core) | The portable runtime, with no Node built-ins, so it also runs in React Native and browsers. It holds `LiveDeviceAdapter`, `LiveDeviceSession`, `BridgeRemoteDeviceAdapter`, `MemoryDeviceAdapter`, the capture and freshness policy, VAD, the resampler, the tool router, and the Realtime and composed drivers. |
| [`@glasses-live/bridge`](packages/bridge) | A standalone WebSocket server and CLI (`glasses-live-bridge`). Devices connect to `GET /v1/session` with a bearer token, and the bridge routes them to the configured provider. `--mock` needs no keys. |
| [`@glasses-live/replay`](packages/replay) | Hardware-free end-to-end replays. Scripted `glasses`, `audio-only` and `sensor-tool` devices run against mock or real Realtime and composed lanes. |
| [`@glasses-live/expo-meta-glasses`](packages/expo-meta-glasses) | An Expo iOS module that exposes Ray-Ban Meta glasses as a `LiveDeviceAdapter` through Meta's Wearables Device Access Toolkit. It compiles to a stub with no Meta code unless the toolkit flag is set. It installs separately, outside the root workspace, and has its own iOS CI. |
| [`examples/adding-a-device`](examples/adding-a-device) | The typechecked examples from the device guide: a minimal adapter and a protocol-v1 WebSocket device. |

## Privacy guarantees

- **User-initiated capture.** Adapters must not capture before `startSession()`. The session also drops any audio, frame or sensor update that arrives before `start()` or after `stop()`. The bridge does the same for remote devices until `session.start`.
- **A visible streaming indicator.** The session emits `state` and coalesced `disclosure` counters (frames, image bytes, audio seconds, sensor updates and TTS characters sent, plus the age of the last frame). A host app shows them while a session is live. CodePress Mobile shows a floating streaming pill and a live screen with these counters.
- **Zero raw media persisted.** Neither the core, the bridge, the replays nor the Meta glasses module writes audio or images to disk. Frames are decoded and encoded in memory. Bridge logs are JSON metadata only, with no audio, images, transcripts, tool arguments or keys.
- **Fresh frames only.** A frame older than 2 s is never sent to a model. The model gets `[camera paused]` instead, once per stale stretch.
- **Keys stay on the host.** Devices never send provider keys. Phones should use a backend: ephemeral Realtime tokens, `SseTurnEndpointAdapter` and `HttpCallbackStt`.

## Status: Simulated vs Hardware

Everything below has been proven in simulation, in CI. Nothing has been verified yet on a physical iPhone with Ray-Ban Meta glasses. [docs/device-checklist.md](docs/device-checklist.md) records the evidence row by row and has blank Hardware rows for that run.

| Area | Simulated | Hardware |
| --- | --- | --- |
| Protocol v1, core session, bridge (`--mock`) | ✅ Unit and integration tests | Not yet run |
| Realtime lane and composed lane, all three device profiles | ✅ 22/22 mock replay runs | Not yet run |
| Barge-in, stale-camera policy, stop and phone-drop teardown | ✅ Deterministic replays | Not yet run |
| Meta glasses module (stub and toolkit builds) | ✅ iOS Simulator with Meta's Mock Device Kit | Not yet run on Ray-Ban Meta glasses |
| CodePress Mobile host (Settings → Connected devices) | ✅ Host-app Jest and web tests | Not yet run on an iPhone |

## Quick start

Needs Node.js 22 or later and pnpm 10 or later (`corepack enable` on Node 22–24, or `npm install -g pnpm`). No keys or hardware are needed.

```sh
git clone https://github.com/codepressdev/glasses-live.git && cd glasses-live
pnpm install --frozen-lockfile && pnpm build

node packages/bridge/dist/cli.js init     # writes ./glasses-live.env with a random token (mode 0600, git-ignored)
node packages/bridge/dist/cli.js --mock   # terminal 1: mock STT, model and TTS on ws://127.0.0.1:8787/v1/session
pnpm example:device                       # terminal 2: a protocol-v1 device holds one spoken turn
pnpm replay all                           # every scenario × glasses, audio-only, sensor-tool × both lanes
```

To use real models, add a provider key to `glasses-live.env` and drop `--mock`. [docs/setup.md](docs/setup.md) covers every provider, LAN and Tailscale devices, the Meta glasses, and troubleshooting.

## Embedding the core

```ts
import { AnthropicVisionAdapter, ComposedTurnDriver, LiveDeviceSession, OpenAISpeechTts, OpenAITranscribeStt } from "@glasses-live/core";

const session = new LiveDeviceSession({
  adapter: myDeviceAdapter, // any LiveDeviceAdapter
  driver: new ComposedTurnDriver({
    stt: new OpenAITranscribeStt({ apiKey }),
    llm: new AnthropicVisionAdapter({ apiKey: anthropicKey }),
    tts: new OpenAISpeechTts({ apiKey }),
  }),
  hostTools: [{ name: "lookup", description: "Look something up", execute: async (args) => ({}) }],
});
session.onEvent((message) => render(message)); // state, transcript, pipeline.stage, disclosure, …
await session.connect();
await session.start();
```

On a phone, keep provider keys on a backend. Use `ephemeralKey` / `ephemeralToken` for the Realtime drivers, and `SseTurnEndpointAdapter` and `HttpCallbackStt` for the composed lane.

## Development

```sh
pnpm install
pnpm check          # lint, typecheck, doc-example sync, tests, build
pnpm replay all     # mock models; pnpm replay:live calls real models with simulated input (needs keys)
```

The code blocks in [docs/adding-a-device.md](docs/adding-a-device.md) are generated from `examples/adding-a-device/src`. Edit the `.ts` files, then run `pnpm docs:examples`. CI fails if the two drift apart.

## License

[MIT](LICENSE). See [docs/licensing.md](docs/licensing.md) for third-party terms (Meta Wearables, model providers).
