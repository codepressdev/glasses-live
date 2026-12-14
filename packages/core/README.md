# @glasses-live/core

A portable live-device conversation runtime in pure TypeScript, with no Node built-ins, so it runs in React Native, browsers and Node.

- `LiveDeviceAdapter`: the device contract. `MemoryDeviceAdapter` is an in-process adapter for tests and simulators. `BridgeRemoteDeviceAdapter` connects to any protocol-v1 device over a WebSocket.
- `LiveDeviceSession`: the capture gate, the fresh-frame and sensor policy, local VAD barge-in, tool routing and disclosure counters.
- Lane A drivers: `OpenAIRealtimeDriver`, `GeminiLiveDriver`.
- Lane B: `ComposedTurnDriver`, which chains an STT adapter, a vision LLM adapter (`AnthropicVisionAdapter`, `GeminiVisionAdapter`, `OpenAICompatibleVisionAdapter`, `SseTurnEndpointAdapter`) and a TTS adapter.

See the [protocol](../../docs/protocol.md) for the rules these implement.
