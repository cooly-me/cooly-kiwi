import { NonRetryableError, isPortError, type JobDefinition, type JsonValue } from "@kiwi/ports";
import { z } from "zod";
import { BLOB_LAYOUT } from "../snapshots.js";
import type { OpenCheck } from "./check-job.js";
import { JOB_KINDS, type BuildContext } from "./deps.js";
import { manifestBytes, readJson, stepJson, writeJson } from "./publish.js";
import { servedGovernance } from "./records.js";

/**
 * Garbage collection, mark and sweep. The roots are every manifest a corpus published
 * within the retention (default one year, so `@rev` citations resolve), the served one
 * whatever its age, and the base manifest of every open pull request's check. Live are
 * those manifests, their governance files, their segments and their documents' compiled
 * forms. A key unreferenced at one collection is deleted only once it is still
 * unreferenced at a collection at least {@link GC_GRACE_MS} later, so what a running build,
 * check, proposal or reconcile session wrote before publishing is never taken from it.
 */

export const RETENTION_MS = 365 * 86_400_000;
export const GC_GRACE_MS = 24 * 3_600_000;

/** The prefixes a collection sweeps. Archives, dead letters and open checks are kept. */
const SWEPT = Object.freeze([
  "manifests/",
  "segments/",
  "governance/",
  "compile/",
  "builds/",
  "ingest/",
]);

const candidatesSchema = z.object({ keys: z.record(z.string(), z.number()) });

const gcInput = z.object({ retentionMs: z.number().int().min(0).optional() });

async function listAll(context: BuildContext, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await context.deps.blobs.list(prefix, {
      ...(cursor === undefined ? {} : { cursor }),
    });
    out.push(...page.keys.map((entry) => entry.key));
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out;
}

/** Every blob key a collection must keep. */
async function mark(context: BuildContext, retentionMs: number): Promise<Set<string>> {
  const now = context.deps.clock.now();
  const manifests = new Set<string>();
  const governance = await servedGovernance(context);
  const corpora = [context.corpus, ...(governance === null ? [] : [...governance.records.keys()])];
  for (const corpus of corpora) {
    const coordinator = context.coordinatorOf(corpus);
    const head = await coordinator.head();
    if (head !== null) {
      manifests.add(head.manifest);
    }
    let before: number | null = null;
    for (;;) {
      const page = await coordinator.history(before, 1000);
      for (const pointer of page) {
        if (now - pointer.publishedAt <= retentionMs) {
          manifests.add(pointer.manifest);
        }
      }
      const last = page.at(-1);
      if (page.length < 1000 || last === undefined || now - last.publishedAt > retentionMs) {
        break;
      }
      before = last.generation;
    }
  }
  for (const key of await listAll(context, BLOB_LAYOUT.openChecks(context.corpus))) {
    const open = await readJson<OpenCheck>(context, key);
    if (open.base !== null) {
      manifests.add(open.base);
    }
  }
  const live = new Set<string>();
  for (const id of manifests) {
    let bytes: Uint8Array;
    try {
      bytes = await manifestBytes(context, id);
    } catch (error) {
      if (isPortError(error, "not_found")) {
        continue;
      }
      throw error;
    }
    live.add(BLOB_LAYOUT.manifest(id));
    live.add(BLOB_LAYOUT.governance(id));
    const info = context.deps.engine.build.manifestInfo(bytes);
    for (const segment of info.segments) {
      live.add(BLOB_LAYOUT.segment(segment.id));
    }
    if (info.source === "git") {
      for (const [, , key] of info.docs) {
        live.add(BLOB_LAYOUT.compiled(key));
      }
    }
  }
  return live;
}

/** Runs one collection: answers how many keys it deleted and how many wait for the grace. */
export async function collect(
  context: BuildContext,
  options: { readonly retentionMs?: number; readonly graceMs?: number } = {},
): Promise<{ deleted: number; waiting: number; live: number }> {
  const retentionMs = options.retentionMs ?? RETENTION_MS;
  const graceMs = options.graceMs ?? GC_GRACE_MS;
  const { blobs, clock } = context.deps;
  const now = clock.now();
  const live = await mark(context, retentionMs);
  let previous: Record<string, number> = {};
  try {
    previous = candidatesSchema.parse(
      await readJson<unknown>(context, BLOB_LAYOUT.gcCandidates),
    ).keys;
  } catch (error) {
    if (!isPortError(error, "not_found") && !(error instanceof z.ZodError)) {
      throw error;
    }
  }
  const next: Record<string, number> = {};
  const doomed: string[] = [];
  for (const prefix of SWEPT) {
    for (const key of await listAll(context, prefix)) {
      if (live.has(key)) {
        continue;
      }
      const since = previous[key] ?? now;
      if (now - since >= graceMs) {
        doomed.push(key);
      } else {
        next[key] = since;
      }
    }
  }
  for (let at = 0; at < doomed.length; at += 1000) {
    await blobs.delete(doomed.slice(at, at + 1000));
  }
  await writeJson(context, BLOB_LAYOUT.gcCandidates, { keys: next });
  return { deleted: doomed.length, waiting: Object.keys(next).length, live: live.size };
}

export function gcJob(context: BuildContext): JobDefinition {
  return {
    kind: JOB_KINDS.gc,
    retries: { limit: 3, delayMs: 60_000, backoff: "exponential" },
    run: async (input: JsonValue, job) => {
      const parsed = gcInput.safeParse(input);
      if (!parsed.success) {
        throw new NonRetryableError("a collection's input is {retentionMs?}");
      }
      return job.step("collect", async () =>
        stepJson(
          await collect(context, {
            retentionMs: parsed.data.retentionMs ?? RETENTION_MS,
          }),
        ),
      );
    },
  };
}
