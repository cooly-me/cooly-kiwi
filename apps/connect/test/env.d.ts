import type { Env } from "../src/env.js";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {
    /** The public half of the test App key, to check the App JWTs Connect signs. */
    TEST_APP_PUBLIC_KEY: string;
    /** wrangler.jsonc's rate limits by binding name, as JSON. */
    TEST_RATE_LIMITS: string;
  }
}
