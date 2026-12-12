import type { KiwiEngine } from "@kiwi/engine";
import { PortError, sha256Hex, toArrayBuffer } from "@kiwi/ports";
import { SettingsError, readSettings, type ServerSettings } from "../settings.js";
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

/**
 * The record corpora `[records]` declares (`readSettings` checked each). A record corpus
 * named as the deployment's primary corpus is an error, never dropped: the build and the
 * pull-request check refuse the governance that declares one.
 */
export function recordCorpora(
  records: ServerSettings["records"],
  primary: string,
): ReadonlyMap<string, RecordCorpus> {
  const out = new Map<string, RecordCorpus>();
  for (const [name, corpus] of Object.entries(records).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (name === primary) {
      throw new SettingsError(
        `kiwi.toml: [records.${name}] has the name of the corpus this deployment serves`,
      );
    }
    out.set(name, {
      name,
      prefixes: corpus.prefixes,
      maxRows: corpus.max_rows ?? DEFAULT_MAX_ROWS,
    });
  }
  return out;
}

/**
 * Checks a commit's governance files as a build or a pull request's check does: the engine
 * parses them (the server's `kiwi.toml` tables included), and no record corpus takes the
 * name of the corpus this deployment serves. Throws what is wrong.
 */
export function checkGovernance(
  engine: KiwiEngine,
  governance: Readonly<Record<string, string>>,
  primary: string,
): void {
  engine.governance(governance);
  recordCorpora(readSettings(governance[".kiwi/kiwi.toml"] ?? "").records, primary);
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
  const records = recordCorpora(
    readSettings(files[".kiwi/kiwi.toml"] ?? "").records,
    context.corpus,
  );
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
