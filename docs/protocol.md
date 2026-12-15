# glasses-live protocol v1

Protocol v1 connects a **device** (glasses, an audio pin, a camera, a sensor rig or a robot) to a **host** (the process that runs the conversation with an AI model). It runs over one WebSocket, with JSON text frames for control and binary frames for media.

The protocol names roles, not transports. A device can dial a host, as with `@glasses-live/bridge` at `GET /v1/session`. A host can also dial a device: a phone app using `BridgeRemoteDeviceAdapter` connects to a robot on the LAN or Tailscale. The messages are the same in both directions.

Codecs live in `@glasses-live/protocol`. Golden fixtures live in [`packages/protocol/fixtures/v1.json`](../packages/protocol/fixtures/v1.json), and every implementation should pass them.

## Connection and auth

- Endpoint (bridge): `GET /v1/session`, upgraded to a WebSocket.
- Auth: `Authorization: Bearer <token>` header only. The bridge compares tokens in constant time. A missing or wrong token gets **HTTP 401**. So does any credential-looking query parameter (`token`, `access_token`, `key`, `api_key`, `auth`, `authorization`, `bearer`), even when the token in it is correct, because URLs end up in logs.
- `GET /healthz` returns `{"ok":true,"protocol":1,"sessions":n}` with no auth.
- Maximum message size on the bridge: 2 MiB.

## Lifecycle

```
device                                   host
  │── hello {device, preferences} ──────────▶│   capabilities handshake
  │◀────────────── state {state:"ready"} ────│   lane / provider / model chosen
  │── session.start ────────────────────────▶│   (either side may initiate)
  │◀──────────── state {state:"listening"} ──│
  │== 0x01 mic, 0x02 frames, sensor.update ═▶│
  │◀═ 0x11 reply audio, transcript, stages ══│
  │── session.stop ─────────────────────────▶│
  │◀────────────── state {state:"stopped"} ──│
```

**Explicit start.** The host drops mic audio, camera frames and `sensor.update` until a session has started, and again after it stops. Nothing reaches a model outside a session. Either peer may send `session.start` or `session.stop`. The host is authoritative and confirms with `state`.

## Device → host JSON

| type | fields | notes |
| --- | --- | --- |
| `hello` | `protocol: 1`, `device?`, `preferences?` | Must be the first message. The bridge closes the socket (code 4400) if none arrives within 10 s. |
| `session.start` / `session.stop` | none | Asks the host to start or stop. |
| `sensor.update` | `key` (1–64 chars), `capturedAtMs`, `ttlMs?`, `data` (object, ≤ 16 KB) | The host keeps the latest non-expired entry per key, with at most 16 keys and 16 KB in total, evicting the oldest first. |
| `device.tool_result` | `callId`, `ok`, `result?`, `error?` | Reply to `device.tool_call`. |
| `playback.progress` | `seq`, `playedMs` | Optional. Reports how much of response `seq` the speaker has actually played. Makes barge-in truncation exact. |
| `interrupt` | none | Explicit interrupt control on the device, such as a button. |

### `hello.device`

```json
{
  "id": "glasses-1",
  "kind": "glasses",
  "name": "Demo glasses",
  "capabilities": {
    "audioIn": true,
    "audioOut": true,
    "videoIn": true,
    "sensorIn": false,
    "deviceTools": [{ "name": "capture_hd_still", "description": "Take a photo", "parameters": { "type": "object", "properties": {} } }]
  }
}
```

- `kind` is one of `glasses`, `audio`, `camera`, `robot`, `sensor`, `phone` or `other`.
- When `device` or `capabilities` is omitted, the host assumes `{ audioIn: true, audioOut: true, videoIn: true, sensorIn: false }`. Omitted booleans are filled in one by one.
- Tool names match `[A-Za-z0-9_-]{1,48}`. The model sees them as `device__<name>`.

### `hello.preferences`

`provider`, `model`, `lane` (`realtime` | `composed` | `auto`), `voice` and `language`. The host honours them only for providers it has keys for. Devices never send provider keys.

## Host → device JSON

| type | fields |
| --- | --- |
| `state` | `state` (`ready`, `starting`, `listening`, `thinking`, `speaking`, `stopped`), `lane?`, `provider?`, `model?` |
| `pipeline.stage` | `turnId`, `stage` (`vad`, `stt`, `llm`, `tts`, `realtime`, `tool`), `status` (`started`, `completed`, `aborted`, `error`, `empty`), `atMs`. A `vad` stage spans one user utterance heard by the local speech detector (`started` when the user starts talking, `completed` when the utterance is sent). `empty` ends an `stt` stage whose transcript was empty, so the device can say it did not catch that. |
| `transcript` | `turnId`, `role` (`user` / `assistant`), `text`, `final`, `interrupted?` (on an interrupted reply, `text` is only what the user heard) |
| `playback.flush` | `seq?`, `reason` (`barge_in`, `interrupt`, `stop`). Drop queued and playing audio for `seq` (or for everything) at once. |
| `disclosure` | `provider`, `model`, `lane`, `deviceKind`, `framesSent`, `imageBytesSent`, `audioSecondsSent`, `sensorUpdatesSent`, `ttsCharsSent`, `lastFrameAgeMs` |
| `device.tool_call` | `callId`, `name` (without the `device__` prefix), `arguments` |
| `error` | `code`, `message`, `fatal?` |

The `disclosure` counters record what actually left the device for a provider:

- `framesSent` and `imageBytesSent` count the frames attached to model turns.
- `audioSecondsSent` counts audio streamed to a Realtime model, or utterance clips sent to STT.
- `sensorUpdatesSent` counts the sensor entries included in turn context.
- `ttsCharsSent` counts the characters sent to text-to-speech.
- `lastFrameAgeMs` is the age of the last frame sent, measured when it was sent.

Updates are coalesced to about one every 250 ms, and a final copy is sent on stop.

## Binary frames

The first byte is the type. Header integers are **big-endian**. Audio samples are **PCM16 little-endian, mono**.

| byte 0 | layout | direction |
| --- | --- | --- |
| `0x01` | `0x01` · PCM16LE @ 16 kHz | device → host (microphone) |
| `0x02` | `0x02` · uint64 `capturedAtMs` (Unix epoch ms) · JPEG bytes | device → host (camera) |
| `0x11` | `0x11` · uint32 response `seq` · PCM16LE @ 24 kHz | host → device (speaker) |

Frames with an odd number of PCM bytes, a truncated header or an unknown type are rejected with an `error` message. The connection stays open.

## Capture policy (host side)

These rules are implemented in `@glasses-live/core`, in `LiveDeviceSession` and `FramePolicy`.

When `videoIn` is `true`:

- On speech start, the latest frame is attached only if it is at most **1.5 s** old.
- While the user keeps talking, a newer frame is attached every **2 s**.
- A frame more than **2 s** old is **never** sent. The model instead gets the text `[camera paused]`, once per stale stretch.
- The model's history keeps at most **4** images. Older ones become `[earlier image omitted]` in the composed lane, and are deleted with `conversation.item.delete` on OpenAI Realtime.

When `videoIn` is `false`, frames are ignored and `[camera paused]` is never produced.

When `sensorIn` is `true`, a JSON snapshot of the non-expired sensor entries is attached to each turn as `[device sensors] {...}`.

When `audioOut` is `false`, replies are delivered as `transcript` text only, and no TTS runs.

Device timestamps (`capturedAtMs`) must use the same epoch-millisecond clock as the host. Keep device clocks synced with NTP.

## Barge-in

The host runs a local energy VAD on the 16 kHz mic stream, which reports speech within about 30–40 ms of audio. Its noise floor is clamped to −65…−20 dBFS, speech must be at least −38 dBFS, and an utterance is ended after 15 s even if sound never stops (`maxUtteranceMs`). If the user starts speaking while a reply is being spoken (the session is `speaking`, or reply audio is still playing), the host:

1. sends `playback.flush` and stops forwarding audio for that response;
2. interrupts the model:
   - **Realtime (OpenAI):** `response.cancel` plus `conversation.item.truncate` at `audio_end_ms = playedMs`.
   - **Realtime (Gemini Live):** the server handles its own interruption. The host records the heard prefix.
   - **Composed:** aborts STT, LLM and TTS through one `AbortController`, and keeps only the spoken clauses in history.
3. emits a final assistant `transcript` with `interrupted: true` and only the heard prefix.

`playedMs` comes from `playback.progress` when the device sends it. Otherwise the host estimates it from wall time since the first audio chunk, capped at the audio sent.

Speech that starts while the host is still `thinking` (transcribing or generating, with nothing playing yet) does not interrupt: a click or breath on a Bluetooth mic must not cancel the request in flight. In the composed lane, an utterance that ends during a turn runs as the next turn once the current one finishes. An explicit `interrupt` (from the device or `session.interrupt()`) still cancels a reply at any stage. Hosts can also end a long utterance early with `session.flushUtterance()`, for example from a "Send now" button.

## Tools

The model sees a single tool namespace:

- `device__<name>`: on-device actions from `capabilities.deviceTools`. Remote devices are reached with `device.tool_call` / `device.tool_result`. In-process adapters use `invokeDeviceTool()`.
- `app__<name>`: host or cloud tools passed to `LiveDeviceSession({ hostTools })`.

Every call times out after **15 s** with `{ ok: false, error: "tool <name> timed out after 15000 ms" }`.

## Turn stream endpoint (composed lane through a backend)

`SseTurnEndpointAdapter` posts one turn to a backend that holds the provider keys. An example route is `/v1/live-devices/turns/stream`.

Request body (JSON):

```json
{
  "model": "claude-sonnet-5-5",
  "system": "…",
  "messages": [
    { "role": "user", "parts": [{ "type": "image", "mimeType": "image/jpeg", "data": "<base64>" }, { "type": "text", "text": "…" }] },
    { "role": "assistant", "text": "…", "toolCalls": [{ "id": "c1", "name": "device__read_battery", "arguments": {} }] },
    { "role": "tool", "callId": "c1", "name": "device__read_battery", "result": { "ok": true, "result": { "percent": 82 } } }
  ],
  "tools": [{ "name": "device__read_battery", "description": "…", "parameters": { "type": "object" } }]
}
```

The response is `text/event-stream`. The event name is taken from `event:`, or from `type` in the data when `event:` is absent:

```
event: text
data: {"delta":"The silver bar "}

event: tool_call
data: {"id":"c1","name":"device__read_battery","arguments":{}}

event: done
data: {"stopReason":"end_turn"}
```

An `error` event (`{"code":"…"}`) fails the turn.

## Versioning

`hello.protocol` must be `1`. A breaking change will bump it. New optional fields can be added within v1, and peers must ignore message fields they do not know. A peer that gets an unknown message type replies with an `error` (`bad_message`) and keeps the connection open.
