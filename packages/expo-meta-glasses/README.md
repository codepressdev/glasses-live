# @glasses-live/expo-meta-glasses

An Expo native module (iOS) that turns Meta AI glasses into a `LiveDeviceAdapter`:
the glasses' microphone and speakers over Bluetooth hands-free (HFP) with echo
cancellation, the glasses camera as small JPEG frames, battery / hinge / wear /
thermal telemetry, and two on-device tools a model can call.

It wraps Meta's [Wearables Device Access Toolkit](https://github.com/meta/meta-wearables-dat-ios)
1.1.x. **By default it compiles a stub with no Meta code at all**, so apps can
depend on it without shipping the toolkit.

```ts
import { createMetaWearablesDeviceAdapter } from "@glasses-live/expo-meta-glasses";

const glasses = createMetaWearablesDeviceAdapter();
glasses.capabilities;
// { audioIn: true, audioOut: true, videoIn: true, sensorIn: true,
//   deviceTools: [read_glasses_status, capture_latest_frame_info] }

if (glasses.isAvailable()) {
  // Typically handed to `new LiveDeviceSession({ adapter: glasses, driver })`
  // from @glasses-live/core, which does all of the below for you.
  await glasses.connect();
  glasses.onAudioFrame((f) => {/* { pcm: Int16Array, sampleRate: 16000, capturedAtMs, seq } */});
  glasses.onVideoFrame((f) => {/* { jpeg, width, height, capturedAtMs }: ≤ 768 px, ≤ 2 fps */});
  glasses.onSensorUpdate((u) => {/* { key, capturedAtMs, ttlMs?, data } */});
  glasses.onEvent((e) => {/* connected, disconnected, session.stop.requested, playback.progress, error */});
  glasses.onGlassesEvent((e) => {/* every native notice: state, started, audio_not_on_glasses, hinges_closed, ... */});
  await glasses.startSession();
  glasses.pushAudio({ pcm: replyPcm16At24kHz, sampleRate: 24000, seq: responseSeq });
  glasses.flushAudio({ seq: responseSeq, reason: "barge_in" });
}
```

The adapter implements `LiveDeviceAdapter` from `@glasses-live/core`. The
types are mirrored field for field in `src/types.ts`, so this package has no
dependency on the core packages; `pnpm test:core-conformance` (run in CI)
type-checks it against `packages/core` and runs it inside the real
`LiveDeviceSession`: capture gating, reply playback, barge-in with exact
`playedMs`, hinge-close stop, and both device tools.

How the glasses map onto the contract:

- `session.stop.requested` is emitted when the glasses end the session on
  their own (hinges closed, stream ended), never for a stop the host asked for.
- `audio_not_on_glasses` and native failures are reported as
  `{ type: "error", code, message }`.
- `playback.progress` reports, per response `seq`, the reply audio actually
  rendered to the glasses (polled every 50 ms while audio is queued, plus a
  final value on flush).
- `invokeDeviceTool` resolves with the tool's result and rejects on failure.

## Build modes

| | Default (stub) | `GLASSES_DAT_ENABLED=1` or `CODEPRESS_MOBILE_GLASSES=1` |
|---|---|---|
| External frameworks linked | none | `MWDATCore`, `MWDATCamera` (+ `MWDATMockDevice`, see below) |
| Swift compiled | bridge + `ios/Core/Shared` only | everything, with `-D GLASSES_DAT_ENABLED` |
| `isAvailable()` | `false` | `true` |
| Info.plist / entitlements | untouched | config plugin adds toolkit keys |
| iOS deployment target | 15.1 | 17.2 (the toolkit's minimum) |

The flag is read when `pod install` (and `expo prebuild`, for the config plugin) runs.
In toolkit mode the podspec downloads the toolkit's binary frameworks from
Meta's repository at the pinned 1.1.1 commit into `ios/vendor/` (never
committed). Set `GLASSES_DAT_MOCK_DEVICE=0` to leave out the Mock Device Kit for
distribution builds; the Swift code that uses it is compiled only in Debug.

When the native module is missing entirely (Expo Go, web, Android, tests),
importing the package still works and `isAvailable()` returns `false`.

### Config plugin

```json
{ "expo": { "scheme": "myapp", "plugins": [["@glasses-live/expo-meta-glasses", { "teamId": "ABCDE12345" }]] } }
```

A no-op unless the toolkit flag is set. When it is, it adds the `MWDAT`
Info.plist dictionary (with analytics opted out by default), the URL scheme,
`bluetooth-central` and `audio` background modes, Bluetooth / microphone /
local-network usage strings, `_bonjour._tcp`, and the Wi-Fi entitlements the
camera stream needs. Options: `urlScheme`, `metaAppId`, `clientToken`,
`teamId`, `analyticsOptOut`, and the three usage strings.

Toolkit use is subject to Meta's
[Wearables Developer Terms](https://wearables.developer.meta.com/terms); this
package's own code is MIT and contains no Meta code.

## Session behaviour

`startSession()` runs these steps in order:

1. Configures `AVAudioSession` as `.playAndRecord` / `.voiceChat` with
   Bluetooth hands-free, activates it, prefers the glasses' HFP microphone and
   starts the voice engine (`AVAudioEngine` with voice processing, so reply
   audio is echo-cancelled out of the mic).
2. Waits `hfpSettleMs` (default 2000 ms) for the HFP link, then checks the
   route. If the mic or speaker is the phone's own, it emits
   `{ type: "audio_not_on_glasses", route }`; with
   `requireGlassesAudioRoute: true` it fails instead.
3. Only then starts the toolkit camera stream: raw HEVC at 504×896, 24 fps by
   default (pass `streamFrameRate: 7` or lower to favour battery and
   streaming with the phone locked). Every sample is decoded in memory with
   VideoToolbox and drawn by the native preview view at the stream rate; at
   most 2 per second are scaled to ≤ 768 px and JPEG-encoded on the CPU for
   the model. Nothing is written to disk.

Nothing touches the mic, camera, Bluetooth or audio session before
`startSession()`. Closing the hinges, `stopSession()` and `disconnect()` stop
everything immediately (camera first) and drop the last frame.

When the audio route changes (glasses connect or disconnect, or Bluetooth HFP
switches sample rate), the voice engine reinstalls its mic tap in the new input
format with a fresh converter and restarts, so capture keeps flowing.

Mic audio is 16 kHz mono PCM16 in 40 ms chunks. Reply audio is 24 kHz mono
PCM16 by default (other rates are resampled on the device). The native player
counts every sample it hands to the output, so `playedMs` is what the user
actually heard. `flushAudio()` empties the queue so the next render cycle is
silent; `flushPlayback()` does the same and returns
`{ playedMs, droppedMs, flushLatencyMs }`.

### Camera preview

`onVideoFrame` JPEGs are for the model (≤ 2 fps). For the screen, render the
native preview, which draws every decoded frame directly (no JPEG, base64 or
bridge traffic), drops frames rather than queueing when the UI is busy, and
blanks when the session stops:

```tsx
import { loadNativeMetaGlassesPreviewView } from "@glasses-live/expo-meta-glasses";

const MetaGlassesPreviewView = loadNativeMetaGlassesPreviewView(); // null without the native view

{MetaGlassesPreviewView ? <MetaGlassesPreviewView style={{ flex: 1 }} contentFit="cover" /> : null}
```

It returns `null` in Expo Go, on web and Android, in tests and in binaries built
before the view existed. In stub builds the view exists but stays empty.

### Sensor keys

`glasses.link`, `glasses.battery` (`level`, `charging`), `glasses.hinges`,
`glasses.worn`, `glasses.thermal`, `audio.route`, `phone.thermal`. Each is
sent only when its value changes.

### Device tools

- `read_glasses_status`: connection, battery, hinges, worn, thermal state,
  audio route, stream state, age of the latest frame.
- `capture_latest_frame_info`: size, bytes, capture time and age of the
  latest frame. It never returns the image: fresh frames already reach the
  model as image parts on each user turn, and a base64 JPEG inside a text
  tool result is large enough to be rejected by backends (HTTP 413).

### Extras

- `register()` / `unregister()` / `getRegistrationState()` and `handleUrl()`
  for the Meta AI app registration flow (an app-delegate subscriber forwards
  `metaWearablesAction` callbacks automatically).
- `getCameraPermission()` / `requestCameraPermission()`.
- `speakOnDevice(text)` speaks with the iOS voice through the glasses, offline.
- Debug builds: `debug.enableMockDevice({ videoUri })`,
  `debug.mockDeviceAction("fold" | "unfold" | "don" | "doff" | "battery" | ...)`,
  `debug.injectWavAudio(fileUri)` (feeds a WAV file through the mic path) for
  simulator testing without glasses.

## Development

```sh
pnpm install --ignore-workspace
pnpm typecheck && pnpm test && pnpm build
pnpm test:core-conformance   # inside this monorepo: against packages/core
scripts/ci/run-swift-tests.sh                        # macOS: stub-mode Swift tests
GLASSES_DAT_ENABLED=1 scripts/ci/run-swift-tests.sh  # macOS: toolkit-mode Swift tests
scripts/ci/build-host-app.sh stub|dat                # macOS: Expo app build + link checks
```

`ios/Package.swift` exists only to build and test `ios/Core` on the simulator;
apps use `ios/ExpoMetaGlasses.podspec`.

## License

MIT
