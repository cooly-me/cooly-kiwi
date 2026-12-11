import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// The engine's wasm build module lives in a sibling package, outside this project's root,
// where workerd cannot load it as a compiled module. The tests load a copy under the root.
const built = fileURLToPath(new URL("../engine-wasm/wasm/kiwi_build.wasm", import.meta.url));
const copy = fileURLToPath(new URL("./test/.generated/kiwi_build.wasm", import.meta.url));
if (existsSync(built)) {
  mkdirSync(fileURLToPath(new URL("./test/.generated/", import.meta.url)), { recursive: true });
  copyFileSync(built, copy);
}

export default defineWorkersConfig({
  resolve: { alias: { "@kiwi/engine-wasm/kiwi_build.wasm": copy } },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    poolOptions: {
      workers: {
        // Each test uses its own names, and Workflows instances outlive a test's storage frame.
        isolatedStorage: false,
        singleWorker: true,
        wrangler: { configPath: "./test/wrangler.jsonc" },
      },
    },
  },
});
