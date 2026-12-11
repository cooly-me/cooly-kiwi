import { describe, expect, it } from "vitest";
import template from "../wrangler.template.jsonc?raw";
import testConfig from "./wrangler.jsonc?raw";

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
  it("declares every binding KiwiEnv names, with SQLite-backed objects", () => {
    const config = parseJsonc(template);
    const text = JSON.stringify(config);
    for (const binding of [...BINDINGS, "KIWI_AI", "KIWI_METRICS"]) {
      expect(text).toContain(`"${binding}"`);
    }
    expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
    expect(config.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["ShardDO", "CorpusDO", "JobIndexDO", "AiGateDO"] },
    ]);
  });

  it("keeps the test Worker's bindings the same names", () => {
    const text = JSON.stringify(parseJsonc(testConfig));
    for (const binding of BINDINGS) {
      expect(text).toContain(`"${binding}"`);
    }
  });
});
