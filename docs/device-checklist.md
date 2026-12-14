# Device checklist

Each row is typed **Simulated** or **Hardware**, and the two kinds never vouch for each other.

- **Simulated** rows were proven without physical glasses: in CI, on the iOS Simulator with Meta's Mock Device Kit, or in host-app tests that use fakes. They are filled in with their evidence.
- **Hardware** rows need a physical iPhone and Ray-Ban Meta Wayfarer glasses, set up as in [setup.md](setup.md) steps 6–8. They start blank. A Hardware row passes only when it was observed on the real device.

This repository is public. In the Evidence column, record the date, app build, iOS version, glasses firmware and a link to a log or video. Do not record personal names, private hostnames, tokens or keys.

## Simulated (pre-filled)

| # | Type | What is proven | Evidence | Result |
| --- | --- | --- | --- | --- |
| 1 | Simulated | **Protocol v1, core session and bridge.** The capture gate drops audio, frames and sensors before start and after stop. The bridge returns HTTP 401 for a missing, wrong or query-string token. A `--mock` session runs a full turn. Logs carry metadata only. | [CI run 49224876867](https://github.com/codepressdev/glasses-live/actions/runs/49224876867): 133 vitest tests, lint, typecheck, build and the CLI smoke test | ✅ Pass |
| 2 | Simulated | **Every model lane against faked provider streams.** Realtime: `OpenAIRealtimeDriver` and `GeminiLiveDriver`. Composed: Claude (`AnthropicVisionAdapter`), Gemini (`GeminiVisionAdapter`), the OpenAI-compatible adapter, and the backend turn-stream adapter. The OpenAI-compatible adapter is tested through OpenRouter, and its OpenAI and Grok presets are checked. GLM and MiniMax use the same adapter through presets, with no test of their own. Covers streaming, clause TTS, tool round-trips and barge-in truncation. | Same CI run 49224876867 (core driver tests) | ✅ Pass |
| 3 | Simulated | **Three device profiles × both lanes, end to end.** `glasses`, `audio-only` and `sensor-tool` on the Realtime and composed lanes. The audio pin holds a multi-turn conversation with zero `[camera paused]` notes. The robot answers from fresh telemetry and runs `dock_device` on the device. | [CI run 49228655615](https://github.com/codepressdev/glasses-live/actions/runs/49228655615): 22/22 mock replay runs, 12 deterministic fixtures, 161 vitest tests | ✅ Pass |
| 4 | Simulated | **Fresh frames, barge-in and teardown.** Answers follow the scene in view. With `--freeze-frames` the run fails as intended (`0 passed, 2 failed`), and no stale frame is sent. `playback.flush` arrives 20 ms after the user speaks. `stop` and `phone-drop` through the real bridge tear down in 5–11 ms with 0 leaked sockets. | Same CI run 49228655615 | ✅ Pass |
| 5 | Simulated | **Meta glasses module, stub build.** Conformance with `@glasses-live/core` inside a real `LiveDeviceSession`, Swift and TypeScript unit tests, and an Expo host app built with zero Meta toolkit symbols and a byte-identical `Info.plist` and entitlements. | [CI run 49240843688](https://github.com/codepressdev/glasses-live/actions/runs/49240843688): core conformance, stub tests and stub host-app jobs | ✅ Pass |
| 6 | Simulated | **Meta glasses module, toolkit build, on the iOS Simulator with Meta's Mock Device Kit.** HEVC camera frames decoded with VideoToolbox into JPEGs of at most 768 px. WAV audio injected through the mic path. 7 sensor keys. `read_glasses_status` works. Folding the hinges tears the session down in 275 ms. | Same CI run 49240843688: toolkit unit tests and the Debug host-app self-test | ✅ Pass |
| 7 | Simulated | **CodePress Mobile host (internal `glasses` build, with fakes).** Covers Settings → Connected devices with the Ray-Ban Meta and protocol-v1 remote adapters. A Jest suite of 20 tests covers a composed Claude turn, hinge close under 1 s, the misrouted-audio banner, a remote device's `hello` capabilities and bearer token, a sensor-only device (no images, no speech), barge-in under 100 ms, minted Realtime sessions, and Stop under 1 s with a hung device and zero files written. Web tests cover the Connected devices row. The store and OTA fingerprints are unchanged without `CODEPRESS_MOBILE_GLASSES=1`. | The host app's CI and pre-merge QA. Native screens were not rendered on a Simulator there. | ✅ Pass (fakes only) |

## Hardware (iPhone + Ray-Ban Meta Wayfarer)

Run these in order on one build. Write ✅, ❌ or ⚠️ in Result, and note any measured number.

| # | Type | What to check (pass criteria) | Evidence | Result |
| --- | --- | --- | --- | --- |
| 8 | Hardware | **Pair and register.** With Developer Mode on, the internal build registers with the Meta AI app and comes back. Camera access is granted. **Settings → Connected devices** shows the glasses with audio in, audio out, camera and sensors. Nothing streams before Start. | | |
| 9 | Hardware | **Realtime lane on the glasses (OpenAI Realtime or Gemini Live).** The mic and speaker route through the glasses over HFP, with no misrouted-audio banner. A spoken question gets a spoken answer through the glasses speakers. Record the time from the end of speech to the first reply audio. | | |
| 10 | Hardware | **Composed Claude turn with the camera.** Ask about an object in view and get a correct answer. Change the scene and ask again: the answer follows. While talking, the "What gets sent" counter shows the last frame at most 1.5 s old. | | |
| 11 | Hardware | **Barge-in.** Talk over a long reply. Playback stops almost at once, with no stale audio afterwards. The transcript marks the reply as interrupted and keeps only what was heard. The follow-up question is answered. | | |
| 12 | Hardware | **Stop and privacy.** Each way of stopping ends the session in under 1 s and leaves no streaming badge or pill: the Stop button, folding the hinges, and taking the glasses off. The glasses' capture LED goes off. The app's container holds no saved audio or image files afterwards. | | |
