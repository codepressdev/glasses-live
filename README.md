# glasses-live

Have hands-free conversations with **any multimodal AI model** through **any live device**: smart glasses, audio-only wearables, cameras, sensor rigs or robots.

- **Every model.** Lane A uses native realtime audio where a provider offers it (OpenAI Realtime, Gemini Live). Lane B covers everything else (Anthropic Claude, Google Gemini, OpenAI GPT, xAI Grok, OpenRouter, any OpenAI-compatible API) with an automatic pipeline: local VAD → speech-to-text + fresh camera frame + sensor state → streaming vision LLM → text-to-speech that starts on the first clause.
- **Every device.** One small `LiveDeviceAdapter` interface declares what a device can do (`audioIn`, `audioOut`, `videoIn`, `sensorIn`, `deviceTools`). In-process native adapters and remote devices speaking [protocol v1](docs/protocol.md) share the same conversation loop.
- **Private by default.** Nothing is captured before an explicit start. Camera frames older than 2 s are never sent. Nothing is written to disk. Logs hold metadata only. Live `disclosure` counters show exactly what left the device.

## Packages

| Package | What it is |
| --- | --- |
| [`@glasses-live/protocol`](packages/protocol) | Protocol v1 types, JSON and binary codecs, golden fixtures. |
| [`@glasses-live/core`](packages/core) | Portable runtime (no Node built-ins, so it runs in React Native and browsers too): `LiveDeviceSession`, `BridgeRemoteDeviceAdapter`, capture and freshness policy, VAD, resampler, tool router, and the Realtime and composed model drivers. |
| [`@glasses-live/bridge`](packages/bridge) | Standalone WebSocket server and CLI. Devices connect to `GET /v1/session` with a bearer token, and the bridge routes them to the configured provider. |
| [`@glasses-live/replay`](packages/replay) | Hardware-free end-to-end replays: scripted glasses, audio-only and sensor/tool devices against mock or real Realtime and composed lanes (`pnpm replay <scenario>`). |

## Quick start (bridge)

```sh
pnpm install && pnpm build
cd packages/bridge
node dist/cli.js init              # writes glasses-live.env with a random token (mode 0600)
# add a provider key to glasses-live.env, e.g. OPENAI_API_KEY=… or ANTHROPIC_API_KEY=… (+ OPENAI_API_KEY for STT/TTS)
node dist/cli.js --host 0.0.0.0     # or: node dist/cli.js --mock   (no keys needed)
```

A device then opens `ws://<host>:8787/v1/session` with `Authorization: Bearer <token>`. It sends `hello` with its capabilities and then `session.start`, and streams 16 kHz PCM audio (`0x01`) and JPEG frames (`0x02`). See [docs/protocol.md](docs/protocol.md).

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
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

Replay the runtime end to end without hardware: `pnpm replay all` (mock models) or `pnpm replay:live` (real models with simulated input; needs provider keys). See [packages/replay](packages/replay).

## License

[MIT](LICENSE). See [docs/licensing.md](docs/licensing.md) for third-party terms (Meta Wearables, model providers).
