import { afterEach, describe, expect, it, vi } from "vitest";

type ExpoGlobal = { expo?: { getViewConfig?: (moduleName: string, viewName?: string) => unknown } };

async function load(mock: Record<string, unknown>) {
  vi.resetModules();
  vi.doMock("expo-modules-core", () => mock);
  return import("../index");
}

afterEach(() => {
  vi.doUnmock("expo-modules-core");
  delete (globalThis as ExpoGlobal).expo;
});

describe("loadNativeMetaGlassesPreviewView", () => {
  it("returns null when the native module is not linked (Expo Go, web, Android, tests)", async () => {
    const requireNativeViewManager = vi.fn();
    const mod = await load({ requireOptionalNativeModule: () => null, requireNativeViewManager });
    expect(mod.loadNativeMetaGlassesPreviewView()).toBeNull();
    expect(requireNativeViewManager).not.toHaveBeenCalled();
  });

  it("returns null when expo-modules-core has no view support at all", async () => {
    const mod = await load({ requireOptionalNativeModule: () => ({ ViewPrototypes: { ExpoMetaGlasses: {} } }) });
    expect(mod.loadNativeMetaGlassesPreviewView()).toBeNull();
  });

  it("returns null for an older binary whose module registers no view", async () => {
    const requireNativeViewManager = vi.fn(() => "View");
    (globalThis as ExpoGlobal).expo = { getViewConfig: () => null };
    const mod = await load({ requireOptionalNativeModule: () => ({ isAvailable: () => true }), requireNativeViewManager });
    expect(mod.loadNativeMetaGlassesPreviewView()).toBeNull();
    expect(requireNativeViewManager).not.toHaveBeenCalled();
  });

  it("returns null when loading the view throws", async () => {
    (globalThis as ExpoGlobal).expo = { getViewConfig: () => ({ validAttributes: {}, directEventTypes: {} }) };
    const mod = await load({
      requireOptionalNativeModule: () => ({}),
      requireNativeViewManager: () => {
        throw new Error("UnavailabilityError");
      },
    });
    expect(mod.loadNativeMetaGlassesPreviewView()).toBeNull();
  });

  it("loads the registered view once and reuses it", async () => {
    const component = function MetaGlassesPreviewView() {
      return null;
    };
    const getViewConfig = vi.fn(() => ({ validAttributes: { contentFit: true }, directEventTypes: {} }));
    (globalThis as ExpoGlobal).expo = { getViewConfig };
    const requireNativeViewManager = vi.fn(() => component);
    const mod = await load({ requireOptionalNativeModule: () => ({}), requireNativeViewManager });
    expect(mod.loadNativeMetaGlassesPreviewView()).toBe(component);
    expect(mod.loadNativeMetaGlassesPreviewView()).toBe(component);
    expect(requireNativeViewManager).toHaveBeenCalledTimes(1);
    expect(requireNativeViewManager).toHaveBeenCalledWith("ExpoMetaGlasses");
    expect(getViewConfig).toHaveBeenCalledWith("ExpoMetaGlasses", undefined);
  });

  it("falls back to the module's view prototypes when getViewConfig is missing", async () => {
    const component = () => null;
    const mod = await load({
      requireOptionalNativeModule: () => ({ ViewPrototypes: { ExpoMetaGlasses: {} } }),
      requireNativeViewManager: () => component,
    });
    expect(mod.loadNativeMetaGlassesPreviewView()).toBe(component);
  });
});
