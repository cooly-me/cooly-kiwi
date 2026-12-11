import type { KiwiEnv } from "../src/env.js";

declare module "cloudflare:test" {
  // Declaration merging gives `env` from `cloudflare:test` the Worker's bindings.
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface ProvidedEnv extends KiwiEnv {}
}
