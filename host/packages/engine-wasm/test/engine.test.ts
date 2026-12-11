import { EngineError, encodeVectors } from "@kiwi/engine";
import { describe, expect, it } from "vitest";
import { WasmEngine } from "../src/index.js";
import { loadBuildModule } from "../src/node.js";

const GOVERNANCE = Object.freeze({
  KIWIOWNERS: "* label=internal owner=@docs\n",
  ".kiwi/policy.cedar":
    'permit (principal in Kiwi::Group::"staff", action, resource) when { resource.label == "internal" };\n' +
    'permit (principal, action == Kiwi::Action::"read", resource) when { context.client == "plugin" };\n',
  ".kiwi/principals.yaml":
    "principals:\n  - id: alice\n    groups: [staff]\n    sso: true\n    github: 7\n    emails: [Alice@Acme.test]\nclients:\n  - id: cli\n",
});

const DOCS = Object.freeze({
  "a.md": "---\nid: A-1\nsummary: The A document.\n---\n# A\n\nSee [b](b.md).\n",
  "b.md": "---\nid: B-1\nsummary: The B document.\n---\n# B\n\nText.\n",
});

const EMBEDDER = Object.freeze({ name: "embed", model: "m", dims: 3, network: true });

describe("the wasm engine", async () => {
  const module = await loadBuildModule();

  it("parses governance into the server's shape and decides label views", () => {
    const engine = new WasmEngine(module);
    const governance = engine.governance(GOVERNANCE);
    expect(governance.labels).toEqual(["internal"]);
    expect(governance.directory.principals[0]).toMatchObject({
      id: "alice",
      kind: "person",
      sso: true,
      github: 7,
      emails: ["alice@acme.test"],
    });
    expect(governance.directory.clients).toEqual([{ id: "cli", labels: null, admin: false }]);
    const view = engine.view(governance, {
      principal: "alice",
      client: "cli",
      channel: "token",
      labels: null,
    });
    expect(view.labels).toEqual(["internal"]);
    expect(() => engine.governance({ KIWIOWNERS: "x bad=1\n" })).toThrow(EngineError);
    expect(engine.revision).toMatch(/^compile-/);
  });

  it("plans, compiles, assembles with vectors and reads its manifest back", () => {
    const engine = new WasmEngine(module);
    const tree = [
      ...Object.keys(DOCS).map((path, i): [string, string] => [path, `blob${i}`]),
      ...Object.keys(GOVERNANCE).map((path): [string, string] => [path, `gov-${path}`]),
    ];
    const plan = engine.build.plan(null, { tree, governance: GOVERNANCE, embedder: EMBEDDER });
    expect(plan.full).toBe(true);
    expect(plan.compile.map((c) => c.path)).toEqual(["a.md", "b.md"]);
    const docs = plan.compile.map((c) =>
      engine.build.compile(
        c.path,
        new TextEncoder().encode(DOCS[c.path as keyof typeof DOCS]),
        c.defaults,
        null,
      ),
    );
    const first = plan.compile[0];
    expect(first).toBeDefined();
    if (first !== undefined) {
      expect(
        engine.build.compileKey({
          path: "a.md",
          bytesHash: "blob0",
          defaults: first.defaults,
          kiwiToml: null,
        }),
      ).toBe(first.key);
    }
    const passages = docs.flatMap((doc) => engine.build.passages(doc, GOVERNANCE, EMBEDDER));
    expect(passages.length).toBeGreaterThan(0);
    const vectors = encodeVectors(passages.map((p) => ({ hash: p.hash, vector: [0.5, -1, 2] })));
    const out = engine.build.assemble(
      {
        source: "git",
        commit: "a".repeat(40),
        asOf: "2026-12-12",
        full: true,
        governance: GOVERNANCE,
        files: plan.files,
        docs: plan.compile.map((c) => ({ blob: c.blob, key: c.key })),
        removed: [],
        recordPrefixes: null,
        embedder: EMBEDDER,
      },
      null,
      docs,
      vectors,
      () => {
        throw new Error("a first build reads no segment");
      },
    );
    expect(out.keyConflicts).toEqual([]);
    expect(out.vectorsMissing).toBe(0);
    const manifest = out.manifest ?? new Uint8Array();
    const info = engine.build.manifestInfo(manifest);
    expect(info.id).toBe(out.manifestId);
    expect(info.commit).toBe("a".repeat(40));
    expect(info.docs.map((d) => d[0])).toEqual(["a", "b"]);
    expect(info.segments.map((s) => s.id)).toEqual([out.segmentId]);
    expect(engine.manifestSummary(manifest).governanceFiles).toEqual(GOVERNANCE);
    const facts = engine.build.docFacts(docs[0] ?? new Uint8Array());
    expect(facts).toMatchObject({ path: "a", docId: "A-1", declaresAccess: false });
    expect(engine.build.policyTests(GOVERNANCE)).toEqual([]);
  });

  it("gives every engine its own instance", () => {
    const one = new WasmEngine(module);
    const two = new WasmEngine(module);
    expect(one.revision).toBe(two.revision);
    expect(one.build).not.toBe(two.build);
  });
});
