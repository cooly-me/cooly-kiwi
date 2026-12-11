import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FORGE_SECRETS, TELEMETRY_DELIVERY } from "@kiwi/server";
import template from "../wrangler.template.jsonc?raw";
import testConfig from "./wrangler.jsonc?raw";
import { kiwiCrons, type KiwiEnv } from "../src/index.js";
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

describe("wrangler template", () => {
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
      "KIWI_REPOSITORY",
      "KIWI_BRANCH",
    ]);
  });

  it("keeps the test Worker's bindings the same names", () => {
    const text = JSON.stringify(parseJsonc(testConfig));
    for (const binding of BINDINGS) {
      expect(text).toContain(`"${binding}"`);
    }
  });
});
