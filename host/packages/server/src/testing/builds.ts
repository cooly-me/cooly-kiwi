import type { KiwiEngine } from "@kiwi/engine";
import {
  NoopTelemetry,
  isPortError,
  fromUtf8,
  sha256,
  utf8,
  type BlobStore,
  type CorpusCoordinator,
  type EmbedOptions,
  type EmbedResult,
  type Embedder,
  type JobStatus,
  type ShardHost,
} from "@kiwi/ports";
import { describe, expect, it } from "vitest";
import { collect, manifestBytes, type BuildOrchestration } from "../builds/index.js";
import type { IngestAnswer } from "../builds/ingest.js";
import { OWNER_REVIEW_LABEL, OWNER_REVIEW_NOTICE } from "../builds/proposals.js";
import { ToolRefusal } from "../mcp/calls.js";
import type { ProposeArgs } from "../mcp/schemas.js";
import type { CallScope, ToolAnswer } from "../orchestration.js";
import { CursorSeal } from "../query/cursors.js";
import { BLOB_LAYOUT, Snapshots } from "../snapshots.js";
import { AUDIT_SHARD } from "../telemetry/audit.js";
import type { FakeGitHub } from "./github.js";

/**
 * The build orchestration's behaviour on an adapter, against a fake GitHub and the real
 * engine: builds of pushes (incremental through the compile cache), force-pushes, the
 * reconcile tick, backfills, PR checks, proposals, record ingest with reconcile sessions,
 * and garbage collection. Each adapter runs it with its own ports and job runner.
 */

/**
 * An embedder for tests: deterministic vectors of its model and the text (two models give
 * two vectors for one text), and down while `down` is set.
 */
export class FakeEmbedder implements Embedder {
  readonly model: string;
  readonly dimensions = 4;
  down = false;
  calls = 0;
  /** Passages (not queries) it embedded. */
  passages = 0;
  #held: { enter: () => void; released: Promise<void> } | null = null;

  constructor(model = "fake-embed") {
    this.model = model;
  }

  /** Holds the next call until `release`; `entered` resolves once it is made. */
  hold(): { entered: Promise<void>; release: () => void } {
    let enter = (): void => {};
    let release = (): void => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#held = { enter, released };
    return { entered, release };
  }

  async embed(texts: readonly string[], options?: EmbedOptions): Promise<EmbedResult> {
    this.calls += 1;
    const held = this.#held;
    if (held !== null) {
      this.#held = null;
      held.enter();
      await held.released;
    }
    if (this.down) {
      return { status: "degraded", reason: "unavailable", retryAfterMs: null };
    }
    if (options?.kind === "document") {
      this.passages += texts.length;
    }
    return {
      status: "ok",
      vectors: texts.map((text) => {
        const digest = sha256(utf8(`${this.model}\n${text}`));
        const vector = Float32Array.from(digest.slice(0, 4), (byte) => byte / 255 - 0.5);
        const norm = Math.hypot(...vector) || 1;
        return vector.map((v) => v / norm);
      }),
    };
  }
}

export interface BuildHarness {
  readonly corpus: string;
  readonly github: FakeGitHub;
  readonly embedder: FakeEmbedder;
  readonly orchestration: BuildOrchestration;
  readonly engine: KiwiEngine;
  readonly blobs: BlobStore;
  readonly coordinator: CorpusCoordinator;
  readonly shards: ShardHost;
  /** Waits until a job succeeded or failed. */
  settle(id: string): Promise<JobStatus>;
}

export const BUILD_GOVERNANCE = Object.freeze({
  KIWIOWNERS: "* label=internal owner=@docs\nsecret/** label=restricted owner=@security\n",
  ".kiwi/policy.cedar":
    'permit (principal in Kiwi::Group::"staff", action, resource) when { resource.label == "internal" };\n' +
    'permit (principal in Kiwi::Group::"finance", action, resource) when { resource.label == "restricted" };\n' +
    'permit (principal, action == Kiwi::Action::"read", resource) when { context.client == "plugin" && resource.label == "internal" };\n',
  ".kiwi/principals.yaml":
    "principals:\n" +
    "  - id: alice\n    name: Alice\n    groups: [staff, finance]\n    sso: true\n" +
    "  - id: bob\n    name: Bob\n    groups: [staff]\n    sso: true\n" +
    "  - id: ingest-bot\n    kind: agent\n    owner: alice\n    groups: [staff]\n" +
    "clients:\n  - id: cli\n",
  ".kiwi/kiwi.toml": '[records.tickets]\nprefixes = ["tickets/"]\nmax_rows = 3\n',
});

export const BUILD_DOCS = Object.freeze({
  "guide/a.md":
    "---\nid: A-1\nsummary: The A guide.\n---\n# A\n\nIntro text.\n\n## Public\n\nVisible text for staff.\n\n## Money {label=restricted}\n\nSecret numbers.\n",
  "guide/b.md": "---\nid: B-1\nsummary: The B guide.\n---\n# B\n\nSee [the A guide](a.md).\n",
  "secret/s.md": "---\nid: S-1\nsummary: Secret.\n---\n# S\n\nOnly finance reads this.\n",
});

/** The product events of `type` in the corpus's audit chain. */
export async function events(
  harness: BuildHarness,
  type: string,
): Promise<Record<string, unknown>[]> {
  const batches = await harness.shards
    .shard({ corpus: harness.corpus, shard: AUDIT_SHARD })
    .auditBatches(0, 100);
  return batches
    .flatMap((batch) =>
      batch.records.map((record) => JSON.parse(fromUtf8(record)) as Record<string, unknown>),
    )
    .filter((record) => record.kind === "event" && record.type === type)
    .map((record) => record.data as Record<string, unknown>);
}

/** Pushes `sha` to `main` and waits for its build. */
export async function push(harness: BuildHarness, sha: string): Promise<JobStatus> {
  const starts = harness.orchestration.signals.route(
    harness.github.pushSignal("main", sha, crypto.randomUUID()),
  );
  expect(starts.map((s) => s.id)).toEqual([`${harness.corpus}/${sha}`]);
  for (const start of starts) {
    await harness.orchestration.context.deps.jobs.start(start.kind, start.id, start.input);
  }
  return harness.settle(`${harness.corpus}/${sha}`);
}

/** The corpus's served pointer. */
export async function head(harness: BuildHarness) {
  const pointer = await harness.coordinator.corpus(harness.corpus).head();
  expect(pointer).not.toBeNull();
  if (pointer === null) {
    throw new Error("nothing is served");
  }
  return pointer;
}

/** The summary of manifest `id`. */
export async function manifestInfo(harness: BuildHarness, id: string) {
  const bytes = await harness.blobs.get(BLOB_LAYOUT.manifest(id));
  expect(bytes).not.toBeNull();
  return harness.engine.build.manifestInfo(bytes ?? new Uint8Array());
}

/** The record corpus of a harness's deployment: its own, so storage shared between tests never mixes. */
export function tickets(harness: BuildHarness): string {
  return `${harness.corpus}-tickets`;
}

/** The fixtures' governance, declaring the harness's record corpus. */
export function governanceOf(harness: BuildHarness): Record<string, string> {
  return {
    ...BUILD_GOVERNANCE,
    ".kiwi/kiwi.toml": `[records.${tickets(harness)}]\nprefixes = ["tickets/"]\nmax_rows = 3\n`,
  };
}

/** Builds the first commit of the fixtures; answers its sha. */
async function first(harness: BuildHarness): Promise<string> {
  const sha = harness.github.commit("main", { ...governanceOf(harness), ...BUILD_DOCS });
  expect((await push(harness, sha)).state).toBe("succeeded");
  return sha;
}

async function scope(harness: BuildHarness, principal: string, call: string): Promise<CallScope> {
  const snapshot = await new Snapshots(harness.coordinator, harness.blobs, harness.engine).current(
    harness.corpus,
  );
  if (snapshot === null) {
    throw new Error("nothing is served");
  }
  const { deps } = harness.orchestration.context;
  return {
    call,
    snapshot,
    identity: { principal, client: "cli", channel: "token", labels: null },
    corpora: async () => [
      {
        name: harness.corpus,
        snapshot,
        namespace: null,
        memtable: null,
        retrieval: snapshot.settings.retrieval,
        judgedBy: null,
      },
    ],
    ports: {
      shards: harness.shards,
      shardCount: deps.config.shards,
      blobs: harness.blobs,
      coordinator: harness.coordinator,
    },
    cursors: new CursorSeal(
      { get: async () => null, require: async (name) => Promise.reject(new Error(name)) },
      deps.config,
      harness.coordinator.corpus(harness.corpus),
    ),
    telemetry: new NoopTelemetry(),
  };
}

async function propose(
  harness: BuildHarness,
  principal: string,
  call: string,
  args: ProposeArgs,
): Promise<ToolAnswer> {
  return harness.orchestration.proposals.propose(
    await scope(harness, principal, call),
    {
      principal,
      name: principal === "bob" ? "Bob" : "Alice",
      identity: { principal, client: "cli", channel: "token", labels: null },
    },
    args,
  );
}

/** A write to the harness's record corpus, by `ingest-bot`. */
export function ingest(harness: BuildHarness, body: unknown): Promise<IngestAnswer> {
  return harness.orchestration.ingest.ingest(tickets(harness), "ingest-bot", body);
}

/** Waits for the flush a call started, and for any that follows, until the memtable is empty. */
export async function flushed(harness: BuildHarness, answer: IngestAnswer): Promise<void> {
  const id = answer.ok ? answer.flush : undefined;
  expect(id).toBeDefined();
  expect((await harness.settle(id ?? "")).state).toBe("succeeded");
  const memtable = harness.shards.shard({ corpus: tickets(harness), shard: 0 });
  for (let round = 0; round < 10 && (await memtable.status()).memtableRows > 0; round += 1) {
    for (const job of await harness.orchestration.reconcile()) {
      if (job.startsWith("flush/")) {
        expect((await harness.settle(job)).state).toBe("succeeded");
      }
    }
  }
  expect((await memtable.status()).memtableRows).toBe(0);
}

export function describeBuilds(name: string, make: () => Promise<BuildHarness>): void {
  describe(`builds: ${name}`, () => {
    it("builds a pushed commit and serves it on every shard", async () => {
      const harness = await make();
      const sha = await first(harness);
      const pointer = await head(harness);
      expect(pointer.commit).toBe(sha);
      const info = await manifestInfo(harness, pointer.manifest);
      expect(info.docs.map(([path]) => path)).toEqual(["guide/a", "guide/b", "secret/s"]);
      expect(info.vectorsMissing).toBe(0);
      expect(harness.embedder.calls).toBeGreaterThan(0);
      const status = await harness.shards.shard({ corpus: harness.corpus, shard: 0 }).status();
      expect(status.manifest).toBe(BLOB_LAYOUT.manifest(pointer.manifest));
      expect(status.generation).toBe(pointer.generation);
      expect(status.segments).toEqual(info.segments.map((s) => BLOB_LAYOUT.segment(s.id)));
      const published = await events(harness, "kiwi.build.published");
      expect(published).toMatchObject([{ commit: sha, manifest: pointer.manifest, compiled: 3 }]);
      // A build of many documents reads the commit's archive, not each blob, unless another
      // test of the same storage compiled them already (the compile cache is shared): the
      // archive test below holds the archive path with documents of its own.
      expect(
        harness.github.requests.filter((r) => r.includes("/tarball/")).length,
      ).toBeLessThanOrEqual(1);
      expect(
        harness.github.requests.filter((r) => /\/git\/blobs\/[0-9a-f]{40}$/.test(r)).length,
      ).toBeLessThanOrEqual(Object.keys(BUILD_GOVERNANCE).length);
      expect(pointer.governance).toMatch(/^[0-9a-f]{64}$/);
      // Building the served commit again does nothing, and leaves the lease free.
      const again = `${harness.corpus}/${sha}/again`;
      await harness.orchestration.context.deps.jobs.start("build", again, { commit: sha });
      expect(await harness.settle(again)).toMatchObject({ state: "succeeded", output: "served" });
      const lease = await harness.coordinator.corpus(harness.corpus).acquireLease("probe", 1_000);
      expect(lease).not.toBeNull();
      if (lease !== null) {
        await harness.coordinator.corpus(harness.corpus).releaseLease(lease);
      }
    });

    it("reads from the archive only files whose Git blob id is the tree's", async () => {
      const harness = await make();
      harness.github.damagedInArchive.add("guide/b.md");
      // Documents of their own, so no other test's compile cache holds them.
      const docs = Object.fromEntries(
        Object.entries(BUILD_DOCS).map(([path, text]) => [
          path,
          `${text}\nOf ${harness.corpus}.\n`,
        ]),
      );
      const sha = harness.github.commit("main", { ...governanceOf(harness), ...docs });
      expect((await push(harness, sha)).state).toBe("succeeded");
      const pointer = await head(harness);
      expect(pointer.commit).toBe(sha);
      // The governance files are read by blob before the archive; after it, the damaged file
      // alone is read again, by its blob: the others came in the archive.
      const requests = harness.github.requests;
      const archive = requests.findIndex((r) => r.includes("/tarball/"));
      expect(archive).toBeGreaterThan(0);
      const blobs = requests.slice(archive).filter((r) => r.includes("/git/blobs/"));
      expect(blobs).toHaveLength(1);
      const info = await manifestInfo(harness, pointer.manifest);
      const b = info.docs.find(([path]) => path === "guide/b");
      expect(blobs[0]).toContain(b?.[1] ?? "none");
    });

    it("compiles only what changed, and nothing the compile cache holds", async () => {
      const harness = await make();
      await first(harness);
      const blobFetches = (): number =>
        harness.github.requests.filter((r) => r.startsWith("GET") && r.includes("/git/blobs/"))
          .length;
      const governanceFiles = Object.keys(BUILD_GOVERNANCE).length;
      let before = blobFetches();
      const changed = harness.github.commit("main", {
        "guide/b.md": BUILD_DOCS["guide/b.md"].replace("See", "Read"),
      });
      expect((await push(harness, changed)).state).toBe("succeeded");
      expect(blobFetches() - before).toBe(governanceFiles + 1);
      // Back to the first text: its compile key is in the cache, so nothing compiles.
      before = blobFetches();
      const reverted = harness.github.commit("main", { "guide/b.md": BUILD_DOCS["guide/b.md"] });
      expect((await push(harness, reverted)).state).toBe("succeeded");
      expect(blobFetches() - before).toBe(governanceFiles);
      const pointer = await head(harness);
      expect(pointer).toMatchObject({ commit: reverted, generation: 3 });
      const published = await events(harness, "kiwi.build.published");
      expect(published.map((e) => e.compiled)).toEqual([3, 1, 1]);
    });

    it("re-roots on a force-push and never goes back to what the branch left", async () => {
      const harness = await make();
      const base = await first(harness);
      const later = harness.github.commit("main", { "guide/c.md": "# C\n\nLater.\n" });
      expect((await push(harness, later)).state).toBe("succeeded");
      const rewritten = harness.github.commit(
        "rewrite",
        { "guide/d.md": "# D\n\nRewritten history.\n" },
        { parent: base },
      );
      harness.github.forcePush("main", rewritten);
      expect((await push(harness, rewritten)).state).toBe("succeeded");
      expect(await head(harness)).toMatchObject({ commit: rewritten, generation: 3 });
      const info = await manifestInfo(harness, (await head(harness)).manifest);
      expect(info.docs.map(([path]) => path)).toContain("guide/d");
      expect(info.docs.map(([path]) => path)).not.toContain("guide/c");
      // A late build of the commit the branch left publishes nothing.
      const late = `${harness.corpus}/${later}/late`;
      await harness.orchestration.context.deps.jobs.start("build", late, { commit: later });
      expect(await harness.settle(late)).toMatchObject({
        state: "succeeded",
        output: "superseded",
      });
      expect((await head(harness)).commit).toBe(rewritten);
    });

    it("rebuilds a lost signal on the reconcile tick, and backfills vectors once the embedder answers", async () => {
      const harness = await make();
      await first(harness);
      harness.embedder.down = true;
      const lost = harness.github.commit("main", {
        "guide/e.md": "# E\n\nNobody signalled this.\n",
      });
      await harness.orchestration.reconcile();
      expect((await harness.settle(`${harness.corpus}/${lost}`)).state).toBe("succeeded");
      const pointer = await head(harness);
      expect(pointer.commit).toBe(lost);
      expect((await manifestInfo(harness, pointer.manifest)).vectorsMissing).toBeGreaterThan(0);
      const backfill = `backfill/${harness.corpus}/${pointer.manifest}`;
      expect(await harness.settle(backfill)).toMatchObject({ output: "embedder unavailable" });
      harness.embedder.down = false;
      await harness.orchestration.reconcile();
      expect(
        (await harness.settle(`${backfill}/${harness.orchestration.context.hour()}`)).state,
      ).toBe("succeeded");
      const filled = await head(harness);
      expect(filled).toMatchObject({ commit: lost, generation: pointer.generation + 1 });
      expect((await manifestInfo(harness, filled.manifest)).vectorsMissing).toBe(0);
    });

    it("starts again on the served snapshot when another writer moved it, and never publishes on a lost lease", async () => {
      const harness = await make();
      harness.embedder.down = true;
      await first(harness);
      const base = await head(harness);
      expect((await manifestInfo(harness, base.manifest)).vectorsMissing).toBeGreaterThan(0);
      expect(await harness.settle(`backfill/${harness.corpus}/${base.manifest}`)).toMatchObject({
        output: "embedder unavailable",
      });
      harness.embedder.down = false;
      const held = harness.embedder.hold();
      const next = harness.github.commit("main", { "guide/e.md": "# E\n\nNext.\n" });
      const job = `${harness.corpus}/${next}`;
      await harness.orchestration.context.deps.jobs.start("build", job, { commit: next });
      await held.entered;
      // The build's lease lapses to another holder of its name, and a backfill rewrites the
      // served commit while the build is still embedding.
      const corpus = harness.coordinator.corpus(harness.corpus);
      const taken = await corpus.acquireLease(job, 60_000);
      expect(taken).not.toBeNull();
      if (taken !== null) {
        await corpus.releaseLease(taken);
      }
      const backfill = `backfill/${harness.corpus}/${base.manifest}/again`;
      await harness.orchestration.context.deps.jobs.start("backfill", backfill, {
        corpus: harness.corpus,
      });
      expect((await harness.settle(backfill)).state).toBe("succeeded");
      const filled = await head(harness);
      expect(filled).toMatchObject({ commit: base.commit, generation: base.generation + 1 });
      held.release();
      const outcome = await harness.settle(job);
      expect(outcome.output).toBe(`restarted ${job}/g${filled.generation}`);
      expect((await harness.settle(`${job}/g${filled.generation}`)).state).toBe("succeeded");
      const served = await head(harness);
      expect(served.commit).toBe(next);
      expect((await manifestInfo(harness, served.manifest)).vectorsMissing).toBe(0);
      // A job the tick started may publish the served commit again: the shard follows the
      // pointer, whichever generation it is at once activated.
      const shard = harness.shards.shard({ corpus: harness.corpus, shard: 0 });
      let status = await shard.status();
      let pointer = await head(harness);
      for (let round = 0; round < 200 && status.generation !== pointer.generation; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        status = await shard.status();
        pointer = await head(harness);
      }
      expect(pointer.commit).toBe(next);
      expect(status).toMatchObject({
        manifest: BLOB_LAYOUT.manifest(pointer.manifest),
        generation: pointer.generation,
      });
    });

    it("brings shards behind their pointer to the served manifest on the reconcile tick", async () => {
      const harness = await make();
      await first(harness);
      const older = (await head(harness)).manifest;
      const next = harness.github.commit("main", { "guide/e.md": "# E\n\nNext.\n" });
      expect((await push(harness, next)).state).toBe("succeeded");
      const served = await head(harness);
      // A pointer moved whose activation never ran (here: the commit served again, with
      // the older manifest, whose blocks the shard dropped when it activated the newer).
      const corpus = harness.coordinator.corpus(harness.corpus);
      const lease = await corpus.acquireLease("probe", 60_000);
      if (lease === null) {
        throw new Error("the lease is held");
      }
      const moved = await corpus.publish({
        lease,
        from: served.commit,
        commit: served.commit,
        manifest: older,
        lineage: [],
        governance: served.governance,
      });
      await corpus.releaseLease(lease);
      expect(moved.ok).toBe(true);
      const shard = harness.shards.shard({ corpus: harness.corpus, shard: 0 });
      expect((await shard.status()).generation).toBe(served.generation);
      await harness.orchestration.reconcile();
      expect(await shard.status()).toMatchObject({
        manifest: BLOB_LAYOUT.manifest(older),
        generation: served.generation + 1,
      });
    });

    it("re-roots onto a commit with no common ancestor", async () => {
      const harness = await make();
      await first(harness);
      const unrelated = harness.github.commit(
        "orphan",
        { ...governanceOf(harness), "guide/z.md": "# Z\n\nA new history.\n" },
        { parent: null },
      );
      harness.github.forcePush("main", unrelated);
      const built = await push(harness, unrelated);
      expect(built.state).toBe("succeeded");
      expect((await head(harness)).commit).toBe(unrelated);
      expect(await events(harness, "kiwi.build.published")).toMatchObject([{}, { rerooted: true }]);
    });

    it("refuses tampered governance and manifests", async () => {
      const harness = await make();
      await first(harness);
      const pointer = await head(harness);
      const snapshots = new Snapshots(harness.coordinator, harness.blobs, harness.engine);
      expect((await snapshots.current(harness.corpus))?.governance.labels).toEqual([
        "internal",
        "restricted",
      ]);
      const governanceKey = BLOB_LAYOUT.governance(pointer.governance ?? "");
      const files = await harness.blobs.get(governanceKey);
      await harness.blobs.put(
        governanceKey,
        utf8(JSON.stringify({ KIWIOWNERS: "* label=public\n" })),
      );
      await expect(
        new Snapshots(harness.coordinator, harness.blobs, harness.engine).current(harness.corpus),
      ).rejects.toSatisfy((e) => isPortError(e, "integrity"));
      await harness.blobs.put(governanceKey, files ?? new Uint8Array());
      const bytes = await harness.blobs.get(BLOB_LAYOUT.manifest(pointer.manifest));
      await harness.blobs.put(BLOB_LAYOUT.manifest(pointer.manifest), utf8("not the manifest"));
      await expect(
        manifestBytes(harness.orchestration.context, pointer.manifest),
      ).rejects.toSatisfy((e) => isPortError(e, "integrity"));
      await harness.blobs.put(BLOB_LAYOUT.manifest(pointer.manifest), bytes ?? new Uint8Array());
    });

    it("checks pull requests against the served snapshot, again when the base moves", async () => {
      const harness = await make();
      const base = await first(harness);
      const route = async (number: number, action: string): Promise<string> => {
        const [start] = harness.orchestration.signals.route(
          harness.github.pullSignal(number, action, crypto.randomUUID()),
        );
        if (start === undefined) {
          throw new Error("the pull request signal started nothing");
        }
        await harness.orchestration.context.deps.jobs.start(start.kind, start.id, start.input);
        expect((await harness.settle(start.id)).state).toBe("succeeded");
        return start.id;
      };
      harness.github.commit(
        "broken",
        {
          "guide/c.md": "---\nid: A-1\nsummary: A clash.\n---\n# C\n\nSee [nothing](missing.md).\n",
        },
        { parent: base },
      );
      const broken = harness.github.openPull("broken");
      await route(broken, "opened");
      const failure = harness.github.checkRuns.at(-1);
      expect(failure).toMatchObject({
        conclusion: "failure",
        headSha: harness.github.branches.get("broken"),
      });
      expect(failure?.summary).toContain("duplicate id");
      expect(failure?.annotations.map((a) => a.path)).toContain("guide/c.md");
      harness.github.commit(
        "clean",
        { "guide/c.md": "---\nid: C-1\nsummary: Fine.\n---\n# C\n\nSee [A](a.md).\n" },
        { parent: base },
      );
      const clean = harness.github.openPull("clean");
      await route(clean, "opened");
      expect(harness.github.checkRuns.at(-1)).toMatchObject({ conclusion: "success" });
      // The base moves: every open pull request is checked again.
      const moved = harness.github.commit("main", { "guide/f.md": "# F\n\nMoved on.\n" });
      expect((await push(harness, moved)).state).toBe("succeeded");
      const manifest = (await head(harness)).manifest;
      const recheck = `check/${harness.corpus}/${clean}/${harness.github.branches.get("clean")}/${manifest}`;
      expect((await harness.settle(recheck)).state).toBe("succeeded");
      expect(
        harness.github.checkRuns.filter((r) => r.headSha === harness.github.branches.get("clean")),
      ).toHaveLength(2);
      const pull = harness.github.pulls.get(broken);
      if (pull !== undefined) {
        pull.state = "closed";
      }
      await route(broken, "closed");
      expect(await harness.blobs.get(BLOB_LAYOUT.openCheck(harness.corpus, broken))).toBeNull();
      expect(await harness.blobs.get(BLOB_LAYOUT.openCheck(harness.corpus, clean))).not.toBeNull();
    });

    it("proposes through the forge, decided on the author's view", async () => {
      const harness = await make();
      await first(harness);
      const call = "a".repeat(32);
      const answer = await propose(harness, "bob", call, {
        changes: [{ section: "guide/a#public", content: "Rewritten by Bob." }],
        rationale: "Clearer wording.",
      });
      const proposal = (answer.answer as { proposal: Record<string, unknown> }).proposal;
      expect(proposal).toMatchObject({
        merge: "direct",
        owner_review: false,
        files: ["guide/a.md"],
      });
      const pull = harness.github.pulls.get(proposal.number as number);
      expect(pull).toMatchObject({ draft: false, base: "main" });
      const branchHead = harness.github.branches.get(String(proposal.branch)) ?? "";
      const text = harness.github.text(branchHead, "guide/a.md") ?? "";
      expect(text).toContain("Rewritten by Bob.");
      expect(text).toContain("## Money {label=restricted}\n\nSecret numbers.");
      expect(harness.github.commits.get(branchHead)?.message).toContain("Proposed-by: Bob <bob>");
      // The same call again finds what it opened, with the section id qualified as a
      // federated answer gives it.
      await propose(harness, "bob", call, {
        changes: [{ section: "default:guide/a#public", content: "Rewritten by Bob." }],
        rationale: "Clearer wording.",
      });
      expect(harness.github.pulls.size).toBe(1);
      // A change that conflicts with what Bob cannot see goes to an owner.
      const conflict = await propose(harness, "bob", "b".repeat(32), {
        changes: [
          {
            path: "guide/a.md",
            content: "---\nid: A-1\nsummary: The A guide.\n---\n# A\n\nOnly the intro now.\n",
          },
        ],
        rationale: "Shorter.",
      });
      const conflicted = (conflict.answer as { proposal: Record<string, unknown> }).proposal;
      expect(conflicted).toMatchObject({ owner_review: true });
      // The conflict is for the audit note only: the answer and the event never carry it.
      expect(conflict.note).toContain("guide/a.md");
      expect(JSON.stringify(conflict.answer)).not.toContain("money");
      const draft = harness.github.pulls.get(conflicted.number as number);
      expect(draft).toMatchObject({
        draft: true,
        labels: [OWNER_REVIEW_LABEL],
        reviewers: ["docs"],
      });
      expect(draft?.body).toContain(OWNER_REVIEW_NOTICE);
      expect(draft?.body).not.toContain("Secret");
      await expect(
        propose(harness, "bob", "c".repeat(32), {
          changes: [{ section: "guide/a#money", content: "x" }],
          rationale: "Peeking.",
        }),
      ).rejects.toBeInstanceOf(ToolRefusal);
      const opened = await events(harness, "kiwi.proposal.opened");
      expect(opened.map((e) => e.owner_review)).toEqual([false, false, true]);
      expect(opened.map((e) => e.notes)).toEqual([0, 0, 1]);
    });

    it("ingests records, and a reconcile session deletes only when complete and counted", async () => {
      const harness = await make();
      await first(harness);
      const written = await ingest(harness, {
        op: "write",
        records: [
          { path: "tickets/1.md", version: 1, content: "# T1\n\nFirst ticket.\n" },
          { path: "tickets/2.md", version: 1, content: "# T2\n\nSecond ticket.\n" },
          { path: "elsewhere/x.md", version: 1, content: "# X\n" },
          { path: "tickets/3.md", version: 1, content: "---\naccess: public\n---\n# T3\n" },
        ],
      });
      expect(written).toMatchObject({ ok: true, applied: 2 });
      await flushed(harness, written);
      expect(written.ok && written.rejected?.map((r) => r.reason)).toEqual(["path", "access"]);
      expect((await events(harness, "kiwi.ingest.rejected")).length).toBe(2);
      const memtable = harness.shards.shard({ corpus: tickets(harness), shard: 0 });
      const served = await harness.coordinator.corpus(tickets(harness)).head();
      expect(served).not.toBeNull();
      expect((await manifestInfo(harness, served?.manifest ?? "")).docs.map(([p]) => p)).toEqual([
        "tickets/1",
        "tickets/2",
      ]);
      expect((await memtable.status()).memtableRows).toBe(0);
      const replay = await ingest(harness, {
        op: "write",
        records: [{ path: "tickets/1.md", version: 1, content: "# T1\n\nStale.\n" }],
      });
      expect(replay).toMatchObject({ ok: true, applied: 0, ignored: 1 });
      // A session that counts short deletes nothing.
      const begun = await ingest(harness, { op: "begin" });
      const session = begun.ok ? begun.session : undefined;
      expect(session).toMatch(/^[0-9a-f]{32}$/);
      const put = await ingest(harness, {
        op: "put",
        session,
        records: [{ path: "tickets/1.md", version: 2, content: "# T1\n\nUpdated.\n" }],
      });
      expect(put).toMatchObject({ ok: true, applied: 1 });
      const rows = await memtable.memtable(null, 10);
      expect(rows.map((row) => [row.path, row.vector !== null])).toEqual([["tickets/1.md", true]]);
      expect(await ingest(harness, { op: "commit", session, count: 2, version: 9 })).toMatchObject({
        ok: false,
        error: "count_mismatch",
      });
      const committed = await ingest(harness, { op: "commit", session, count: 1, version: 9 });
      expect(committed).toMatchObject({ ok: true, deleted: 1 });
      expect(await events(harness, "kiwi.reconcile.done")).toMatchObject([
        { corpus: tickets(harness), deleted: 1 },
      ]);
      await flushed(harness, committed);
      const after = await harness.coordinator.corpus(tickets(harness)).head();
      expect((await manifestInfo(harness, after?.manifest ?? "")).docs.map(([p]) => p)).toEqual([
        "tickets/1",
      ]);
      // An empty session, and one past max_rows, are refused.
      const empty = await ingest(harness, { op: "begin" });
      expect(
        await ingest(harness, {
          op: "commit",
          session: empty.ok ? empty.session : "",
          count: 0,
          version: 10,
        }),
      ).toMatchObject({ ok: false, error: "empty_session" });
      const big = await ingest(harness, { op: "begin" });
      expect(
        await ingest(harness, {
          op: "put",
          session: big.ok ? big.session : "",
          records: [1, 2, 3, 4].map((n) => ({
            path: `tickets/${n}.md`,
            version: 20,
            content: `# T${n}\n`,
          })),
        }),
      ).toMatchObject({ ok: false, error: "too_many_rows" });
      // Sessions take calls from who began them; the deny-list holds over RPC.
      const theirs = await ingest(harness, { op: "begin" });
      const stranger = await harness.orchestration.ingest.ingest(tickets(harness), "alice", {
        op: "abort",
        session: theirs.ok ? theirs.session : "",
      });
      expect(stranger).toMatchObject({ ok: false, status: 403, error: "not_your_session" });
      expect(
        await harness.orchestration.ingest.rpc(tickets(harness), "ingest-bot", { op: "begin" }),
      ).toMatchObject({ ok: true });
      await harness.coordinator
        .corpus(harness.corpus)
        .deny("principal:ingest-bot", Date.now() + 60_000, "test");
      expect(
        await harness.orchestration.ingest.rpc(tickets(harness), "ingest-bot", { op: "begin" }),
      ).toMatchObject({ ok: false, status: 403, error: "denied" });
    });

    it("refuses a record whose id another holds, and never lets it block a flush", async () => {
      const harness = await make();
      await first(harness);
      const one = await ingest(harness, {
        op: "write",
        records: [{ path: "tickets/1.md", version: 1, content: "---\nid: T-1\n---\n# One\n" }],
      });
      await flushed(harness, one);
      // At ingest: against the served records, and within one call.
      const clash = await ingest(harness, {
        op: "write",
        records: [
          { path: "tickets/2.md", version: 1, content: "---\nid: T-1\n---\n# Two\n" },
          { path: "tickets/3.md", version: 1, content: "---\nid: T-3\n---\n# Three\n" },
          { path: "tickets/4.md", version: 1, content: "---\nid: T-3\n---\n# Four\n" },
        ],
      });
      expect(clash).toMatchObject({ ok: true, applied: 1 });
      expect(clash.ok && clash.rejected?.map((r) => [r.path, r.reason])).toEqual([
        ["tickets/2.md", "id"],
        ["tickets/4.md", "id"],
      ]);
      await flushed(harness, clash);
      // Arriving in separate calls before a flush, the second is refused by the flush.
      const five = await ingest(harness, {
        op: "write",
        records: [{ path: "tickets/5.md", version: 1, content: "---\nid: T-5\n---\n# Five\n" }],
      });
      const six = await ingest(harness, {
        op: "write",
        records: [{ path: "tickets/6.md", version: 1, content: "---\nid: T-5\n---\n# Six\n" }],
      });
      expect(six).toMatchObject({ ok: true, applied: 1 });
      await flushed(harness, five);
      const served = await harness.coordinator.corpus(tickets(harness)).head();
      expect((await manifestInfo(harness, served?.manifest ?? "")).docs.map(([p]) => p)).toEqual([
        "tickets/1",
        "tickets/3",
        "tickets/5",
      ]);
      const rejected = await events(harness, "kiwi.ingest.rejected");
      expect(rejected.map((e) => [e.path, e.reason])).toEqual([
        ["tickets/2.md", "id"],
        ["tickets/4.md", "id"],
        ["tickets/6.md", "id"],
      ]);
    });

    it("collects garbage without taking what a running build or an open check needs", async () => {
      const harness = await make();
      const base = await first(harness);
      const checked = (await head(harness)).manifest;
      harness.github.commit("pr", { "guide/c.md": "# C\n\nOpen.\n" }, { parent: base });
      const number = harness.github.openPull("pr");
      const [start] = harness.orchestration.signals.route(
        harness.github.pullSignal(number, "opened", crypto.randomUUID()),
      );
      if (start === undefined) {
        throw new Error("no check started");
      }
      await harness.orchestration.context.deps.jobs.start(start.kind, start.id, start.input);
      expect((await harness.settle(start.id)).state).toBe("succeeded");
      const second = harness.github.commit("main", { "guide/g.md": "# G\n\nSecond.\n" });
      expect((await push(harness, second)).state).toBe("succeeded");
      const dropped = (await head(harness)).manifest;
      const third = harness.github.commit("main", { "guide/h.md": "# H\n\nThird.\n" });
      expect((await push(harness, third)).state).toBe("succeeded");
      const served = (await head(harness)).manifest;
      const prHead = harness.github.branches.get("pr") ?? "";
      for (const manifest of [dropped, served]) {
        const recheck = `check/${harness.corpus}/${number}/${prHead}/${manifest}`;
        expect((await harness.settle(recheck)).state).toBe("succeeded");
      }
      // A check still running on the first base: that base stays a root.
      await harness.blobs.put(
        BLOB_LAYOUT.openCheck(harness.corpus, number),
        utf8(JSON.stringify({ pull: number, head: prHead, base: checked })),
      );
      // What a running build just wrote, not yet referenced by any manifest.
      const running = BLOB_LAYOUT.segment("f".repeat(64));
      await harness.blobs.put(running, utf8("in flight"));
      const context = harness.orchestration.context;
      expect((await collect(context, { retentionMs: 0 })).deleted).toBe(0);
      expect((await collect(context, { retentionMs: 0 })).deleted).toBe(0);
      expect(await harness.blobs.head(running)).not.toBeNull();
      const swept = await collect(context, { retentionMs: 0, graceMs: 0 });
      expect(swept.deleted).toBeGreaterThan(0);
      expect(await harness.blobs.head(BLOB_LAYOUT.manifest(dropped))).toBeNull();
      expect(await harness.blobs.head(BLOB_LAYOUT.manifest(served))).not.toBeNull();
      expect(await harness.blobs.head(BLOB_LAYOUT.manifest(checked))).not.toBeNull();
      for (const segment of (await manifestInfo(harness, checked)).segments) {
        expect(await harness.blobs.head(BLOB_LAYOUT.segment(segment.id))).not.toBeNull();
      }
      // A running build's pin keeps the compiled documents it is about to read; a dead
      // job's pin protects nothing and goes; check results are swept.
      const pinned = BLOB_LAYOUT.compiled("e".repeat(64));
      const abandoned = BLOB_LAYOUT.compiled("d".repeat(64));
      const result = BLOB_LAYOUT.checkResult(harness.corpus, "a".repeat(64));
      for (const key of [pinned, abandoned, result]) {
        await harness.blobs.put(key, utf8("cached"));
      }
      const now = Date.now();
      await harness.blobs.put(
        BLOB_LAYOUT.pin("running"),
        utf8(JSON.stringify({ at: now, keys: [pinned] })),
      );
      await harness.blobs.put(
        BLOB_LAYOUT.pin("dead"),
        utf8(JSON.stringify({ at: now - 3 * 86_400_000, keys: [abandoned] })),
      );
      await collect(context, { retentionMs: 0, graceMs: 0 });
      expect(await harness.blobs.head(pinned)).not.toBeNull();
      expect(await harness.blobs.head(abandoned)).toBeNull();
      expect(await harness.blobs.head(BLOB_LAYOUT.pin("dead"))).toBeNull();
      expect(await harness.blobs.head(BLOB_LAYOUT.pin("running"))).not.toBeNull();
      expect(await harness.blobs.head(result)).toBeNull();
      await harness.blobs.delete([BLOB_LAYOUT.pin("running"), pinned]);
      // Sightings, kept page by page, remember when each key was first seen unreferenced.
      const stray = ["builds/stray-1", "builds/stray-2", "builds/stray-3"];
      for (const key of stray) {
        await harness.blobs.put(key, utf8("stray"));
      }
      const hour = 3_600_000;
      const sweep = (at: number) =>
        collect(context, { retentionMs: 0, graceMs: hour, now: at, pageSize: 2 });
      await sweep(now);
      await sweep(now + 0.9 * hour);
      for (const key of stray) {
        expect(await harness.blobs.head(key)).not.toBeNull();
      }
      await sweep(now + 1.5 * hour);
      for (const key of stray) {
        expect(await harness.blobs.head(key)).toBeNull();
      }
    });
  });
}
