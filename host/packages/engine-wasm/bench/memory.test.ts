/**
 * A shard's memory at scale: about 100,000 atoms (2,000 documents of 51 sections) in one
 * shard, every read tool at its largest budget, the wasm memory of the shard's instance
 * measured after each. Memory never shrinks, so the last measure is the peak; it must stay
 * within 20 MiB. Run it with `pnpm --filter @kiwi/engine-wasm bench:memory` (about 20 s).
 */
import { utf8, type MemtableReader } from "@kiwi/ports";
import { expect, it } from "vitest";
import { WasmEngine, WasmShardEngines } from "../src/index.js";
import { loadBuildModule, loadQueryModule } from "../src/node.js";

const PEAK_LIMIT = 20 * 1024 * 1024;
const DOCS = 2_000;
const SECTIONS = 49;
const WORDS = Object.freeze([
  "ledger",
  "retry",
  "payout",
  "rollout",
  "budget",
  "invoice",
  "queue",
  "shard",
  "policy",
  "audit",
  "cursor",
  "snapshot",
]);
const GOVERNANCE = Object.freeze({
  KIWIOWNERS: "* label=internal\nfinance/ label=restricted\n",
  ".kiwi/policy.cedar":
    'permit (principal in Kiwi::Group::"staff", action, resource) when { resource.label == "internal" };\n',
  ".kiwi/principals.yaml":
    "principals:\n  - id: alice\n    groups: [staff]\nclients:\n  - id: cli\n",
  ".kiwi/kiwi.toml": "[atoms]\nmin_tokens = 1\nmax_tokens = 400\n",
});

function document(d: number): string {
  let text = `---\nid: D-${d}\nsummary: Document ${d}.\n---\n# Document ${d}\n\nIntro ${d}.\n`;
  for (let s = 0; s < SECTIONS; s += 1) {
    const a = WORDS[(d + s) % WORDS.length] ?? "";
    const b = WORDS[(d * 7 + s) % WORDS.length] ?? "";
    text += `\n## Part ${s}\n\nThe ${a} of part ${s} in document ${d} with ${b} notes about item${(d * 31 + s) % 5003}.\n`;
  }
  return text;
}

it(
  "keeps a shard of 100,000 atoms within 20 MiB at every tool's largest budget",
  { timeout: 600_000 },
  async () => {
    const queryModule = await loadQueryModule();
    const engine = new WasmEngine(await loadBuildModule(), { query: queryModule });
    const texts = new Map<string, string>();
    const tree: [string, string][] = Object.keys(GOVERNANCE).map((path) => [path, path]);
    for (let d = 0; d < DOCS; d += 1) {
      const path = `${d % 10 === 0 ? "finance" : "docs"}/d${d}.md`;
      texts.set(path, document(d));
      tree.push([path, `b${d}`]);
    }
    const kiwiToml = GOVERNANCE[".kiwi/kiwi.toml"];
    const plan = engine.build.plan(null, { tree, governance: GOVERNANCE });
    const docs = plan.compile.map((c) =>
      engine.build.compile(c.path, utf8(texts.get(c.path) ?? ""), c.defaults, kiwiToml),
    );
    const out = engine.build.assemble(
      {
        source: "git",
        commit: "c".repeat(40),
        asOf: "2026-12-12",
        full: true,
        governance: GOVERNANCE,
        files: plan.files,
        docs: plan.compile.map((c) => ({ blob: c.blob, key: c.key })),
        removed: [],
        recordPrefixes: null,
      },
      null,
      docs,
      new Uint8Array(),
      () => new Uint8Array(),
    );
    const { manifest, segment, manifestId, segmentId } = out;
    if (manifest === null || segment === null || manifestId === null || segmentId === null) {
      throw new Error("the corpus did not build");
    }
    const shards = new WasmShardEngines(queryModule);
    const memtable: MemtableReader = {
      get: () => null,
      scan: () => [],
      count: () => 0,
      version: 0,
      changes: () => ({ rows: [], removed: [], version: 0 }),
    };
    const ref = { corpus: "bench", shard: 0 };
    const shard = await shards.open({
      ref,
      manifest: `manifests/${manifestId}`,
      segments: [`segments/${segmentId}.seg`],
      blocks: {
        size: () => segment.byteLength,
        read: (_segment, offset, length) => segment.slice(offset, offset + length),
      },
      memtable,
      loadManifest: async () => manifest,
    });
    const view = engine.view(manifest, {
      principal: "alice",
      client: "cli",
      channel: "token",
      labels: null,
    });
    const calls = [
      [
        "kiwi_search",
        { queries: ["ledger retry payout", "budget invoice", "item42"], limit: 50, budget: 32_000 },
      ],
      ["kiwi_search", { literal: "item4999" }],
      ["kiwi_search", { literal: "notes", budget: 32_000 }],
      ["kiwi_map", { budget: 32_000 }],
      ["kiwi_map", { scope: "docs/", depth: 4, budget: 32_000 }],
      ["kiwi_read", { ids: ["D-5", "D-77", "D-1500", "D-1999"], budget: 32_000 }],
      ["kiwi_trace", { id: "D-5", relation: "any" }],
    ] as const;
    let peak = 0;
    for (const [tool, request] of calls) {
      const run = engine.query.run({
        corpora: [{ layout: [[segmentId]], view: view.classes }],
        tool,
        request,
      });
      run.setSnapshot(0, engine.query.snapshot(manifest));
      for (;;) {
        const step = run.step();
        if (step.kind !== "calls") {
          expect(step.kind).toBe("done");
          break;
        }
        run.reply(step.calls.map((call) => shard.query(call.op, utf8(call.request))));
      }
      run.close();
      peak = Math.max(peak, shards.memory(ref));
      // An instance past the limit would have been dropped: it must never have to be.
      expect(shards.instances).toBe(1);
    }
    expect(peak).toBeLessThanOrEqual(PEAK_LIMIT);
    shard.close();
  },
);
