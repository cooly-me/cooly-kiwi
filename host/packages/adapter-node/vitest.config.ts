import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The OAuth library imports `WorkerEntrypoint`; on Node the server runs with a stand-in.
      "cloudflare:workers": fileURLToPath(import.meta.resolve("@kiwi/server/workers-shim")),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    setupFiles: ["./test/setup.ts"],
    // Transformed so the alias above reaches the library's import.
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
  },
});
