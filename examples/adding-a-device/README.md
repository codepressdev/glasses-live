# Example device

The typechecked examples from [docs/adding-a-device.md](../../docs/adding-a-device.md):

- `src/minimal-adapter.ts`: a minimal `LiveDeviceAdapter` for an audio-only pin with a battery sensor and one device tool.
- `src/use-adapter.ts`: runs that adapter with a Realtime or a composed driver.
- `src/protocol-device.ts`: a complete protocol-v1 WebSocket device. Run it with `pnpm example:device` from the repository root, against a running bridge.

`test/examples.test.ts` runs the adapter through a composed turn and runs the protocol-v1 device against the bridge in `--mock` mode. The code blocks in the guide are generated from these files. After you edit one, run `pnpm docs:examples`.
