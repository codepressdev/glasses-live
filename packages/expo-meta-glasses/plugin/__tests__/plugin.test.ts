import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const plist = require("../metaGlassesInfoPlist.js") as {
  isGlassesToolkitEnabled(env: Record<string, string | undefined>): boolean;
  applyMetaGlassesInfoPlist(p: Record<string, unknown>, props: Record<string, unknown>): Record<string, any>;
  applyMetaGlassesEntitlements(p: Record<string, unknown>): Record<string, unknown>;
};
const withMetaGlasses = require("../withMetaGlasses.js") as (config: Record<string, unknown>, props?: unknown) => unknown;

describe("config plugin gate", () => {
  it("is off unless one of the two flags is exactly '1'", () => {
    expect(plist.isGlassesToolkitEnabled({})).toBe(false);
    expect(plist.isGlassesToolkitEnabled({ GLASSES_DAT_ENABLED: "0" })).toBe(false);
    expect(plist.isGlassesToolkitEnabled({ GLASSES_DAT_ENABLED: "true" })).toBe(false);
    expect(plist.isGlassesToolkitEnabled({ GLASSES_DAT_ENABLED: "1" })).toBe(true);
    expect(plist.isGlassesToolkitEnabled({ CODEPRESS_MOBILE_GLASSES: "1" })).toBe(true);
  });

  it("returns the config untouched when the gate is off", () => {
    const saved = { a: process.env.GLASSES_DAT_ENABLED, b: process.env.CODEPRESS_MOBILE_GLASSES };
    delete process.env.GLASSES_DAT_ENABLED;
    delete process.env.CODEPRESS_MOBILE_GLASSES;
    try {
      const config = { name: "host", ios: { infoPlist: { Foo: 1 } } };
      const snapshot = JSON.stringify(config);
      expect(withMetaGlasses(config, { urlScheme: "host" })).toBe(config);
      expect(JSON.stringify(config)).toBe(snapshot);
    } finally {
      if (saved.a !== undefined) process.env.GLASSES_DAT_ENABLED = saved.a;
      if (saved.b !== undefined) process.env.CODEPRESS_MOBILE_GLASSES = saved.b;
    }
  });
});

describe("Info.plist edits when enabled", () => {
  it("adds the toolkit keys, opts out of analytics, and keeps existing values", () => {
    const input = {
      UIBackgroundModes: ["audio"],
      NSMicrophoneUsageDescription: "Existing mic text",
      CFBundleURLTypes: [{ CFBundleURLSchemes: ["other"] }],
    };
    const out = plist.applyMetaGlassesInfoPlist(input, { urlScheme: "hostapp://", teamId: "TEAM123" });
    expect(out.MWDAT).toEqual({ AppLinkURLScheme: "hostapp://", MetaAppID: "0", TeamID: "TEAM123", Analytics: { OptOut: true } });
    expect(out.UIBackgroundModes).toEqual(["audio", "bluetooth-central"]);
    expect(out.NSBonjourServices).toEqual(["_bonjour._tcp"]);
    expect(out.NSMicrophoneUsageDescription).toBe("Existing mic text");
    expect(out.NSBluetoothAlwaysUsageDescription).toMatch(/glasses/);
    expect(out.NSLocalNetworkUsageDescription).toMatch(/Wi-Fi/);
    expect(out.CFBundleURLTypes).toHaveLength(2);
    expect(input.UIBackgroundModes).toEqual(["audio"]);
  });

  it("requires a URL scheme", () => {
    expect(() => plist.applyMetaGlassesInfoPlist({}, {})).toThrow(/urlScheme/);
  });

  it("adds the Wi-Fi entitlements", () => {
    expect(plist.applyMetaGlassesEntitlements({ x: 1 })).toEqual({
      x: 1,
      "com.apple.developer.networking.HotspotConfiguration": true,
      "com.apple.developer.networking.wifi-info": true,
    });
  });
});
