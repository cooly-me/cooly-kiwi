import { describe, expect, it } from "vitest";
import { utf8 } from "@kiwi/ports";
import { UNIDENTIFIED_CLIENT } from "../src/index.js";
import {
  FakeEngine,
  decodeFakeManifest,
  fakeCandidates,
  fuseCandidates,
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

  it("narrows a view by the client's grant and the credential's labels", () => {
    const view = (client: string, labels: string[] | null) =>
      engine.view(governance, { principal: "alice", client, channel: "oauth", labels }).labels;
    expect(view("claude-code", null)).toEqual(["finance", "internal", "public"]);
    expect(view("https://client.example/cimd.json", null)).toEqual(["public"]);
    expect(view(UNIDENTIFIED_CLIENT, null)).toEqual(["internal", "public"]);
    expect(view("https://unlisted.example/c.json", null)).toEqual(["internal", "public"]);
    expect(() =>
      engine.governance({ ".kiwi/principals.yaml": "dynamic:\n  labels: []\n" }),
    ).toThrow(/unknown key dynamic/);
    expect(view("claude-code", ["finance"])).toEqual(["finance"]);
    expect(
      engine.view(governance, {
        principal: "mallory",
        client: "claude-code",
        channel: "oauth",
        labels: null,
      }).labels,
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

    const atoms = decodeFakeManifest(out.manifest).atoms;
    const publicView = engine.view(governance, {
      principal: "alice",
      client: "https://client.example/cimd.json",
      channel: "oauth",
      labels: null,
    });
    const request = engine.query.shardRequest(publicView, "search", { queries: ["budget"] }, null);
    const shardAnswer = new TextEncoder().encode(
      JSON.stringify({
        kind: "kiwi-fake-answer",
        candidates: fakeCandidates(JSON.parse(new TextDecoder().decode(request)), atoms),
      }),
    );
    const fused = engine.query.fuse(publicView, "search", { queries: ["budget"] }, [shardAnswer]);
    expect(fused.facts.ids).toEqual(["vision"]);
    expect(fused.facts.blocked).toBe(1);
    expect(fuseCandidates(["finance"], "search", {}, []).facts.results).toBe(0);
  });
});
