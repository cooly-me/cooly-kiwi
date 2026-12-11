import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// The engine's wasm modules live in a sibling package, outside this project's root, where
// workerd cannot load them as compiled modules. The tests load copies under the root.
const generated = fileURLToPath(new URL("./test/.generated/", import.meta.url));
const alias: Record<string, string> = {};
for (const name of ["kiwi_build", "kiwi_query"]) {
  const built = fileURLToPath(new URL(`../engine-wasm/wasm/${name}.wasm`, import.meta.url));
  const copy = `${generated}${name}.wasm`;
  if (existsSync(built)) {
    mkdirSync(generated, { recursive: true });
    copyFileSync(built, copy);
  }
  alias[`@kiwi/engine-wasm/${name}.wasm`] = copy;
}

export default defineWorkersConfig({
  resolve: { alias },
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
