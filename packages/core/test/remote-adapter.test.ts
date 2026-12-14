import { describe, expect, it } from "vitest";
import {
  BridgeRemoteDeviceAdapter,
  decodeBinary,
  encodeMicAudio,
  encodeVideoFrame,
  LiveDeviceSession,
  ManualClock,
  pcm16ToBytes,
} from "../src/index.js";
import { FakeDriver } from "./fake-driver.js";
import { jpeg, socketPair, tone, until } from "./helpers.js";

const hello = {
  type: "hello",
  protocol: 1,
  device: {
    id: "rover-1",
    kind: "robot",
    name: "Rover",
    capabilities: { audioIn: true, audioOut: true, videoIn: true, sensorIn: true, deviceTools: [{ name: "drive", description: "Drive forward" }] },
  },
  preferences: { provider: "anthropic", lane: "composed" },
};

async function connected(clock = new ManualClock()) {
  const [hostSide, device] = socketPair();
  const adapter = new BridgeRemoteDeviceAdapter({ socket: hostSide, clock });
  const ready = adapter.connect();
  device.send(JSON.stringify(hello));
  await ready;
  const driver = new FakeDriver();
  const session = new LiveDeviceSession({ adapter, driver, clock });
  return { hostSide, device, adapter, driver, session, clock };
}

describe("BridgeRemoteDeviceAdapter", () => {
  it("learns the device and its capabilities from hello", async () => {
    const { adapter } = await connected();
    expect(adapter.kind).toBe("robot");
    expect(adapter.label).toBe("Rover");
    expect(adapter.capabilities.sensorIn).toBe(true);
    expect(adapter.preferences).toEqual({ provider: "anthropic", lane: "composed" });
    expect(adapter.listDeviceTools()).toEqual([{ name: "drive", description: "Drive forward" }]);
  });

  it("drops media and telemetry outside a session and forwards it inside", async () => {
    const { device, hostSide, adapter, driver, session, clock } = await connected();
    const mic = encodeMicAudio(pcm16ToBytes(tone(40)));
    device.send(mic);
    device.send(encodeVideoFrame(clock.now(), jpeg()));
    device.send(JSON.stringify({ type: "sensor.update", key: "odometer", capturedAtMs: clock.now(), data: { m: 3 } }));
    await until(() => adapter.dropped.sensors === 1, "drops");
    expect(adapter.dropped).toEqual({ audio: 1, frames: 1, sensors: 1 });
    expect(driver.audioCalls).toBe(0);

    device.send(JSON.stringify({ type: "session.start" }));
    await until(() => session.isActive, "start");
    expect(hostSide.ofType("session.start")).toEqual([]); // device asked; not echoed back
    expect(hostSide.ofType("state").some((m) => m.state === "listening")).toBe(true);
    device.send(mic);
    await until(() => driver.audioCalls === 1, "audio");

    device.send(JSON.stringify({ type: "session.stop" }));
    await until(() => !session.isActive, "stop");
    device.send(mic);
    await until(() => adapter.dropped.audio === 2, "drop after stop");
    expect(driver.audioCalls).toBe(1);
  });

  it("round-trips device.tool_call / device.tool_result and times out cleanly after 15 s", async () => {
    const { device, driver, session, clock } = await connected();
    await session.start();
    device.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      const m = JSON.parse(ev.data) as Record<string, unknown>;
      if (m.type === "device.tool_call" && (m.arguments as { metres?: number }).metres === 2) {
        device.send(JSON.stringify({ type: "device.tool_result", callId: m.callId, ok: true, result: { moved: 2 } }));
      }
    };
    const ok = await driver.ctx!.callTool({ callId: "c1", name: "device__drive", arguments: { metres: 2 } });
    expect(ok).toEqual({ ok: true, result: { moved: 2 } });

    const pending = driver.ctx!.callTool({ callId: "c2", name: "device__drive", arguments: { metres: 99 } });
    await until(() => device.peer!.ofType("device.tool_call").length === 2, "sent");
    clock.advance(15_000);
    expect(await pending).toEqual({ ok: false, error: "tool device__drive timed out after 15000 ms" });
  });

  it("sends reply audio as 0x11 frames and flushes on barge-in", async () => {
    const { device, driver, session, clock } = await connected();
    await session.start();
    driver.ctx!.emit({ type: "state", state: "speaking" });
    driver.ctx!.emit({ type: "audio", responseSeq: 7, pcm: new Int16Array(24_000) });
    const received: Uint8Array[] = [];
    // Collect what the host sent to the device.
    const host = device.peer!;
    for (const d of host.sent) if (typeof d !== "string") received.push(d instanceof Uint8Array ? d : new Uint8Array(d));
    const packet = decodeBinary(received[0]!);
    expect(packet.ok && packet.message.kind === "speaker" && packet.message.seq).toBe(7);
    clock.advance(300);
    session.interrupt();
    expect(host.json().filter((m) => m.type === "playback.flush")).toEqual([{ type: "playback.flush", reason: "interrupt", seq: 7 }]);
  });

  it("rejects malformed messages with an error and keeps the connection", async () => {
    const { device, hostSide } = await connected();
    device.send("{nope");
    device.send(new Uint8Array([0x11, 0, 0, 0, 1]));
    await until(() => hostSide.json().filter((m) => m.type === "error").length === 2, "errors");
    expect(hostSide.closed).toBe(false);
  });

  it("dials a device URL with a bearer header", async () => {
    let socket: ReturnType<typeof socketPair>[0] | null = null;
    let device: ReturnType<typeof socketPair>[1] | null = null;
    const adapter = new BridgeRemoteDeviceAdapter({
      url: "ws://rover.local:9000/v1/session",
      token: "secret-token-123456",
      webSocketFactory: (url, init) => {
        [socket, device] = socketPair();
        expect(url).toBe("ws://rover.local:9000/v1/session");
        expect(init.headers).toEqual({ Authorization: "Bearer secret-token-123456" });
        queueMicrotask(() => device!.send(JSON.stringify(hello)));
        return socket;
      },
    });
    await adapter.connect();
    expect(adapter.kind).toBe("robot");
    await adapter.startSession();
    expect(device!.peer!.json().map((m) => m.type)).toContain("session.start");
  });
});
