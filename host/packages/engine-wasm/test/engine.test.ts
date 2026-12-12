import { EngineError, encodeVectors, type QueryStep } from "@kiwi/engine";
import {
  PortError,
  blake3Hex,
  utf8,
  type MemtableChanges,
  type MemtableReader,
  type MemtableRow,
} from "@kiwi/ports";
import { describe, expect, it } from "vitest";
import { WasmEngine, WasmShardEngines } from "../src/index.js";
import { loadBuildModule, loadQueryModule } from "../src/node.js";

const GOVERNANCE = Object.freeze({
  KIWIOWNERS: "* label=internal owner=@docs\nb.md label=restricted\n",
  ".kiwi/policy.cedar":
    'permit (principal in Kiwi::Group::"staff", action, resource) when { resource.label == "internal" };\n' +
    'permit (principal, action == Kiwi::Action::"read", resource) when { context.client == "plugin" };\n',
  ".kiwi/principals.yaml":
    "principals:\n  - id: alice\n    groups: [staff]\n    sso: true\n    github: 7\n    emails: [Alice@Acme.test]\n" +
    "  - id: bob\n    groups: []\nclients:\n  - id: cli\n  - id: narrow\n    labels: [public]\n",
});

const DOCS = Object.freeze({
  "a.md": "---\nid: A-1\nsummary: The A document.\n---\n# A\n\nSee [b](b.md).\n",
  "b.md": "---\nid: B-1\nsummary: The B document.\n---\n# B\n\nText.\n",
});

const EMBEDDER = Object.freeze({ name: "embed", model: "m", dims: 3, network: true });

describe("the wasm engine", async () => {
  const module = await loadBuildModule();

  it("parses governance into the server's shape", () => {
    const engine = new WasmEngine(module);
    const governance = engine.governance(GOVERNANCE);
    expect(governance.labels).toEqual(["internal", "restricted"]);
    expect(governance.directory.principals[0]).toMatchObject({
      id: "alice",
      kind: "person",
      sso: true,
      github: 7,
      emails: ["alice@acme.test"],
    });
    expect(governance.directory.clients).toEqual([
      { id: "cli", labels: null, admin: false },
      { id: "narrow", labels: ["public"], admin: false },
    ]);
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

  it("addresses segments and manifests by the BLAKE3 the host checks", () => {
    const engine = new WasmEngine(module);
    const words = Array.from({ length: 6000 }, (_, i) => `w${(i * 7919) % 100_003}q${i}`);
    const big = `# Big\n\n${words.join(" ")}\n`;
    const tree: [string, string][] = [["big.md", "blob-big"]];
    const plan = engine.build.plan(null, { tree, governance: GOVERNANCE });
    const entry = plan.compile[0];
    if (entry === undefined) {
      throw new Error("nothing planned");
    }
    const doc = engine.build.compile(
      entry.path,
      new TextEncoder().encode(big),
      entry.defaults,
      null,
    );
    const out = engine.build.assemble(
      {
        source: "git",
        commit: "b".repeat(40),
        asOf: "2026-12-12",
        full: true,
        governance: GOVERNANCE,
        files: plan.files,
        docs: [{ blob: entry.blob, key: entry.key }],
        removed: [],
        recordPrefixes: null,
      },
      null,
      [doc],
      new Uint8Array(),
      () => new Uint8Array(),
    );
    expect(out.segment?.byteLength ?? 0).toBeGreaterThan(16 * 1024);
    expect(blake3Hex(out.segment ?? new Uint8Array())).toBe(out.segmentId);
    expect(blake3Hex(out.manifest ?? new Uint8Array())).toBe(out.manifestId);
    // A document claiming the path of a live one as its id is named.
    const segment = out.segment ?? new Uint8Array();
    const twin = engine.build.compile(
      "twin.md",
      new TextEncoder().encode("---\nid: big\n---\n# Twin\n"),
      entry.defaults,
      null,
    );
    expect(
      engine.build.claims(out.manifest, [twin], (_id, offset, length) =>
        segment.subarray(offset, offset + length),
      ),
    ).toEqual([{ doc: 0, key: "big", holder: "big" }]);
  });

  it("gives every engine its own instance", () => {
    const one = new WasmEngine(module);
    const two = new WasmEngine(module);
    expect(one.revision).toBe(two.revision);
    expect(one.build).not.toBe(two.build);
  });

  it("decides views by groups, the client's grant and label scopes", async () => {
    const engine = new WasmEngine(module, { query: await loadQueryModule() });
    const { manifest } = buildSnapshot(engine);
    const view = (principal: string, client: string, labels: string[] | null) =>
      engine.view(manifest, { principal, client, channel: "token", labels }).classes.length;
    expect(view("alice", "cli", null)).toBe(1);
    expect(view("bob", "cli", null)).toBe(0);
    expect(view("alice", "narrow", null)).toBe(0);
    expect(view("alice", "cli", ["restricted"])).toBe(0);
    expect(view("alice", "cli", ["internal"])).toBe(1);
    expect(engine.query.pluginClasses(manifest, EMBEDDER)).toHaveLength(2);
  });

  it("answers a stepped query over shard engines, and refuses a stale one", async () => {
    const queryModule = await loadQueryModule();
    const engine = new WasmEngine(module, { query: queryModule });
    const { manifest, manifestId, segmentId, segment } = buildSnapshot(engine);
    const memtable = new MemoryMemtable();
    const shards = new WasmShardEngines(queryModule, { denseCap: 1000 });
    const key = `segments/${segmentId}.seg`;
    const shard = await shards.open({
      ref: { corpus: "acme", shard: 0 },
      manifest: `manifests/${manifestId}`,
      segments: [key],
      blocks: {
        size: () => segment.byteLength,
        read: (_segment, offset, length) => segment.subarray(offset, offset + length),
      },
      memtable,
      loadManifest: async () => manifest,
    });
    const alice = engine.view(manifest, {
      principal: "alice",
      client: "cli",
      channel: "token",
      labels: null,
    });
    const ask = (input: Parameters<typeof engine.query.run>[0]): QueryStep => {
      const run = engine.query.run(input);
      run.setSnapshot(0, engine.query.snapshot(manifest));
      for (;;) {
        const step = run.step();
        if (step.kind !== "calls") {
          run.close();
          return step;
        }
        run.reply(
          step.calls.map((call) => {
            try {
              return shard.query(call.op, utf8(call.request));
            } catch (error) {
              return { error: error instanceof Error ? error.message : String(error) };
            }
          }),
        );
      }
    };
    const found = ask({
      corpora: [{ layout: [[segmentId]], view: alice.classes }],
      tool: "kiwi_search",
      request: { queries: ["document"] },
    });
    expect(found.kind).toBe("done");
    if (found.kind === "done") {
      const ids = (JSON.parse(found.answer) as { results: { id: string }[] }).results.map(
        (r) => r.id,
      );
      expect(ids).toEqual(["a"]);
      expect(found.audit).toMatchObject([
        { namespace: "default", sections: ["a"], degraded: false },
      ]);
    }
    expect(
      ask({
        corpora: [{ layout: [[segmentId]], view: alice.classes }],
        tool: "kiwi_read",
        request: { ids: [] },
      }),
    ).toEqual({ kind: "invalid", message: "ids must not be empty" });
    // Records reach the engine by what changed: written, replaced, then removed.
    const record = (text: string): Uint8Array =>
      engine.build.compile("z.md", utf8(`# Zebra\n\n${text}\n`), INTERNAL, null);
    const zebra = () =>
      ask({
        corpora: [
          {
            layout: [[segmentId]],
            view: alice.classes,
            memtable: 0,
            identity: { principal: "alice", client: "cli", channel: "token", labels: null },
          },
        ],
        tool: "kiwi_search",
        request: { queries: ["zebra crossing"] },
      });
    const answered = (step: QueryStep): string =>
      step.kind === "done" ? step.answer : JSON.stringify(step);
    memtable.write("z.md", 1, record("A zebra crossing."));
    expect(answered(zebra())).toContain('"id":"z"');
    memtable.write("z.md", 2, record("Another zebra crossing, wider."));
    expect(answered(zebra())).toContain("wider");
    memtable.remove("z.md");
    expect(answered(zebra())).not.toContain('"id":"z"');
    // The engine opened on an empty memtable, so every record came to it as a change.
    expect(memtable.full).toBe(0);
    // A request naming another manifest is refused as stale by the port's error.
    expect(() =>
      shard.query(
        "stats",
        utf8(JSON.stringify({ manifest: "0".repeat(64), overlay: null, request: {} })),
      ),
    ).toThrow(PortError);
    // A manifest whose bytes are not its id is refused.
    await expect(
      shards.open({
        ref: { corpus: "acme", shard: 1 },
        manifest: `manifests/${"1".repeat(64)}`,
        segments: [key],
        blocks: { size: () => 0, read: () => new Uint8Array() },
        memtable,
        loadManifest: async () => manifest,
      }),
    ).rejects.toSatisfy((error) => error instanceof PortError && error.code === "integrity");
    expect(shards.memory({ corpus: "acme", shard: 0 })).toBeGreaterThan(0);
    shard.close();
  });

  it("drops an instance past its memory limit or idle, and opens again on the next query", async () => {
    const queryModule = await loadQueryModule();
    const engine = new WasmEngine(module, { query: queryModule });
    const { manifest, manifestId, segmentId, segment } = buildSnapshot(engine);
    let now = 0;
    const context = (shard: number) => ({
      ref: { corpus: "acme", shard },
      manifest: `manifests/${manifestId}`,
      segments: [`segments/${segmentId}.seg`],
      blocks: {
        size: () => segment.byteLength,
        read: (_segment: string, offset: number, length: number) =>
          segment.subarray(offset, offset + length),
      },
      memtable: {
        get: () => null,
        scan: () => [],
        count: () => 0,
        version: 0,
        changes: () => ({ rows: [], removed: [], version: 0 }),
      },
      loadManifest: async () => manifest,
    });
    const view = engine.view(manifest, {
      principal: "alice",
      client: "cli",
      channel: "token",
      labels: null,
    });
    const stats = (shard: { query(op: string, request: Uint8Array): Uint8Array }) =>
      shard.query(
        "stats",
        utf8(
          JSON.stringify({
            manifest: manifestId,
            overlay: null,
            request: { view: view.classes, terms: ["document"] },
          }),
        ),
      );
    // Any memory is past a limit of one byte: every query ends by dropping the instance.
    const tight = new WasmShardEngines(queryModule, { maxMemory: 1, now: () => now });
    const shard = await tight.open(context(0));
    const first = stats(shard);
    expect(tight.instances).toBe(0);
    expect(stats(shard)).toEqual(first);
    // An instance unused past the idle time is dropped when another shard works.
    const idle = new WasmShardEngines(queryModule, { idleMs: 1_000, now: () => now });
    const a = await idle.open(context(0));
    const b = await idle.open(context(1));
    expect(idle.instances).toBe(2);
    now += 2_000;
    stats(b);
    expect(idle.instances).toBe(1);
    expect(stats(a)).toEqual(first);
    expect(idle.instances).toBe(2);
    // And on its own timer, when no shard is used again.
    const pending: (() => void)[] = [];
    const timed = new WasmShardEngines(queryModule, {
      idleMs: 1_000,
      now: () => now,
      schedule: (fn) => pending.push(fn),
    });
    stats(await timed.open(context(0)));
    expect(timed.instances).toBe(1);
    expect(pending).toHaveLength(1);
    now += 2_000;
    pending.shift()?.();
    expect(timed.instances).toBe(0);
    // Nothing is left to sweep, so nothing more is scheduled.
    expect(pending).toHaveLength(0);
  });
});

/** A snapshot of the fixtures, built in memory. */
function buildSnapshot(engine: WasmEngine): {
  manifest: Uint8Array;
  manifestId: string;
  segmentId: string;
  segment: Uint8Array;
} {
  const tree = [
    ...Object.keys(DOCS).map((path, i): [string, string] => [path, `blob${i}`]),
    ...Object.keys(GOVERNANCE).map((path): [string, string] => [path, `gov-${path}`]),
  ];
  const plan = engine.build.plan(null, { tree, governance: GOVERNANCE });
  const docs = plan.compile.map((c) =>
    engine.build.compile(c.path, utf8(DOCS[c.path as keyof typeof DOCS]), c.defaults, null),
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
  if (out.manifest === null || out.manifestId === null || out.segment === null) {
    throw new Error("the fixture did not build");
  }
  return {
    manifest: out.manifest,
    manifestId: out.manifestId,
    segmentId: out.segmentId ?? "",
    segment: out.segment,
  };
}

const INTERNAL = Object.freeze({ label: "internal", groups: [], owner: null });

/** A memtable in memory that tells what changed by version, and counts full reads. */
class MemoryMemtable implements MemtableReader {
  readonly #rows = new Map<string, MemtableRow & { readonly seq: number }>();
  readonly #removed = new Map<string, number>();
  version = 0;
  /** Times the whole memtable was read. */
  full = 0;

  write(path: string, version: number, body: Uint8Array): void {
    this.version += 1;
    this.#rows.set(path, {
      path,
      version,
      deleted: false,
      body,
      vector: null,
      stamp: null,
      source: null,
      seq: this.version,
    });
    this.#removed.delete(path);
  }

  remove(path: string): void {
    this.version += 1;
    this.#rows.delete(path);
    this.#removed.set(path, this.version);
  }

  get(path: string): MemtableRow | null {
    return this.#rows.get(path) ?? null;
  }

  scan(): Iterable<MemtableRow> {
    this.full += 1;
    return [...this.#rows.values()];
  }

  count(): number {
    return this.#rows.size;
  }

  changes(version: number): MemtableChanges {
    return {
      rows: [...this.#rows.values()].filter((row) => row.seq > version),
      removed: [...this.#removed].filter(([, seq]) => seq > version).map(([path]) => path),
      version: this.version,
    };
  }
}
