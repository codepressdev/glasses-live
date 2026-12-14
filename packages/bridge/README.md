# @glasses-live/bridge

A standalone protocol-v1 WebSocket server. Devices connect with a bearer token, and the bridge runs each one's conversation through the configured model provider. Run `glasses-live-bridge --help` for every option and environment variable.

- `glasses-live-bridge init` writes `glasses-live.env` with a random token (mode 0600).
- `glasses-live-bridge --mock` runs with scripted STT, model and TTS, so no keys are needed.
- `GET /healthz` needs no auth. `GET /v1/session` (WebSocket) needs `Authorization: Bearer <token>`. A token in the query string gets HTTP 401.
- Logs are JSON lines with metadata only: no audio, images, transcripts, tool arguments or keys.
