import { concatVectors, encodeVectors, type BuildPlan, type Passage } from "@kiwi/engine";
import {
  NonRetryableError,
  fromUtf8,
  type JobContext,
  type JobDefinition,
  type JsonValue,
} from "@kiwi/ports";
import { z } from "zod";
import { BLOB_LAYOUT } from "../snapshots.js";
import { BlockCache } from "./blocks.js";
import { JOB_KINDS, type BuildContext } from "./deps.js";
import {
  activate,
  hydrate,
  manifestBytes,
  publishCommit,
  readJson,
  stepJson,
  storeSnapshot,
  writeJson,
} from "./publish.js";

/**
 * A build of one commit of the knowledge repository: a durable job `<corpus>/<commit>` (a
 * retry after a lost race adds a suffix), one writer per corpus under the coordinator's
 * lease.
 *
 * 1. `plan`: the commit's tree from GitHub (walked by subtree when truncated), its governance
 *    files, and the engine's plan against the served manifest;
 * 2. `compile-<n>`: each planned document is looked up in the compile cache by its compile
 *    key; only misses are fetched and compiled;
 * 3. `embed`: the passages of compiled documents the embedder's policy lets it read, through
 *    the `Embedder` port on the backfill lane; an embedder that is unavailable leaves them
 *    missing, and a backfill writes them later;
 * 4. `assemble`: the delta segment and the new manifest, reading the served segments by range;
 *    a key conflict fails the build and the previous snapshot keeps serving;
 * 5. `hydrate`, `publish`, `activate`: shards load the new segments, the pointer moves forward
 *    to a descendant (or re-roots on a force-push), shards switch at its generation;
 * 6. `follow`: `kiwi.build.published`, a merge when due, a backfill when vectors are missing,
 *    and the PR checks of open pull requests, whose base moved.
 */

/** Documents compiled per step. */
const COMPILE_BATCH = 64;
/** Passages embedded per call. */
const EMBED_BATCH = 64;

const buildInput = z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/) });

interface BuildState {
  readonly commit: string;
  /** The served commit and manifest the plan was made against. */
  readonly from: string | null;
  readonly previous: string | null;
  readonly governance: Record<string, string>;
  readonly plan: BuildPlan;
  readonly asOf: string;
}

const assembled = z.object({
  manifest: z.string(),
  mergeDue: z.boolean(),
  vectorsMissing: z.number(),
  lintErrors: z.number(),
  lintAdded: z.number(),
});

/** Every governance file a tree may hold. */
export const GOVERNANCE_FILES = Object.freeze([
  ".kiwi/kiwi.toml",
  ".kiwi/policy.cedar",
  ".kiwi/policy.tests.yaml",
  ".kiwi/principals.yaml",
  "KIWIOWNERS",
]);

/** A tree read from GitHub: every blob, and the governance files' text. */
export async function readTree(
  context: BuildContext,
  commit: string,
): Promise<{ tree: [string, string][]; governance: Record<string, string> }> {
  const forge = await context.forge();
  const entries = await forge.tree((await forge.commit(commit)).tree);
  const tree: [string, string][] = entries
    .filter((entry) => entry.type === "blob")
    .map((entry) => [entry.path, entry.sha]);
  const governance: Record<string, string> = {};
  for (const [path, sha] of tree) {
    if (GOVERNANCE_FILES.includes(path)) {
      governance[path] = fromUtf8(await forge.blob(sha));
    }
  }
  return { tree, governance };
}

/** Compiles the planned documents the cache lacks; answers `[hits, misses]`. */
export async function compileMissing(
  context: BuildContext,
  entries: BuildPlan["compile"],
  kiwiToml: string | null,
): Promise<[number, number]> {
  const { blobs, engine } = context.deps;
  let hits = 0;
  let misses = 0;
  for (const entry of entries) {
    const key = BLOB_LAYOUT.compiled(entry.key);
    if ((await blobs.head(key)) !== null) {
      hits += 1;
      continue;
    }
    const bytes = await (await context.forge()).blob(entry.blob);
    let doc: Uint8Array;
    try {
      doc = engine.build.compile(entry.path, bytes, entry.defaults, kiwiToml);
    } catch (error) {
      throw new NonRetryableError(error instanceof Error ? error.message : String(error));
    }
    await blobs.put(key, doc, { ifAbsent: true });
    misses += 1;
  }
  return [hits, misses];
}

/** The compiled documents of a plan, from the compile cache. */
export async function compiledDocs(
  context: BuildContext,
  entries: BuildPlan["compile"],
): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (const entry of entries) {
    const bytes = await context.deps.blobs.get(BLOB_LAYOUT.compiled(entry.key));
    if (bytes === null) {
      throw new Error(`compiled document ${entry.key} left the cache`);
    }
    out.push(bytes);
  }
  return out;
}

/**
 * Embeds passages on the backfill lane. Stops at the first degraded answer: what was not
 * embedded stays missing.
 */
export async function embedPassages(
  context: BuildContext,
  passages: readonly Passage[],
): Promise<{ vectors: Uint8Array; missing: number }> {
  const embedder = context.deps.embedder;
  if (embedder === null || passages.length === 0) {
    return { vectors: new Uint8Array(), missing: passages.length };
  }
  const parts: Uint8Array[] = [];
  let done = 0;
  for (let at = 0; at < passages.length; at += EMBED_BATCH) {
    const batch = passages.slice(at, at + EMBED_BATCH);
    const result = await embedder.port.embed(
      batch.map((p) => p.text),
      { kind: "document", lane: "backfill" },
    );
    if (result.status !== "ok") {
      break;
    }
    parts.push(
      encodeVectors(batch.map((p, i) => ({ hash: p.hash, vector: result.vectors[i] ?? [] }))),
    );
    done += batch.length;
  }
  return { vectors: concatVectors(parts), missing: passages.length - done };
}

async function runBuild(context: BuildContext, input: JsonValue, job: JobContext): Promise<string> {
  const parsed = buildInput.safeParse(input);
  if (!parsed.success) {
    throw new NonRetryableError("a build's input is {commit}");
  }
  const { commit } = parsed.data;
  const { blobs, engine } = context.deps;
  const scratch = context.scratch(job.id);
  const stateKey = `${scratch}state.json`;
  const vectorsKey = `${scratch}vectors.bin`;
  const coordinator = context.coordinatorOf(context.corpus);

  const planned = await job.step("plan", async () => {
    const lease = await context.lease(context.corpus, job.id);
    const head = await coordinator.head();
    if (head?.commit === commit) {
      await coordinator.releaseLease(lease);
      return "served";
    }
    const { tree, governance } = await readTree(context, commit);
    try {
      engine.governance(governance);
    } catch (error) {
      throw new NonRetryableError(
        `invalid governance: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const previous = head === null ? null : await manifestBytes(context, head.manifest);
    const plan = engine.build.plan(previous, {
      tree,
      governance,
      embedder: context.embedderSpec(),
    });
    const state: BuildState = {
      commit,
      from: head?.commit ?? null,
      previous: head?.manifest ?? null,
      governance,
      plan,
      asOf: context.today(),
    };
    await writeJson(context, stateKey, state);
    return stepJson({ compile: plan.compile.length, reuse: plan.reuse });
  });
  if (planned === "served") {
    return "served";
  }
  const state = await readJson<BuildState>(context, stateKey);
  const kiwiToml = state.governance[".kiwi/kiwi.toml"] ?? null;

  for (let at = 0, batch = 0; at < state.plan.compile.length; at += COMPILE_BATCH, batch += 1) {
    const entries = state.plan.compile.slice(at, at + COMPILE_BATCH);
    await job.step(`compile-${batch}`, async () => {
      await context.lease(context.corpus, job.id);
      const [hits, misses] = await compileMissing(context, entries, kiwiToml);
      return stepJson({ hits, misses });
    });
  }

  await job.step("embed", async () => {
    const spec = context.embedderSpec();
    if (spec === null) {
      return stepJson({ passages: 0 });
    }
    const docs = await compiledDocs(context, state.plan.compile);
    const passages = docs.flatMap((doc) => engine.build.passages(doc, state.governance, spec));
    const { vectors, missing } = await embedPassages(context, passages);
    await blobs.put(vectorsKey, vectors);
    return stepJson({ passages: passages.length, missing });
  });

  const result = assembled.parse(
    JSON.parse(
      await job.step("assemble", async () => {
        await context.lease(context.corpus, job.id);
        const docs = await compiledDocs(context, state.plan.compile);
        const vectors = (await blobs.get(vectorsKey)) ?? new Uint8Array();
        const previous =
          state.previous === null ? null : await manifestBytes(context, state.previous);
        const out = await new BlockCache(blobs).run((read) =>
          engine.build.assemble(
            {
              source: "git",
              commit,
              asOf: state.asOf,
              full: state.plan.full,
              governance: state.governance,
              files: state.plan.files,
              docs: state.plan.compile.map((entry) => ({ blob: entry.blob, key: entry.key })),
              removed: state.plan.removed,
              recordPrefixes: null,
              embedder: context.embedderSpec(),
            },
            previous,
            docs,
            vectors,
            read,
          ),
        );
        if (out.manifest === null || out.manifestId === null) {
          throw new NonRetryableError(`duplicate ids: ${out.keyConflicts.join("; ")}`);
        }
        const info = await storeSnapshot(context, {
          segment: out.segment,
          segmentId: out.segmentId,
          manifest: out.manifest,
          manifestId: out.manifestId,
        });
        return stepJson({
          manifest: info.id,
          mergeDue: out.mergeDue,
          vectorsMissing: out.vectorsMissing,
          lintErrors: info.lint.errors,
          lintAdded: out.lintAdded.length,
        });
      }),
    ) as unknown,
  );
  const info = engine.build.manifestInfo(await manifestBytes(context, result.manifest));
  const segments = info.segments.map((segment) => segment.id);

  await job.step("hydrate", async () =>
    stepJson({ bytes: await hydrate(context, context.corpus, segments) }),
  );

  const published = await job.step("publish", async () => {
    const lease = await context.lease(context.corpus, job.id);
    const outcome = await publishCommit(context, lease, {
      from: state.from,
      commit,
      manifest: result.manifest,
    });
    await coordinator.releaseLease(lease);
    switch (outcome.outcome) {
      case "published":
        return stepJson({
          generation: outcome.pointer.generation,
          rerooted: outcome.rerooted,
        });
      case "superseded":
        return stepJson({ superseded: true });
      case "moved": {
        // The lease lapsed and another job published meanwhile: build again on the new head.
        const retry = `${context.corpus}/${commit}/g${outcome.head?.generation ?? 0}`;
        if (retry !== job.id) {
          await context.deps.jobs.start(JOB_KINDS.build, retry, { commit });
        }
        return stepJson({ restarted: retry });
      }
    }
  });
  const publication = z
    .object({
      generation: z.number().optional(),
      rerooted: z.boolean().optional(),
      superseded: z.boolean().optional(),
      restarted: z.string().optional(),
    })
    .parse(JSON.parse(published) as unknown);
  if (publication.generation === undefined) {
    await job.step("clean", async () => {
      await blobs.delete([stateKey, vectorsKey]);
      return "cleaned";
    });
    return publication.restarted === undefined
      ? "superseded"
      : `restarted ${publication.restarted}`;
  }
  const generation = publication.generation;

  await job.step("activate", async () => {
    await activate(context, context.corpus, result.manifest, generation, segments);
    return "activated";
  });

  await job.step("follow", async () => {
    await context.emit("kiwi.build.published", {
      commit,
      manifest: result.manifest,
      generation,
      rerooted: publication.rerooted ?? false,
      compiled: state.plan.compile.length,
      reused: state.plan.reuse,
      removed: state.plan.removed.length,
      lint_errors: result.lintErrors,
      vectors_missing: result.vectorsMissing,
    });
    if (result.lintAdded > 0) {
      await context.emit("kiwi.lint.findings", {
        commit,
        manifest: result.manifest,
        added: result.lintAdded,
      });
    }
    if (result.mergeDue) {
      await context.deps.jobs.start(JOB_KINDS.merge, `merge/${context.corpus}/${result.manifest}`, {
        corpus: context.corpus,
      });
    }
    if (result.vectorsMissing > 0 || state.plan.refresh.length > 0) {
      await context.deps.jobs.start(
        JOB_KINDS.backfill,
        `backfill/${context.corpus}/${result.manifest}`,
        { corpus: context.corpus },
      );
    }
    await recheckOpenPulls(context, result.manifest);
    await blobs.delete([stateKey, vectorsKey]);
    return "followed";
  });
  return `published ${result.manifest}`;
}

/** Starts the check of every open pull request again: its base just moved. */
export async function recheckOpenPulls(context: BuildContext, manifest: string): Promise<void> {
  const { blobs } = context.deps;
  let cursor: string | undefined;
  do {
    const page = await blobs.list(BLOB_LAYOUT.openChecks(context.corpus), {
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const entry of page.keys) {
      const open = await readJson<{ pull: number; head: string }>(context, entry.key);
      await context.deps.jobs.start(
        JOB_KINDS.check,
        `check/${context.corpus}/${open.pull}/${open.head}/${manifest}`,
        { pull: open.pull },
      );
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
}

/** Gives up the corpus lease if `holder` holds it (a job that failed). */
export async function releaseHeld(
  context: BuildContext,
  corpus: string,
  holder: string,
): Promise<void> {
  const coordinator = context.coordinatorOf(corpus);
  const lease = await coordinator.acquireLease(holder, 1_000);
  if (lease !== null) {
    await coordinator.releaseLease(lease);
  }
}

/** The build job, failing with `kiwi.build.failed` once its retries are spent. */
export function buildJob(context: BuildContext): JobDefinition {
  return {
    kind: JOB_KINDS.build,
    retries: { limit: 20, delayMs: 5_000, backoff: "linear" },
    run: async (input, job) => {
      try {
        return await runBuild(context, input, job);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await job.step("failed", async () => {
          await context.emit("kiwi.build.failed", {
            job: job.id,
            commit: buildInput.safeParse(input).data?.commit ?? null,
            error: message.slice(0, 2000),
          });
          await releaseHeld(context, context.corpus, job.id);
          return "reported";
        });
        throw error;
      }
    },
  };
}
