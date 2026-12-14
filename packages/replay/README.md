# @glasses-live/replay

End-to-end replays of the live runtime with no hardware. A scripted device streams synthetic camera frames, voice-like audio and telemetry into a real `LiveDeviceSession`. The device can be camera glasses, an audio-only pin or a sensor robot with tools. The session talks to either model lane, and the replay checks what came back.

```sh
pnpm replay scene-change                                   # both lanes, every profile the scenario covers
pnpm replay barge-in --lane realtime --report out.md
pnpm replay non-glasses-devices --device-profile sensor-tool
pnpm replay scene-change --freeze-frames                   # fault injection: must fail Scene B
pnpm replay all                                            # everything, mock models
pnpm replay:live                                           # real models, simulated input (needs keys)
```

`pnpm replay` builds the workspace first, then runs `packages/replay/dist/cli.js`. Run it with `--help` to see every option. Exit status is 0 when every run passed (or could not be verified), 1 when a run failed and 2 on a usage error.

## Device profiles

| Profile | Device | Capabilities |
| --- | --- | --- |
| `glasses` | camera glasses | mic, speaker, camera |
| `audio-only` | audio pin | mic, speaker |
| `sensor-tool` | home robot | mic, speaker, telemetry (`sensor.update`), device tool `dock_device` |

## Model lanes

- **Realtime (Lane A).** The real `OpenAIRealtimeDriver` connects to a simulated Realtime service. The service speaks the OpenAI Realtime event protocol: server VAD, input transcription, image items, function calls, streamed audio, `response.cancel` and `conversation.item.truncate`.
- **Composed (Lane B).** The real `ComposedTurnDriver` runs a mock STT, a mock streaming vision LLM and a mock streaming TTS. Each stage has simulated latency.

Both mock models answer only from what actually reached them. Mock STT identifies each spoken fixture by its pitch. The vision model reads the scene label stored in the JPEG it was given. Answers also use the `[camera paused]` note, the sensor JSON and tool results. So a pipeline fault shows up as a wrong answer, not as a silently passing script.

With `--provider openai|anthropic|gemini` the same scenarios call real models, with simulated input. Spoken questions are synthesised in memory with OpenAI TTS. Every row of such a report is tagged `SIMULATED input / real model`. A row whose key is missing, or whose provider has no such lane (Claude has no realtime API), is reported as **Could not verify**. It is never guessed.

## Scenarios

| Scenario | Transport | Proves |
| --- | --- | --- |
| `scene-change` | in-process | Answers follow the scene in view: RED SQUARE · CIRCUIT A, then BLUE CIRCLE · CIRCUIT B. With `--freeze-frames` Scene B fails, and no stale frame is sent. |
| `barge-in` | in-process | `playback.flush` arrives within 300 ms of the user speaking, no stale reply audio follows, and the follow-up is answered. |
| `stale-camera` | in-process | Frames pause for more than 2.5 s. Zero frames older than 2 s are sent, and exactly one `[camera paused]` note is attached. Vision returns when frames resume. |
| `stop` | real bridge | `session.stop` tears the session down within 1 s, and zero sockets are left open. |
| `phone-drop` | real bridge | The TCP link is destroyed mid-reply. Teardown takes under 1 s, and zero sockets are left open. |
| `non-glasses-devices` | in-process | The audio-only pin holds a multi-turn conversation with zero `[camera paused]` notes. The robot answers from fresh telemetry and executes `dock_device` on the device. |

In-process runs use a fake clock, so they are deterministic and take milliseconds. Bridge runs start the real `@glasses-live/bridge` server on localhost. The device is a protocol-v1 WebSocket client, and the Realtime lane dials the simulated service over a second WebSocket. They run in real time. Leaked sockets are counted from the bridge's sessions, the provider connections and the process's open TCP handles.

Scenarios are YAML (`scenarios/*.yaml`). A scenario is a list of steps (`camera`, `say`, `wait`, `waitFor`, `telemetry`, `mark`, `stop`, `drop`) and a list of checks (`answer`, `answers`, `interrupted`, `flush`, `staleAudioAfterFlush`, `cameraPausedNotes`, `staleFramesSent`, `framesSent`, `teardown`, `leakedSockets`, `toolCall`, `sensorContext`, `errors`). A check marked `mockOnly: true` is skipped for real models, because it tests exact wording.

## Fixtures

`fixtures/` holds two 320×240 JPEG scenes and nine 16 kHz voice-like WAV utterances, about 365 KB in all. `scripts/gen-fixtures.mjs` regenerates them byte for byte in pure Node, with no ffmpeg or native modules. `pnpm fixtures:check` fails if a committed fixture is out of date. Replays read fixtures into memory and never write media to disk. A test checks that no media file appears after runs.
