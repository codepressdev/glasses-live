import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const repoPackage = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@glasses-live/protocol": repoPackage("protocol/src/index.ts"),
      "@glasses-live/core": repoPackage("core/src/index.ts"),
    },
  },
  test: {
    root: fileURLToPath(new URL("..", import.meta.url)),
    include: ["conformance/**/*.test.ts"],
    environment: "node",
  },
});
