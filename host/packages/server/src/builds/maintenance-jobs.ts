import {
  NonRetryableError,
  type JobContext,
  type JobDefinition,
  type JsonValue,
} from "@kiwi/ports";
import { z } from "zod";
import { BlockCache } from "./blocks.js";
import { embedPassages, releaseHeld } from "./build-job.js";
import { JOB_KINDS, type BuildContext } from "./deps.js";
import {
  activate,
  manifestBytes,
  readJson,
  republish,
  stepJson,
  storeSnapshot,
  writeJson,
} from "./publish.js";

/**
 * Jobs that rewrite the served snapshot of a corpus without a new commit, under its lease,
 * and publish the result as the same commit only while that snapshot is still served:
 *
 * - **merge**: the base and its deltas become one new base (too many deltas, too many dead
 *   atoms). Merges always start from the newest manifest under the lease.
 * - **backfill**: kept documents whose vectors are missing (the embedder was unavailable),
 *   whose classes the embedder's policy now allows or denies, or whose embedder changed
 *   (turned on, off or to another model) are re-indexed from their segments with the
 *   deployment's embedder's vectors, never compiled. While the embedder stays unavailable
 *   the job retries, and the reconcile tick starts it again once the AI gate lets
 *   backfills through.
 */

const corpusInput = z.object({ corpus: z.string().min(1) });

function corpusOf(input: JsonValue): string {
  const parsed = corpusInput.safeParse(input);
  if (!parsed.success) {
    throw new NonRetryableError("the job's input is {corpus}");
  }
  return parsed.data.corpus;
}

const rewritten = z.object({
  manifest: z.string(),
  governance: z.string(),
  base: z.string(),
  generation: z.number(),
});

/** Publishes a rewritten manifest as the same commit, then hydrates and activates it. */
async function finish(
  context: BuildContext,
  job: JobContext,
  corpus: string,
  rewrite: z.infer<typeof rewritten>,
): Promise<string> {
  const info = context.deps.engine.build.manifestInfo(
    await manifestBytes(context, rewrite.manifest),
  );
  const segments = info.segments.map((s) => s.id);
  const published = await job.step("publish", () =>
    context.holding(
      corpus,
      job.id,
      async (beat) => {
        const head = await context.coordinatorOf(corpus).head();
        // Only while the snapshot it rewrote is still served.
        if (head === null || head.manifest !== rewrite.base) {
          return "0";
        }
        const pointer = await republish(
          context,
          corpus,
          beat.lease,
          head,
          rewrite.manifest,
          rewrite.governance,
        );
        return String(pointer?.generation ?? 0);
      },
      { release: true },
    ),
  );
  const generation = Number(published);
  if (generation === 0) {
    return "superseded";
  }
  await job.step("activate", async () => {
    await activate(context, corpus, rewrite.manifest, generation, segments);
    return "activated";
  });
  return `published ${rewrite.manifest}`;
}

async function runMerge(context: BuildContext, input: JsonValue, job: JobContext): Promise<string> {
  const corpus = corpusOf(input);
  const merged = await job.step("merge", () =>
    context.holding(
      corpus,
      job.id,
      async () => {
        const head = await context.coordinatorOf(corpus).head();
        if (head === null) {
          return "nothing";
        }
        const manifest = await manifestBytes(context, head.manifest);
        const info = context.deps.engine.build.manifestInfo(manifest);
        if (info.segments.length <= 1) {
          return "nothing";
        }
        const cache = new BlockCache(context.deps.blobs);
        await cache.prefetch(info.segments);
        const out = await cache.run((read) => context.deps.engine.build.merge(manifest, read));
        if (out.manifest === null || out.manifestId === null) {
          throw new Error("a merge produced no manifest");
        }
        const stored = await storeSnapshot(context, {
          segment: out.segment,
          segmentId: out.segmentId,
          manifest: out.manifest,
          manifestId: out.manifestId,
        });
        return stepJson({
          manifest: out.manifestId,
          governance: stored.governance,
          base: head.manifest,
          generation: head.generation,
        });
      },
      { release: true },
    ),
  );
  if (merged === "nothing") {
    return "nothing to merge";
  }
  return finish(context, job, corpus, rewritten.parse(JSON.parse(merged) as unknown));
}

interface BackfillState {
  readonly base: string;
  readonly generation: number;
  readonly refresh: readonly string[];
}

async function runBackfill(
  context: BuildContext,
  input: JsonValue,
  job: JobContext,
): Promise<string> {
  const corpus = corpusOf(input);
  const spec = context.embedderSpec();
  const scratch = context.scratch(job.id);
  const { blobs, engine } = context.deps;
  const planned = await job.step("plan", () =>
    context.holding(
      corpus,
      job.id,
      async () => {
        const head = await context.coordinatorOf(corpus).head();
        if (head === null) {
          return "nothing";
        }
        const manifest = await manifestBytes(context, head.manifest);
        const info = engine.build.manifestInfo(manifest);
        const tree = [
          ...info.docs.map(([path, blob]): [string, string] => [`${path}.md`, blob]),
          ...info.files.map(([path, blob]): [string, string] => [path, blob]),
        ];
        const plan = engine.build.plan(manifest, {
          tree,
          governance: info.governanceFiles,
          embedder: spec,
        });
        // A snapshot of another embedder is rewritten even when no document's vectors
        // change, so it records the deployment's embedder (and the reconcile tick stops).
        if (
          plan.refresh.length === 0 &&
          info.vectorsMissing === 0 &&
          context.embedderMatches(info.embedder)
        ) {
          return "nothing";
        }
        const state: BackfillState = {
          base: head.manifest,
          generation: head.generation,
          refresh: plan.refresh,
        };
        await writeJson(context, `${scratch}state.json`, state);
        return stepJson({ refresh: plan.refresh.length });
      },
      { release: true },
    ),
  );
  if (planned === "nothing") {
    return "nothing to backfill";
  }
  const state = await readJson<BackfillState>(context, `${scratch}state.json`);
  const embedded = await job.step("embed", async () => {
    if (spec === null) {
      await blobs.put(`${scratch}vectors.bin`, new Uint8Array());
      return stepJson({ passages: 0 });
    }
    const manifest = await manifestBytes(context, state.base);
    const passages = await new BlockCache(blobs).run((read) =>
      engine.build.keptPassages(manifest, state.refresh, spec, read),
    );
    const { vectors, missing } = await embedPassages(context, passages);
    if (missing > 0) {
      // The reconcile tick starts the backfill again once the AI gate lets it through.
      await blobs.delete([`${scratch}state.json`]);
      return "unavailable";
    }
    await blobs.put(`${scratch}vectors.bin`, vectors);
    return stepJson({ passages: passages.length });
  });
  if (embedded === "unavailable") {
    return "embedder unavailable";
  }
  const written = await job.step("backfill", () =>
    context.holding(
      corpus,
      job.id,
      async () => {
        const manifest = await manifestBytes(context, state.base);
        const vectors = (await blobs.get(`${scratch}vectors.bin`)) ?? new Uint8Array();
        const out = await new BlockCache(blobs).run((read) =>
          engine.build.backfill(manifest, spec, vectors, read),
        );
        if (out.manifest === null || out.manifestId === null) {
          throw new NonRetryableError(`the backfill was refused: ${out.keyConflicts.join("; ")}`);
        }
        const stored = await storeSnapshot(context, {
          segment: out.segment,
          segmentId: out.segmentId,
          manifest: out.manifest,
          manifestId: out.manifestId,
        });
        await blobs.delete([`${scratch}state.json`, `${scratch}vectors.bin`]);
        return stepJson({
          manifest: out.manifestId,
          governance: stored.governance,
          base: state.base,
          generation: state.generation,
        });
      },
      { release: true },
    ),
  );
  return finish(context, job, corpus, rewritten.parse(JSON.parse(written) as unknown));
}

function withRelease(
  context: BuildContext,
  run: (context: BuildContext, input: JsonValue, job: JobContext) => Promise<string>,
): JobDefinition["run"] {
  return async (input, job) => {
    try {
      return await run(context, input, job);
    } catch (error) {
      const corpus = corpusInput.safeParse(input).data?.corpus;
      if (corpus !== undefined) {
        await job.step("release", async () => {
          await releaseHeld(context, corpus, job.id);
          return "released";
        });
      }
      throw error;
    }
  };
}

export function mergeJob(context: BuildContext): JobDefinition {
  return {
    kind: JOB_KINDS.merge,
    retries: { limit: 20, delayMs: 5_000, backoff: "linear" },
    run: withRelease(context, runMerge),
  };
}

export function backfillJob(context: BuildContext): JobDefinition {
  return {
    kind: JOB_KINDS.backfill,
    retries: { limit: 10, delayMs: 30_000, backoff: "exponential" },
    run: withRelease(context, runBackfill),
  };
}
