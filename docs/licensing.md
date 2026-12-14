# Licensing and third-party terms

## This repository

Everything in this repository is released under the [MIT License](../LICENSE). That covers `@glasses-live/protocol`, `@glasses-live/core`, `@glasses-live/bridge`, the docs and the tests. All of it was written from scratch for this project.

## No third-party code is copied

- No source code, samples, headers, binaries or assets from Meta's Wearables Device Access Toolkit (DAT), its iOS/Android SDKs or its sample apps are in this repository.
- No source code from VisionClaw or any other glasses project is in this repository.
- The protocol, the capture policy, the VAD, the resampler, the clause chunker, the provider clients and the bridge are original TypeScript. They are built against public HTTP and WebSocket API documentation from the model providers.

If you contribute, keep it that way. Do not paste code from SDK samples or from projects whose license is not MIT-compatible. Write it fresh and cite the public documentation you used.

## Meta Wearables Device Access Toolkit

The packages here never link against Meta's SDK. They talk to devices only through the `LiveDeviceAdapter` interface or protocol v1.

A native adapter for Meta glasses, such as the separate `@glasses-live/expo-meta-glasses` package, has to use Meta's Wearables Device Access Toolkit. Whoever builds and distributes that adapter, or an app containing it, must:

- accept and follow Meta's Wearables Developer Terms and the toolkit's license, including any limits on distribution, app review and the use of camera, microphone and sensor data;
- get the SDK from Meta's official distribution channel, and not vendor or redistribute it from this repository;
- respect the user-facing requirements of Meta's terms, such as capture indicators and data-use disclosures.

The `disclosure` counters and the explicit `session.start` gate in `@glasses-live/core` help an app meet disclosure obligations. They are not legal advice and do not replace reading Meta's current terms.

## VisionClaw

VisionClaw is an open project that also connects smart glasses to AI models. GitHub reports its license as `NOASSERTION`, meaning no recognisable license was detected. Code without a clear license grant has to be treated as all rights reserved. So:

- VisionClaw was used **only as a reference** for what such a product can do (for example, streaming glasses camera frames to a multimodal model).
- **None of its code, structure or text** was copied, translated or adapted into this repository.

If VisionClaw later adopts an MIT-compatible license, this policy can be revisited in a separate change.

## Model providers

The drivers call third-party APIs: OpenAI (Realtime, Chat Completions, Audio), Google Gemini (Live API, `streamGenerateContent`), Anthropic (Messages), xAI, OpenRouter and other OpenAI-compatible services. This project ships no API keys and does not proxy traffic through any service of its own. Whoever deploys the bridge or embeds the core supplies their own credentials and is responsible for each provider's terms of service and usage policies, including rules on images of people and on recording.

## Runtime dependencies

| Package | Used by | License |
| --- | --- | --- |
| `ws` | `@glasses-live/bridge` | MIT |

`@glasses-live/protocol` and `@glasses-live/core` have no third-party runtime dependencies. Development tools (TypeScript, Vitest, oxlint, `@types/*`) are MIT or Apache-2.0 licensed and are not shipped in the packages.
