import { PortError, assertCorpusName, sha256Hex, toArrayBuffer } from "@kiwi/ports";
import { z } from "zod";
import { readSettings } from "../settings.js";
import { BLOB_LAYOUT, governanceFiles } from "../snapshots.js";
import type { BuildContext } from "./deps.js";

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

/**
 * The compile stamp of a governance: what a record's compiled form depends on beside its
 * text (`KIWIOWNERS`, which gives its access, and `kiwi.toml`, which shapes its atoms). A
 * record compiled under another stamp than its snapshot's is never shown, and is compiled
 * again from its source.
 */
export function compileStamp(files: Readonly<Record<string, string>>): string {
  return sha256Hex(JSON.stringify([files.KIWIOWNERS ?? "", files[".kiwi/kiwi.toml"] ?? ""]));
}

/** A record's source, gzipped as the memtable and the blob store keep it. */
export async function packSource(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(bytes, new CompressionStream("gzip"));
}

/** A record's source from its gzipped form. */
export async function unpackSource(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(bytes, new DecompressionStream("gzip"));
}

async function pipe(
  bytes: Uint8Array,
  through: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)])
    .stream()
    .pipeThrough(through as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Compiles a record's text under `files`, through the shared compile cache (answering the
 * key it is kept under); fails when the text is not a document.
 */
export async function compileRecord(
  context: BuildContext,
  files: Readonly<Record<string, string>>,
  path: string,
  bytes: Uint8Array,
): Promise<{ readonly doc: Uint8Array; readonly key: string }> {
  const { engine, blobs } = context.deps;
  const plan = engine.build.plan(null, { tree: [[path, sha256Hex(bytes)]], governance: files });
  const entry = plan.compile[0];
  if (entry === undefined) {
    throw new Error("the record is not a document");
  }
  const key = BLOB_LAYOUT.compiled(entry.key);
  const cached = await blobs.get(key);
  if (cached !== null) {
    return { doc: cached, key };
  }
  const doc = engine.build.compile(path, bytes, entry.defaults, files[".kiwi/kiwi.toml"] ?? null);
  await blobs.put(key, doc, { ifAbsent: true });
  return { doc, key };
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

export async function servedGovernance(context: BuildContext): Promise<ServedGovernance | null> {
  const head = await context.coordinatorOf(context.corpus).head();
  if (head === null) {
    return null;
  }
  const files = await governanceFiles(context.deps.blobs, context.deps.engine, head);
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
