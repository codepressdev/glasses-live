# Setup

This guide goes from a fresh clone to a live conversation. Steps 1–3 need no keys and no hardware, so run them first: they prove your checkout works before any device or account gets involved.

| Goal | Steps |
| --- | --- |
| Try the whole loop with mock models and simulated devices | [1](#1-clone-install-build) → [2](#2-run-the-mock-bridge-and-a-device) → [3](#3-replay-every-device-profile) |
| Use real models from the standalone OSS bridge | 1 → [4](#4-use-real-models) |
| Connect a robot, camera or other device on your LAN or Tailscale | 1 → 4 → [5](#5-connect-a-lan-or-tailscale-device) |
| Use Ray-Ban Meta glasses | [6](#6-meta-wearables-developer-center-and-developer-mode), then [7](#7-ray-ban-meta-in-your-own-expo-app-oss) (your own app) or [8](#8-ray-ban-meta-in-codepress-mobile-internal-build) (CodePress Mobile) |

Something not working? See [Troubleshooting](#troubleshooting).

## Prerequisites

| For | You need |
| --- | --- |
| Steps 1–5 | Node.js 22 or later, git, and pnpm 10 or later. On Node 22–24, `corepack enable` provides pnpm. Newer Node releases no longer bundle corepack, so use `npm install -g pnpm` there. Either way, pnpm switches itself to the version pinned in `package.json` (10.14.0). macOS, Linux and Windows (WSL) all work. |
| Step 4 | An API key for at least one provider (see the table in step 4). |
| Step 5 | A device or script that speaks [protocol v1](protocol.md), and a network path to it: the same LAN, or both machines on one Tailscale tailnet. |
| Steps 6–8 | A Mac with Xcode (Meta lists Xcode 26.4 or later), an iPhone on iOS 17.2 or later, Ray-Ban Meta glasses (Gen 1 or Gen 2) paired in the Meta AI app, and a Meta Wearables Developer Center account. Step 8 also needs an Expo account with access to the CodePress Mobile EAS project. |

## 1. Clone, install, build

```sh
git clone https://github.com/codepressdev/glasses-live.git
cd glasses-live
corepack enable                 # once per machine (Node 22–24); on newer Node: npm install -g pnpm
pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` compiles `protocol`, `core`, `bridge`, `replay` and the examples into each package's `dist/`. The Meta glasses module (`packages/expo-meta-glasses`) is not part of the root workspace, so this install stays fast on Linux and needs no Xcode.

Optional: `pnpm check` runs lint, typecheck, the doc-example sync check, every test and the build, the same as CI.

## 2. Run the mock bridge and a device

Run every command from the repository root.

```sh
node packages/bridge/dist/cli.js init
```

This writes `./glasses-live.env` with a random 256-bit bearer token (file mode 0600). The file is git-ignored. Then start the bridge in mock mode. It needs no provider keys: STT, the model and TTS are all scripted.

```sh
node packages/bridge/dist/cli.js --mock
# {"ts":"…","level":"info","event":"bridge.listening","host":"127.0.0.1","port":8787,"providers":"mock"}
# glasses-live bridge on ws://127.0.0.1:8787/v1/session (mock)
```

In a second terminal, still in the repository root, run the example protocol-v1 device. It reads the token from `./glasses-live.env`, says hello as a robot with a mic, a speaker, a battery sensor and one tool, streams 1.8 s of synthetic audio in real time, and waits for the spoken reply:

```sh
pnpm example:device
```

You should see:

```
connected to 127.0.0.1:8787
→ hello
← state ready (provider mock, lane composed)
→ session.start
← state starting (provider mock, lane composed)
← state listening (provider mock, lane composed)
→ sensor.update
→ mic: 0.3 s silence, 0.6 s speech, 0.9 s silence (real time)
← state thinking (provider mock, lane composed)
← transcript user: Mock transcript 1.
← state speaking (provider mock, lane composed)
← transcript assistant: This is the mock bridge. I have no camera view. I also received your sensor readings. Everything is working.
← state listening (provider mock, lane composed)
→ session.stop
← state stopped (provider mock, lane composed)
speaker audio received: … bytes
OK: the device got a spoken reply.
```

The bridge terminal shows JSON log lines with metadata only, such as `session.started`. Transcripts, audio and the token never appear there. `curl http://127.0.0.1:8787/healthz` returns `{"ok":true,"protocol":1,"sessions":0}`. Stop the bridge with Ctrl-C.

The device's source is [`examples/adding-a-device/src/protocol-device.ts`](../examples/adding-a-device/src/protocol-device.ts), and [adding-a-device.md](adding-a-device.md) walks through it.

## 3. Replay every device profile

`@glasses-live/replay` drives a real `LiveDeviceSession` with scripted devices and synthetic camera frames, voice-like audio and telemetry. It covers three device profiles: `glasses` (mic, speaker, camera), `audio-only` (mic, speaker) and `sensor-tool` (mic, speaker, telemetry and a `dock_device` tool). Each profile runs on both model lanes. The `stop` and `phone-drop` scenarios start the real bridge on localhost.

```sh
pnpm replay all                                                        # 22 runs: every scenario × profile × lane
pnpm replay scene-change --device-profile glasses
pnpm replay non-glasses-devices --device-profile audio-only
pnpm replay non-glasses-devices --device-profile sensor-tool
pnpm replay stop                                                       # all three profiles through the real bridge
```

`pnpm replay` rebuilds the workspace first. Each run prints one line, and every summary should end with `0 failed`:

```
✅ pass  non-glasses-devices · sensor-tool · composed · mock  [SIMULATED input / mock model]  …
22 passed, 0 failed, 0 could not verify
```

Add `--report out.md` for a Markdown report. [packages/replay](../packages/replay) explains every scenario and check.

## 4. Use real models

Add one or more keys to `glasses-live.env`, then start the bridge without `--mock`:

```sh
node packages/bridge/dist/cli.js            # binds 127.0.0.1:8787; see step 5 for other machines
```

The bridge only offers providers it has keys for. Devices never send keys.

| Provider | Lane | `GLASSES_LIVE_PROVIDER` | Keys in `glasses-live.env` | Default model |
| --- | --- | --- | --- | --- |
| OpenAI Realtime | A | `openai-realtime` | `OPENAI_API_KEY` | `gpt-realtime` |
| Gemini Live | A | `gemini-live` | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | `gemini-2.5-flash-native-audio-preview-09-2025` |
| Anthropic Claude | B | `anthropic` | `ANTHROPIC_API_KEY` + speech (below) | `claude-sonnet-5-5` |
| Google Gemini | B | `gemini` | `GEMINI_API_KEY` + speech | `gemini-2.5-flash` |
| OpenAI | B | `openai` | `OPENAI_API_KEY` (covers speech too) | `gpt-5.1` |
| xAI Grok | B | `xai` | `XAI_API_KEY` + speech | `grok-4` |
| OpenRouter | B | `openrouter` | `OPENROUTER_API_KEY` + speech | `openrouter/auto` |
| GLM, MiniMax or any OpenAI-compatible API | B | `openai-compatible` | `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_MODEL` + speech | none: set the model |

**Speech for Lane B.** Composed providers need speech-to-text. By default STT and TTS use OpenAI (`gpt-4o-mini-transcribe` and `gpt-4o-mini-tts`), so the simplest setup adds `OPENAI_API_KEY` next to the provider's key. Alternatives:

- `GLASSES_LIVE_STT=http` with `GLASSES_LIVE_STT_URL` (and an optional `GLASSES_LIVE_STT_TOKEN`) posts each utterance to your own transcription endpoint.
- `GLASSES_LIVE_TTS=none` returns replies as text only, which suits devices without a speaker.

**Examples.**

```sh
# Claude with OpenAI speech
ANTHROPIC_API_KEY=…
OPENAI_API_KEY=…
GLASSES_LIVE_PROVIDER=anthropic

# GLM through its OpenAI-compatible API
OPENAI_COMPATIBLE_BASE_URL=https://open.bigmodel.cn/api/paas/v4
OPENAI_COMPATIBLE_API_KEY=…
OPENAI_COMPATIBLE_MODEL=glm-4.5v
OPENAI_COMPATIBLE_LABEL=glm
OPENAI_API_KEY=…                      # speech
GLASSES_LIVE_PROVIDER=openai-compatible

# MiniMax: same as GLM with
OPENAI_COMPATIBLE_BASE_URL=https://api.minimax.io/v1
OPENAI_COMPATIBLE_MODEL=MiniMax-M1
OPENAI_COMPATIBLE_LABEL=minimax
```

**Choosing per session.** `GLASSES_LIVE_MODEL`, `GLASSES_LIVE_LANE` (`realtime`, `composed` or `auto`) and `GLASSES_LIVE_VOICE` set the defaults. A device can ask for a configured provider, model or lane in its `hello.preferences`. With `lane: "composed"`, `openai-realtime` becomes `openai` and `gemini-live` becomes `gemini`, and `lane: "realtime"` does the reverse. Try it with the example device:

```sh
pnpm example:device --provider anthropic
pnpm example:device --provider gemini --lane realtime
```

The example device sends a tone, not words, so a real model will hear no speech and may not reply. Use a real device, or let `pnpm replay:live` synthesise spoken questions with OpenAI TTS. `replay:live` runs `scene-change` and `non-glasses-devices` against OpenAI, Anthropic and Gemini on both lanes. Rows whose key is missing are reported as **Could not verify**.

Run `node packages/bridge/dist/cli.js --help` for every option and variable.

## 5. Connect a LAN or Tailscale device

Protocol v1 names roles, not transports, so either side can dial.

**The device dials the bridge.** This suits robots, cameras and Raspberry Pi rigs.

1. Start the bridge on an address the device can reach:
   ```sh
   node packages/bridge/dist/cli.js --host 0.0.0.0        # every interface on your LAN
   node packages/bridge/dist/cli.js --host 100.x.y.z      # only your Tailscale address (tailscale ip -4)
   ```
   You can also set `GLASSES_LIVE_HOST` and `GLASSES_LIVE_PORT` in `glasses-live.env`.
2. Copy `GLASSES_LIVE_TOKEN` to the device through a secure channel.
3. On the device, check reachability with `curl http://<bridge-address>:8787/healthz`. Then open `ws://<bridge-address>:8787/v1/session` with the header `Authorization: Bearer <token>`. A token in the URL query is refused with HTTP 401.
4. To try it from another machine with this repository, run:
   `GLASSES_LIVE_TOKEN=<token> pnpm example:device --url ws://<bridge-address>:8787/v1/session`

**The host app dials the device.** A phone app can connect to a robot on the LAN or tailnet with `BridgeRemoteDeviceAdapter` from `@glasses-live/core`, using `url` and `token`. The device runs the WebSocket server. It must check the bearer token the same way and send `hello` first. In CodePress Mobile, this is the remote (protocol v1) device under **Settings → Connected devices**.

**Security.** The bridge speaks plain `ws://`. On a shared or untrusted network, use Tailscale (traffic is encrypted end to end by WireGuard), or put the bridge behind a TLS reverse proxy and use `wss://`. Do not expose port 8787 to the internet. Rotate the token with `node packages/bridge/dist/cli.js init --force`.

**Clocks.** Frame timestamps (`capturedAtMs`) are compared with the host's clock. Keep both machines on NTP. Otherwise fresh frames can look stale, and the model is told `[camera paused]`.

## 6. Meta Wearables Developer Center and Developer Mode

Third-party apps reach Ray-Ban Meta glasses only through Meta's Wearables Device Access Toolkit, which is in developer preview. These steps follow Meta's public documentation at [wearables.developer.meta.com](https://wearables.developer.meta.com/docs/develop/). Meta changes them from time to time, and its pages win where they differ from this summary.

1. **Create an account and an organization.** Sign in to the [Wearables Developer Center](https://wearables.developer.meta.com/), accept the Acceptable Use Policy, and create or join an organization.
2. **Verify.** Since December 9, 2026, Developer Mode needs a verified account. Choose business verification for a company (legal business details and official documents; up to 10 test accounts) or identity verification for an individual (a government photo ID and a live selfie; one test account). Everyone involved must be 18 or older. See [Verification](https://wearables.developer.meta.com/docs/develop/verification/).
3. **Designate a test account.** In the Developer Center, go to **Team → Members** and add the personal Meta account that is signed in to the Meta AI app on your test iPhone.
4. **Create a project.** Note its application ID for the Expo config plugin's `metaAppId` option. When the option is omitted, the plugin writes `0`.
5. **Update the software.** Bring the Meta AI app and the glasses firmware up to the versions Meta lists for toolkit 1.1. The glasses version is in the Meta AI app under **Devices → ⚙ → General → About → Version**.
6. **Turn on Developer Mode.** With the glasses connected, open the Meta AI app signed in as the test account. Go to **Settings → App Info**, tap the app version number five times, turn on **Developer Mode**, and confirm with **Enable**.
7. **Register your app once.** The first time your app connects, it hands off to the Meta AI app for confirmation and comes back through its URL scheme. Camera access asks for a second confirmation (Allow once or Allow always). In Developer Mode, only one third-party app stays registered at a time, so registering another app unregisters the previous one. Registered apps appear under **App connections → Developer mode apps**.

Toolkit use is subject to Meta's [Wearables Developer Terms](https://wearables.developer.meta.com/terms). See [licensing.md](licensing.md).

## 7. Ray-Ban Meta in your own Expo app (OSS)

`@glasses-live/expo-meta-glasses` turns the glasses into a `LiveDeviceAdapter`. Pass that adapter to a `LiveDeviceSession` from `@glasses-live/core` with any driver from step 4. By default the module compiles a stub with no Meta code. The toolkit is linked only when `GLASSES_DAT_ENABLED=1` is set at `expo prebuild` and `pod install` time.

1. Build the module from this repository. It installs on its own, outside the root workspace:
   ```sh
   cd packages/expo-meta-glasses
   pnpm install --ignore-workspace && pnpm build
   ```
2. In your Expo app (a development build, not Expo Go), add the module and the core from your checkout, for example with `file:` dependencies. Then add the config plugin:
   ```json
   { "expo": { "scheme": "myapp", "plugins": [["@glasses-live/expo-meta-glasses", { "teamId": "<your Apple team ID>", "metaAppId": "<application ID or 0>" }]] } }
   ```
3. Build and run on the iPhone with the toolkit enabled:
   ```sh
   GLASSES_DAT_ENABLED=1 npx expo prebuild --clean
   GLASSES_DAT_ENABLED=1 npx expo run:ios --device
   ```
   The podspec downloads Meta's binary frameworks at the pinned version into `ios/vendor/`, which is never committed. Set `GLASSES_DAT_MOCK_DEVICE=0` to leave out Meta's Mock Device Kit for distribution builds.
4. In the app, call `register()` on first run. Then create the adapter with `createMetaWearablesDeviceAdapter()`, and start a session only from a user action. The module's [README](../packages/expo-meta-glasses/README.md) documents the session behaviour, sensor keys, device tools, and the Simulator path using the Mock Device Kit.

On a phone, keep provider keys off the device: mint ephemeral Realtime sessions on a backend, and use `SseTurnEndpointAdapter` for composed turns ([protocol.md](protocol.md#turn-stream-endpoint-composed-lane-through-a-backend)). Or point the app at your bridge as a remote device.

## 8. Ray-Ban Meta in CodePress Mobile (internal build)

CodePress Mobile hosts the same runtime, with `MetaWearablesAdapter` and `BridgeRemoteDeviceAdapter` in its device registry. The Meta toolkit is compiled only into an internal build. App Store builds and over-the-air (OTA) updates keep the same runtime fingerprint, and their users install nothing new. These steps need access to the CodePress Mobile source and its EAS project.

1. Complete step 6 with the Meta account you will use on the test iPhone.
2. Build the internal glasses variant. The flag must be set for the build itself, and the `glasses` EAS profile sets it:
   ```sh
   eas build --profile glasses --platform ios
   ```
   For a local development build, set `CODEPRESS_MOBILE_GLASSES=1` in the shell before `expo prebuild` / `expo run:ios`. Without the flag, the app config, Info.plist, entitlements and native modules are identical to the store build, so the OTA fingerprint does not change.
3. Install the build on the test iPhone through internal distribution. Open **Settings → Connected devices** and choose **Ray-Ban Meta**. The first time, the app hands off to the Meta AI app to register, then to confirm camera access.
4. Pick a model and a voice. **Realtime voice** models use Lane A. **Claude, GPT and Gemini turns** use Lane B through the CodePress `/v1/live-devices/*` routes, with Cloud TTS or the on-device iOS voice. Tap **Start**. A red **Streaming** badge, the "What gets sent" counters and a floating pill stay visible until you tap **Stop**. Folding the glasses also stops the session.
5. To use a LAN or Tailscale device instead, choose the remote (protocol v1) device and enter its `ws://` URL and bearer token, as in step 5.

**Billing and keys.** OpenAI Realtime and Gemini Live, and the composed providers that CodePress does not price (Gemini, Grok, GLM and MiniMax), use your organization's own provider keys (BYOK). Add them in your organization's settings. Composed turns on Anthropic, OpenAI and OpenRouter work with platform billing and need no key of your own. A model that cannot run is shown disabled with the reason.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `GLASSES_LIVE_TOKEN is not set` | Run `node packages/bridge/dist/cli.js init` in the directory you start the bridge from, or pass `--env-file`. `--mock` without an env file prints a temporary token instead. |
| `No provider key is configured` | Add a key from the step 4 table, or use `--mock`. A composed provider counts only when speech is configured too (`OPENAI_API_KEY`, or `GLASSES_LIVE_STT=http` with a URL). |
| The device gets HTTP 401 | The token is wrong or missing, the header is not exactly `Authorization: Bearer <token>`, or a credential-looking query parameter is present. |
| `error provider_unavailable` (socket closed with code 4403) | The device's `hello.preferences.provider` has no keys on this bridge. Drop the preference or add the key. |
| Socket closed with code 4400 (`no_hello`) | The device must send `hello` within 10 s of connecting. |
| `bad_binary` errors | Mic audio must be `0x01` followed by PCM16 little-endian, 16 kHz mono, with an even byte count. Frames are `0x02`, a big-endian uint64 `capturedAtMs`, then JPEG bytes. |
| The bridge never replies to speech | Stream continuously, silence included. The VAD needs speech about 12 dB above the noise floor (and above −38 dBFS) and about 0.6 s of quiet to end the turn; an utterance is cut off after 15 s. Check that `session.start` was sent and `state listening` was received. |
| Text replies but no audio | The device declared `audioOut: false`, `GLASSES_LIVE_TTS=none` is set, or there is no `OPENAI_API_KEY` for TTS. |
| The model keeps saying the camera is paused | Frames older than 2 s are never sent. Send frames at least every 1.5 s while the user talks, and sync the device clock with NTP. |
| Another machine cannot connect | The bridge binds `127.0.0.1` by default. Use `--host` (step 5), and check the firewall and your Tailscale ACLs. |
| `pnpm replay:live` shows "Could not verify" | That provider's key is not in the environment, or the provider has no such lane (Claude has no Realtime API). This is expected. |
| `corepack: command not found` | Node 25 and later no longer bundle corepack. Run `npm install -g pnpm` instead. pnpm then uses the version pinned in `package.json`. |
| `pnpm install` fails or the scripts misbehave | Check `node -v` (22 or later) and `pnpm -v` (10 or later). |
| `listen EADDRINUSE … 8787`, or the example device gets HTTP 404 | Another program already uses port 8787. Set `GLASSES_LIVE_PORT=8790` (any free port) in `glasses-live.env`. The bridge and `pnpm example:device` both read it. |
| Glasses: `isAvailable()` is `false` | The stub was built. Set `GLASSES_DAT_ENABLED=1` (or `CODEPRESS_MOBILE_GLASSES=1`) before `expo prebuild` and `pod install`, and rebuild with `--clean`. Expo Go never loads the module. |
| Glasses: registration or camera permission fails | Developer Mode must be on, and the Meta AI app must be signed in with the designated test account. Only one Developer Mode app can be registered at a time. Update the Meta AI app and the glasses firmware. |
| Glasses: `audio_not_on_glasses` / misrouted-audio banner | iOS routed audio to the phone. Reconnect the glasses in iOS Bluetooth settings, make sure they are worn and unfolded, and start again. The adapter waits 2 s for the hands-free (HFP) link before checking the route. |
| Glasses: the session stops by itself | The hinges were closed, the glasses were taken off, or Meta's stream ended. The adapter reports this as a device stop request. |
| CodePress Mobile: a model is disabled | It needs your organization's own key (Realtime, Gemini, Grok, GLM or MiniMax), or the organization's billing or usage cap blocks it. The reason is shown next to the model. |
