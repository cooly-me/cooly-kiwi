import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FORGE_SECRETS, TELEMETRY_DELIVERY, readConfig } from "@kiwi/server";
import template from "../../../../wrangler.jsonc?raw";
import testConfig from "./wrangler.jsonc?raw";
import { kiwiCrons, workerConfig, type KiwiEnv } from "../src/index.js";
import { components } from "./worker.js";

/** Reads JSONC: drops comments and trailing commas. */
function parseJsonc(text: string): Record<string, unknown> {
  const stripped = text.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(stripped) as Record<string, unknown>;
}

const BINDINGS = [
  "KIWI_BLOBS",
  "KIWI_SHARD",
  "KIWI_CORPUS",
  "KIWI_JOBS",
  "KIWI_EVENTS",
  "KIWI_OAUTH_KV",
];

describe("the deployment's Worker configuration (wrangler.jsonc at the repository root)", () => {
  const config = parseJsonc(template);

  it("declares every binding KiwiEnv names, with SQLite-backed objects", () => {
    const text = JSON.stringify(config);
    for (const binding of [
      ...BINDINGS,
      "KIWI_JOB_INDEX",
      "KIWI_AI_GATE",
      "KIWI_AI",
      "KIWI_METRICS",
      "KIWI_RATE_LIMIT",
    ]) {
      expect(text).toContain(`"${binding}"`);
    }
    expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
    expect(config.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["ShardDO", "CorpusDO", "JobIndexDO", "AiGateDO"] },
    ]);
    const retries = (config.queues as { consumers: { max_retries: number }[] }).consumers[0];
    expect(retries?.max_retries).toBeGreaterThanOrEqual(TELEMETRY_DELIVERY.maxAttempts);
  });

  it("fires every cron the server's tasks need, and documents every secret", () => {
    const triggers = (config.triggers as { crons: string[] }).crons;
    const crons = kiwiCrons(components(env as KiwiEnv), env as KiwiEnv);
    expect(crons.length).toBeGreaterThan(0);
    for (const cron of crons) {
      expect(triggers).toContain(cron);
    }
    for (const secret of Object.values(FORGE_SECRETS)) {
      expect(template).toContain(secret);
    }
    expect(Object.keys(config.vars as object)).toEqual([
      "KIWI_ORIGIN",
      "KIWI_CORPUS_NAME",
      "KIWI_FORGE",
      "KIWI_CONNECT_URL",
      "KIWI_REPOSITORY",
      "KIWI_BRANCH",
      "KIWI_LOCATION_HINT",
      "KIWI_EMBEDDER",
      "KIWI_RERANKER",
    ]);
  });

  it("deploys the adapter's module, and serves before `kiwi connect` names a forge", () => {
    expect(config.main).toBe("./host/packages/adapter-cloudflare/src/main.ts");
    const vars = config.vars as Record<string, string>;
    expect(vars.KIWI_FORGE).toBe("none");
    // No jurisdiction on the button's form: it is chosen with the bucket, before the first deploy.
    expect(vars.KIWI_JURISDICTION).toBeUndefined();
    expect(() => readConfig(vars)).not.toThrow();
    // A local repository is the Node server's alone; a Worker refuses it at configuration.
    expect(() => workerConfig(vars)).not.toThrow();
    expect(() => workerConfig({ ...vars, KIWI_SOURCE: "/srv/kb" })).toThrow(/only the Node server/);
    // Every binding names a resource or nothing, so the button provisions it.
    expect(config.kv_namespaces).toEqual([{ binding: "KIWI_OAUTH_KV" }]);
  });

  it("keeps the test Worker's bindings the same names", () => {
    const text = JSON.stringify(parseJsonc(testConfig));
    for (const binding of BINDINGS) {
      expect(text).toContain(`"${binding}"`);
    }
  });
});
