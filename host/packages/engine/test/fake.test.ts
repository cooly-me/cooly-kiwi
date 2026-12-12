import { describe, expect, it } from "vitest";
import { PortError, utf8, type MemtableReader } from "@kiwi/ports";
import { UNIDENTIFIED_CLIENT } from "../src/index.js";
import {
  FakeEngine,
  FakeShardEngineFactory,
  encodeFakeManifest,
  fakeContentId,
} from "../src/testing/index.js";

const PRINCIPALS = `
principals:
  - id: alice
    groups: [finance]
    sso: true
    github: 101
    emails: [Alice@Acme.test]
  - id: bot
    kind: agent
    owner: alice
clients:
  - id: claude-code
  - id: https://client.example/cimd.json
    labels: [public]
default_client:
  labels: [public, internal]
admins: [alice]
`;

const GOVERNANCE = {
  ".kiwi/kiwi.toml": '[corpus]\nnamespace = "acme"\n',
  ".kiwi/principals.yaml": PRINCIPALS,
  KIWIOWNERS: "* label=internal\nfinance/ label=finance\n/vision.md label=public\n",
};

describe("the fake engine", () => {
  const engine = new FakeEngine();
  const governance = engine.governance(GOVERNANCE);

  it("parses the directory, the namespace and the labels", () => {
    expect(governance.namespace).toBe("acme");
    expect(governance.labels).toEqual(["finance", "internal", "public"]);
    expect(governance.directory.principals[0]).toMatchObject({ id: "alice", github: 101 });
    expect(governance.directory.principals[0]?.emails).toEqual(["alice@acme.test"]);
    expect(governance.directory.admins).toEqual(["alice"]);
    expect(engine.governance(GOVERNANCE).id).toBe(governance.id);
  });

  const manifest = encodeFakeManifest({
    source: "git",
    commit: "c0",
    parent: null,
    governance: GOVERNANCE,
    files: [],
    segments: [],
    atoms: [],
  });

  it("narrows a view by the client's grant and the credential's labels", () => {
    const view = (client: string, labels: string[] | null) =>
      engine.view(manifest, { principal: "alice", client, channel: "oauth", labels }).classes;
    expect(view("claude-code", null)).toEqual(["finance", "internal", "public"]);
    expect(view("https://client.example/cimd.json", null)).toEqual(["public"]);
    expect(view(UNIDENTIFIED_CLIENT, null)).toEqual(["internal", "public"]);
    expect(view("https://unlisted.example/c.json", null)).toEqual(["internal", "public"]);
    expect(() =>
      engine.governance({ ".kiwi/principals.yaml": "dynamic:\n  labels: []\n" }),
    ).toThrow(/unknown key dynamic/);
    expect(view("claude-code", ["finance"])).toEqual(["finance"]);
    expect(
      engine.view(manifest, {
        principal: "mallory",
        client: "claude-code",
        channel: "oauth",
        labels: null,
      }).classes,
    ).toEqual([]);
  });

  it("builds incrementally and answers only what a view allows", () => {
    const tree: [string, string][] = [
      ["finance/budget.md", "b1"],
      ["vision.md", "v1"],
      ...Object.keys(GOVERNANCE).map((path): [string, string] => [path, `g-${path}`]),
    ];
    const plan = engine.build.plan(null, { tree, governance: GOVERNANCE });
    expect(plan.compile.map((c) => [c.path, c.defaults.label])).toEqual([
      ["finance/budget.md", "finance"],
      ["vision.md", "public"],
    ]);
    const docs = plan.compile.map((c) =>
      engine.build.compile(c.path, utf8(`# ${c.path}\nthe budget plan\n`), c.defaults, null),
    );
    const out = engine.build.assemble(
      {
        source: "git",
        commit: "c1",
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
    expect(out.keyConflicts).toEqual([]);
    if (out.manifest === null) {
      throw new Error("no manifest");
    }
    const summary = engine.manifestSummary(out.manifest);
    expect(summary.commit).toBe("c1");
    expect(summary.segments).toHaveLength(1);
    const again = engine.build.plan(out.manifest, {
      tree: [
        ["finance/budget.md", "b2"],
        ["vision.md", "v1"],
      ],
      governance: GOVERNANCE,
    });
    expect(again.compile.map((c) => c.path)).toEqual(["finance/budget.md"]);
    expect(again.reuse).toBe(1);

    const built = out.manifest;
    const publicView = engine.view(built, {
      principal: "alice",
      client: "https://client.example/cimd.json",
      channel: "oauth",
      labels: null,
    });
    const segments = summary.segments.map((id) => `segments/${id}.seg`);
    const bytes = new Map([[segments[0] ?? "", out.segment ?? new Uint8Array()]]);
    const memtable: MemtableReader = {
      get: () => null,
      scan: () => [],
      count: () => 0,
      version: 0,
      changes: () => ({ rows: [], removed: [], version: 0 }),
    };
    const shard = new FakeShardEngineFactory().open({
      ref: { corpus: "acme", shard: 0 },
      manifest: `manifests/${fakeContentId(built)}`,
      segments,
      blocks: {
        size: (segment) => bytes.get(segment)?.byteLength ?? 0,
        read: (segment, offset, length) =>
          (bytes.get(segment) ?? new Uint8Array()).subarray(offset, offset + length),
      },
      memtable,
      loadManifest: async () => built,
    });
    const run = engine.query.run({
      corpora: [{ layout: [summary.segments], view: publicView.classes }],
      tool: "kiwi_search",
      request: { queries: ["budget"] },
    });
    run.setSnapshot(0, engine.query.snapshot(built));
    const first = run.step();
    if (first.kind !== "calls") {
      throw new Error(`expected calls, got ${first.kind}`);
    }
    run.reply(first.calls.map((call) => shard.query(call.op, utf8(call.request))));
    const done = run.step();
    if (done.kind !== "done") {
      throw new Error(`expected an answer, got ${done.kind}`);
    }
    expect(JSON.parse(done.answer).results.map((r: { id: string }) => r.id)).toEqual(["vision"]);
    expect(done.audit).toEqual([
      { namespace: "acme", sections: ["vision"], blocked: 1, degraded: false },
    ]);
    // A request for another manifest is refused as stale, and the run says so.
    const stale = engine.query.run({
      corpora: [{ layout: [summary.segments], view: publicView.classes }],
      tool: "kiwi_search",
      request: { queries: ["budget"] },
    });
    stale.setSnapshot(0, engine.query.snapshot(manifest));
    const asked = stale.step();
    if (asked.kind !== "calls") {
      throw new Error("expected calls");
    }
    const refused = (() => {
      try {
        return shard.query("fake", utf8(asked.calls[0]?.request ?? ""));
      } catch (error) {
        return error;
      }
    })();
    expect(refused).toBeInstanceOf(PortError);
    stale.reply([{ error: `stale_manifest: ${(refused as Error).message}` }]);
    expect(stale.step().kind).toBe("stale");
  });
});
