import { generateKeyPairSync, randomBytes } from "node:crypto";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
import { unstable_readConfig } from "wrangler";

// Keys made for this run only: the App key in PKCS#1 as GitHub issues it, Connect's
// signing key as a JWK. Nothing here is a real credential.
const appKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const signingKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
  format: "jwk",
});

// The rate limits wrangler.jsonc declares, so the tests' deterministic limiters
// (test/rate-limit.ts) enforce exactly what production does.
const rateLimits = Object.fromEntries(
  unstable_readConfig({ config: "wrangler.jsonc" }).ratelimits.map(
    (binding: { name: string; simple: { limit: number } }) => [binding.name, binding.simple.limit],
  ),
);

export default defineWorkersConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Several tests send dozens of requests through workerd to exercise rate limits; on a
    // shared CI runner that takes longer than vitest's default 5 s.
    testTimeout: 30_000,
    poolOptions: {
      workers: {
        singleWorker: true,
        isolatedStorage: false,
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            CONNECT_ISSUER: "https://connect.test",
            GITHUB_CLIENT_ID: "Iv1.testclient",
            GITHUB_CLIENT_SECRET: "test-client-secret",
            GITHUB_APP_PRIVATE_KEY: appKey.privateKey,
            TEST_APP_PUBLIC_KEY: appKey.publicKey,
            GITHUB_WEBHOOK_SECRET: "test-webhook-secret-0123456789",
            CONNECT_SIGNING_KEYS: JSON.stringify([signingKey]),
            DO_NAME_KEY: randomBytes(32).toString("hex"),
            TEST_RATE_LIMITS: JSON.stringify(rateLimits),
          },
        },
      },
    },
  },
});
