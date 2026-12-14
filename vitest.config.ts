import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@glasses-live/protocol": src("protocol"),
      "@glasses-live/core": src("core"),
      "@glasses-live/bridge": src("bridge"),
    },
  },
  test: {
    include: ["packages/{protocol,core,bridge,replay}/test/**/*.test.ts", "examples/*/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 15_000,
  },
});
