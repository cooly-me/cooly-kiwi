import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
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
