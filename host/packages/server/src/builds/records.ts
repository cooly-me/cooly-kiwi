import { PortError, assertCorpusName, fromUtf8 } from "@kiwi/ports";
import { z } from "zod";
import { readSettings } from "../settings.js";
import { BLOB_LAYOUT } from "../snapshots.js";
import type { BuildContext } from "./deps.js";
import { manifestBytes } from "./publish.js";

/**
 * Record corpora, declared in the knowledge repository's `kiwi.toml` and governed by its
 * files: each takes upserts and deletes through the ingest API under its path prefixes.
 *
 * ```toml
 * [records.tickets]
 * prefixes = ["tickets/"]   # every record path starts with one of them
 * max_rows = 100000         # the most records a reconcile session may count
 * ```
 */

export const DEFAULT_MAX_ROWS = 100_000;

const corpusSchema = z
  .object({
    prefixes: z
      .array(z.string().regex(/^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}\/$/, "a prefix ends with /"))
      .min(1)
      .max(64),
    max_rows: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();

export interface RecordCorpus {
  readonly name: string;
  readonly prefixes: readonly string[];
  readonly maxRows: number;
}

/** Reads `[records]`; a table that does not validate declares no record corpus. */
export function recordCorpora(
  records: unknown,
  primary: string,
): ReadonlyMap<string, RecordCorpus> {
  const out = new Map<string, RecordCorpus>();
  if (typeof records !== "object" || records === null) {
    return out;
  }
  for (const [name, value] of Object.entries(records)) {
    const parsed = corpusSchema.safeParse(value);
    try {
      assertCorpusName(name);
    } catch {
      continue;
    }
    if (!parsed.success || name === primary) {
      continue;
    }
    out.set(name, {
      name,
      prefixes: parsed.data.prefixes,
      maxRows: parsed.data.max_rows ?? DEFAULT_MAX_ROWS,
    });
  }
  return out;
}

/** The governance served for the primary corpus, which its record corpora use too. */
export interface ServedGovernance {
  readonly manifest: string;
  readonly files: Readonly<Record<string, string>>;
  readonly records: ReadonlyMap<string, RecordCorpus>;
}

const filesSchema = z.record(z.string(), z.string());

export async function servedGovernance(context: BuildContext): Promise<ServedGovernance | null> {
  const head = await context.coordinatorOf(context.corpus).head();
  if (head === null) {
    return null;
  }
  const cached = await context.deps.blobs.get(BLOB_LAYOUT.governance(head.manifest));
  let files: Readonly<Record<string, string>>;
  const parsed = cached === null ? null : filesSchema.safeParse(JSON.parse(fromUtf8(cached)));
  if (parsed?.success === true) {
    files = parsed.data;
  } else {
    files = context.deps.engine.build.manifestInfo(
      await manifestBytes(context, head.manifest),
    ).governanceFiles;
  }
  let records: ReadonlyMap<string, RecordCorpus>;
  try {
    records = recordCorpora(readSettings(files[".kiwi/kiwi.toml"] ?? "").records, context.corpus);
  } catch {
    records = new Map();
  }
  return { manifest: head.manifest, files, records };
}

/** The record corpus `name` of the served governance; `not_found` when it declares none. */
export async function recordCorpus(
  context: BuildContext,
  name: string,
): Promise<{ governance: ServedGovernance; corpus: RecordCorpus }> {
  const governance = await servedGovernance(context);
  const corpus = governance?.records.get(name);
  if (governance === null || corpus === undefined) {
    throw new PortError("not_found", `${name} is not a record corpus`);
  }
  return { governance, corpus };
}
