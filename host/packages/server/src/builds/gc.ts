import { NonRetryableError, isPortError, type JobDefinition, type JsonValue } from "@kiwi/ports";
import { z } from "zod";
import { BLOB_LAYOUT, governanceBlob } from "../snapshots.js";
import type { Pin } from "./build-job.js";
import type { OpenCheck } from "./check-job.js";
import { JOB_KINDS, type BuildContext } from "./deps.js";
import { manifestBytes, readJson, stepJson, writeJson } from "./publish.js";
import { servedGovernance } from "./records.js";

/**
 * Garbage collection, mark and sweep. The roots are every manifest a corpus published
 * within the retention (default one year, so `@rev` citations resolve), the served one
 * whatever its age, the base manifest of every open pull request's check, and the pins of
 * running builds (the compiled documents they are about to read). Live are those manifests,
 * their governance files, their segments and their documents' compiled forms.
 *
 * A key unreferenced at one collection is deleted only once it is still unreferenced at a
 * collection at least its family's grace later, so what a running build, check, proposal
 * or reconcile session wrote before it is referenced is never taken from it; check results
 * (a cache) are kept a week. The sweep streams: each prefix is listed page by page and
 * merged, in key order, with the previous collection's record of first sightings, kept as
 * pages too, so memory holds the live set and a few pages whatever the store's size.
 */

export const RETENTION_MS = 365 * 86_400_000;
export const GC_GRACE_MS = 24 * 3_600_000;
/** How long a check's result is kept once unreferenced. */
export const CHECK_RESULT_RETENTION_MS = 7 * 86_400_000;
/** A pin older than this belongs to a job that died: it no longer protects anything. */
export const PIN_TTL_MS = 2 * 86_400_000;
const PAGE = 1000;

interface Family {
  readonly prefix: string;
  readonly graceMs: number;
  readonly sweeps?: (key: string) => boolean;
}

/** What a collection sweeps; archives, dead letters, open checks and GC's own records are kept. */
const FAMILIES: readonly Family[] = Object.freeze([
  Object.freeze({ prefix: "builds/", graceMs: GC_GRACE_MS }),
  Object.freeze({
    prefix: "checks/",
    graceMs: CHECK_RESULT_RETENTION_MS,
    sweeps: (key: string) => key.includes("/results/"),
  }),
  Object.freeze({ prefix: "compile/", graceMs: GC_GRACE_MS }),
  Object.freeze({ prefix: "governance/", graceMs: GC_GRACE_MS }),
  Object.freeze({ prefix: "ingest/", graceMs: GC_GRACE_MS }),
  Object.freeze({ prefix: "manifests/", graceMs: GC_GRACE_MS }),
  Object.freeze({ prefix: "segments/", graceMs: GC_GRACE_MS }),
]);

/** A key seen unreferenced: its family's index, the key, when it was first seen so. */
type Sighting = readonly [number, string, number];

const sightingsSchema = z.array(z.tuple([z.number().int(), z.string(), z.number()]));
const currentSchema = z.object({ run: z.number().int(), pages: z.number().int() });
const pinSchema = z.object({ at: z.number(), keys: z.array(z.string()) });

const gcInput = z.object({ retentionMs: z.number().int().min(0).optional() });

async function* listKeys(
  context: BuildContext,
  prefix: string,
  pageSize: number,
): AsyncGenerator<string> {
  let cursor: string | undefined;
  do {
    const page = await context.deps.blobs.list(prefix, {
      limit: pageSize,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const entry of page.keys) {
      yield entry.key;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
}

/** Every blob key a collection must keep. */
async function mark(
  context: BuildContext,
  now: number,
  retentionMs: number,
  pageSize: number,
): Promise<Set<string>> {
  const manifests = new Set<string>();
  const live = new Set<string>();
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
        if (now - pointer.publishedAt <= retentionMs || pointer.generation === head?.generation) {
          manifests.add(pointer.manifest);
          if (pointer.governance !== null) {
            live.add(BLOB_LAYOUT.governance(pointer.governance));
          }
        }
      }
      const last = page.at(-1);
      if (page.length < 1000 || last === undefined || now - last.publishedAt > retentionMs) {
        break;
      }
      before = last.generation;
    }
  }
  for await (const key of listKeys(context, BLOB_LAYOUT.openChecks(context.corpus), pageSize)) {
    const open = await readJson<OpenCheck>(context, key);
    if (open.base !== null) {
      manifests.add(open.base);
    }
  }
  const stale: string[] = [];
  for await (const key of listKeys(context, BLOB_LAYOUT.pins, pageSize)) {
    const pin = pinSchema.safeParse(await readJson<Pin>(context, key));
    if (!pin.success || now - pin.data.at > PIN_TTL_MS) {
      stale.push(key);
      continue;
    }
    for (const pinned of pin.data.keys) {
      live.add(pinned);
    }
  }
  await context.deps.blobs.delete(stale);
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
    const info = context.deps.engine.build.manifestInfo(bytes);
    live.add(BLOB_LAYOUT.governance(governanceBlob(info.governanceFiles).hash));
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

/** The previous collection's sightings, read page by page in key order. */
class Sightings {
  readonly #context: BuildContext;
  readonly #run: number;
  readonly #pages: number;
  #page = 0;
  #rows: readonly Sighting[] = [];
  #at = 0;

  constructor(context: BuildContext, run: number, pages: number) {
    this.#context = context;
    this.#run = run;
    this.#pages = pages;
  }

  /** When `key` (of family `family`) was first seen unreferenced, if it was. */
  async since(family: number, key: string): Promise<number | null> {
    for (;;) {
      const row = this.#rows[this.#at];
      if (row === undefined) {
        if (this.#page >= this.#pages) {
          return null;
        }
        this.#rows = sightingsSchema.parse(
          await readJson<unknown>(this.#context, BLOB_LAYOUT.gcPage(this.#run, this.#page)),
        );
        this.#page += 1;
        this.#at = 0;
        continue;
      }
      const [rowFamily, rowKey, seen] = row;
      if (rowFamily < family || (rowFamily === family && rowKey < key)) {
        this.#at += 1;
        continue;
      }
      return rowFamily === family && rowKey === key ? seen : null;
    }
  }
}

export interface CollectOptions {
  readonly retentionMs?: number;
  /** Replaces every family's grace (tests). */
  readonly graceMs?: number;
  /** The collection's time (tests). */
  readonly now?: number;
  /** Keys listed, and sightings kept, per page. */
  readonly pageSize?: number;
}

/** Runs one collection: answers how many keys it deleted and how many wait for the grace. */
export async function collect(
  context: BuildContext,
  options: CollectOptions = {},
): Promise<{ deleted: number; waiting: number; live: number }> {
  const { blobs } = context.deps;
  const now = options.now ?? context.deps.clock.now();
  const pageSize = options.pageSize ?? PAGE;
  const live = await mark(context, now, options.retentionMs ?? RETENTION_MS, pageSize);
  let current: z.infer<typeof currentSchema> | null = null;
  try {
    current = currentSchema.parse(await readJson<unknown>(context, BLOB_LAYOUT.gcCurrent));
  } catch (error) {
    if (!isPortError(error, "not_found") && !(error instanceof z.ZodError)) {
      throw error;
    }
  }
  const previous = current === null ? null : new Sightings(context, current.run, current.pages);
  const run = (current?.run ?? 0) + 1;
  let pages = 0;
  let page: Sighting[] = [];
  let doomed: string[] = [];
  let deleted = 0;
  let waiting = 0;
  const flushPage = async (): Promise<void> => {
    if (page.length > 0) {
      await writeJson(context, BLOB_LAYOUT.gcPage(run, pages), page);
      pages += 1;
      page = [];
    }
  };
  const flushDoomed = async (): Promise<void> => {
    if (doomed.length > 0) {
      await blobs.delete(doomed);
      deleted += doomed.length;
      doomed = [];
    }
  };
  for (const [index, family] of FAMILIES.entries()) {
    const grace = options.graceMs ?? family.graceMs;
    for await (const key of listKeys(context, family.prefix, pageSize)) {
      if (live.has(key) || (family.sweeps !== undefined && !family.sweeps(key))) {
        continue;
      }
      const since = (await previous?.since(index, key)) ?? now;
      if (now - since >= grace) {
        doomed.push(key);
        if (doomed.length >= pageSize) {
          await flushDoomed();
        }
      } else {
        page.push([index, key, since]);
        waiting += 1;
        if (page.length >= pageSize) {
          await flushPage();
        }
      }
    }
  }
  await flushDoomed();
  await flushPage();
  await writeJson(context, BLOB_LAYOUT.gcCurrent, { run, pages });
  if (current !== null) {
    const old: string[] = [];
    for await (const key of listKeys(context, BLOB_LAYOUT.gcRun(current.run), pageSize)) {
      old.push(key);
    }
    for (let at = 0; at < old.length; at += pageSize) {
      await blobs.delete(old.slice(at, at + pageSize));
    }
  }
  return { deleted, waiting, live: live.size };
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
