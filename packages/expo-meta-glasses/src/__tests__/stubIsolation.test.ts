import { describe, expect, it, vi } from "vitest";

// The native module is absent: what `requireOptionalNativeModule` returns in
// Expo Go, on web/Android, and in any app that did not link the pod.
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: vi.fn(() => null),
}));

describe("JS import with the native module absent", () => {
  it("imports cleanly and reports unavailable", async () => {
    const mod = await import("../index");
    expect(mod.isMetaGlassesAvailable()).toBe(false);
    expect(mod.loadNativeMetaGlassesModule()).toBeNull();

    const adapter = mod.createMetaWearablesDeviceAdapter();
    expect(adapter.isAvailable()).toBe(false);
    expect(adapter.getBuildInfo()).toEqual({ datEnabled: false, mockDeviceKit: false, debug: false, toolkitVersion: null });
    // Capabilities are still declared so hosts can list the device.
    expect(adapter.capabilities.videoIn).toBe(true);
  });

  it("rejects connect/start with MetaGlassesUnavailableError and never throws on fire-and-forget calls", async () => {
    const mod = await import("../index");
    const adapter = mod.createMetaWearablesDeviceAdapter();
    await expect(adapter.connect()).rejects.toBeInstanceOf(mod.MetaGlassesUnavailableError);
    await expect(adapter.startSession()).rejects.toMatchObject({ code: "glasses_unavailable" });
    expect(() => adapter.pushAudio({ pcm: new Int16Array([1, 2]), sampleRate: 24000, seq: 1 })).not.toThrow();
    expect(() => adapter.flushAudio({ reason: "barge_in" })).not.toThrow();
    expect(adapter.flushPlayback()).toEqual({ playedMs: 0, droppedMs: 0, flushLatencyMs: 0 });
    await expect(adapter.stopSession()).resolves.toBeUndefined();
    await expect(adapter.disconnect()).resolves.toBeUndefined();
    await expect(adapter.getRegistrationState()).resolves.toBe("unavailable");
    await expect(adapter.handleUrl("app://x")).resolves.toBe(false);
    await expect(adapter.invokeDeviceTool("read_glasses_status")).rejects.toThrow(/not available/);
  });

  it("treats a stub-compiled native module (isAvailable() === false) as unavailable", async () => {
    const mod = await import("../index");
    const { createFakeNative } = await import("./fakeNative");
    const stub = createFakeNative({ available: false });
    const adapter = mod.createMetaWearablesDeviceAdapter({ nativeModule: stub });
    expect(adapter.isAvailable()).toBe(false);
    await expect(adapter.startSession()).rejects.toBeInstanceOf(mod.MetaGlassesUnavailableError);
    expect(stub.calls.find((c) => c.method === "start")).toBeUndefined();
  });
});

describe("JS import when loading the native module throws", () => {
  it("still returns null instead of throwing", async () => {
    vi.resetModules();
    vi.doMock("expo-modules-core", () => ({
      requireOptionalNativeModule: () => {
        throw new Error("native runtime missing");
      },
    }));
    const mod = await import("../index");
    expect(mod.loadNativeMetaGlassesModule()).toBeNull();
    expect(mod.isMetaGlassesAvailable()).toBe(false);
    vi.doUnmock("expo-modules-core");
  });
});
