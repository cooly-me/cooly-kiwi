import type { Governance, KiwiEngine } from "@kiwi/engine";
import {
  PortError,
  blake3Hex,
  fromUtf8,
  getVerified,
  sha256Hex,
  utf8,
  ImmutableCache,
  type BlobStore,
  type CacheSpace,
  type CorpusCoordinator,
  type Pointer,
  type TelemetryScope,
} from "@kiwi/ports";
import { z } from "zod";
import type { CorpusSnapshot } from "./orchestration.js";
import { readSettings, type ServerSettings } from "./settings.js";

/**
 * Where snapshots live in the blob store. Builds write manifests and segments under these
 * keys; the server and the shards read them. Content ids are lower-case hex.
 */
export const BLOB_LAYOUT = Object.freeze({
  manifest: (id: string): string => `manifests/${id}`,
  /**
   * A segment by its engine id. Engine ids are BLAKE3, so the key does not end in a bare
   * hex digest, which the shard would check as SHA-256 while hydrating.
   */
  segment: (id: string): string => `segments/${id}.seg`,
  /** The engine id of a segment key, or `null` for another key. */
  segmentId: (key: string): string | null =>
    /^segments\/([0-9a-f]{64})\.seg$/.exec(key)?.[1] ?? null,
  /** A compiled document by its compile key: the compile cache builds, checks and proposals share. */
  compiled: (key: string): string => `compile/${key}`,
  /** A build job's scratch (its plan and vectors), removed when the job ends. */
  scratch: (job: string): string => `builds/${job}/`,
  /** An open pull request's latest check: its head and base manifest. */
  openCheck: (corpus: string, pull: number): string => `checks/${corpus}/open/${pull}`,
  openChecks: (corpus: string): string => `checks/${corpus}/open/`,
  /** A check's result, keyed by the hash of (head tree, base manifest). */
  checkResult: (corpus: string, key: string): string => `checks/${corpus}/results/${key}`,
  /** A flushed record's source (gzipped), kept so it can be compiled again. */
  recordSource: (corpus: string, path: string): string =>
    `records/${corpus}/sources/${sha256Hex(path)}`,
  /** A reconcile session of a record corpus: its state and the paths each put sent. */
  ingestSession: (corpus: string, session: string): string => `ingest/${corpus}/${session}/`,
  /** A running job's pin: the keys garbage collection keeps for it. */
  pin: (job: string): string => `gc/pins/${job}`,
  pins: "gc/pins/",
  /** Garbage collection's record of unreferenced keys: the current run, and its pages. */
  gcCurrent: "gc/current.json",
  gcPage: (run: number, page: number): string =>
    `gc/runs/${String(run).padStart(12, "0")}/${String(page).padStart(8, "0")}`,
  gcRun: (run: number): string => `gc/runs/${String(run).padStart(12, "0")}/`,
  /**
   * The governance files of a snapshot as JSON, under the SHA-256 of that JSON: the pointer
   * names the hash, so a request reads them (checked) and never reads a manifest.
   */
  governance: (hash: string): string => `governance/${hash}`,
  /** The NDJSON archive of a corpus's audit and event batches, by sequence number. */
  archive: (corpus: string, shard: number, seq: number): string =>
    `telemetry/${corpus}/${shard}/${String(seq).padStart(12, "0")}.ndjson`,
  archivePrefix: (corpus: string, shard: number): string => `telemetry/${corpus}/${shard}/`,
});

const filesSchema = z.record(z.string(), z.string());

/** The JSON a snapshot's governance files are kept as, and its key's hash. */
export function governanceBlob(files: Readonly<Record<string, string>>): {
  readonly bytes: Uint8Array;
  readonly hash: string;
} {
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
  const bytes = utf8(JSON.stringify(sorted));
  return { bytes, hash: sha256Hex(bytes) };
}

/**
 * The governance files a pointer serves: from their JSON, checked against the hash the
 * pointer names, or else from the manifest itself (checked against its id).
 */
export async function governanceFiles(
  blobs: BlobStore,
  engine: KiwiEngine,
  pointer: Pointer,
): Promise<Readonly<Record<string, string>>> {
  if (pointer.governance !== null) {
    const bytes = await getVerified(blobs, BLOB_LAYOUT.governance(pointer.governance));
    const parsed = filesSchema.safeParse(JSON.parse(fromUtf8(bytes)));
    if (!parsed.success) {
      throw new PortError("integrity", `governance ${pointer.governance} is not governance files`);
    }
    return parsed.data;
  }
  return engine.manifestSummary(await readManifest(blobs, pointer.manifest)).governanceFiles;
}

/** A manifest's bytes, checked against the content id they are kept under. */
export async function readManifest(blobs: BlobStore, id: string): Promise<Uint8Array> {
  const bytes = await blobs.get(BLOB_LAYOUT.manifest(id));
  if (bytes === null) {
    throw new PortError("not_found", `manifest ${id} is not in the blob store`);
  }
  // Manifests are addressed by the BLAKE3 of their bytes, as the engine computes ids.
  if (blake3Hex(bytes) !== id) {
    throw new PortError("integrity", `manifest ${id} does not match its id`);
  }
  return bytes;
}

/** A snapshot's parsed governance: what a request reads to learn who may call. */
interface ParsedGovernance {
  readonly governance: Governance;
  readonly settings: ServerSettings;
  readonly files: Readonly<Record<string, string>>;
}

/**
 * Parsed governance, by the hash its pointer names (or the manifest it was read from): the
 * same files parse to the same governance, so one parse serves every request.
 */
export const GOVERNANCE_SPACE: CacheSpace<ParsedGovernance> = Object.freeze({
  name: "governance",
  size: (parsed: ParsedGovernance) =>
    3 * Object.values(parsed.files).reduce((sum, text) => sum + text.length, 0),
});

/** A manifest's bytes by its id, checked against it once when read. */
export const MANIFEST_SPACE: CacheSpace<Uint8Array> = Object.freeze({
  name: "manifest",
  size: (bytes: Uint8Array) => bytes.byteLength,
});

/** A corpus's served snapshot with the server's settings from its governance. */
export interface ServedSnapshot extends CorpusSnapshot {
  readonly settings: ServerSettings;
  /** The governance files' text by path. */
  readonly governanceFiles: Readonly<Record<string, string>>;
}

/**
 * Resolves a corpus's served snapshot: the coordinator's pointer, then the governance of
 * the manifest it names. Every request resolves the pointer again, so a governance change
 * applies to the next request. What the pointer names is content-addressed, so the parsed
 * governance and the manifest's bytes are kept in the {@link ImmutableCache} given (the
 * isolate's on Cloudflare, the process's on Node; this instance's own by default), and a
 * request reads them from the blob store only the first time.
 */
export class Snapshots {
  readonly #coordinator: CorpusCoordinator;
  readonly #blobs: BlobStore;
  readonly #engine: KiwiEngine;
  readonly #cache: ImmutableCache;

  constructor(
    coordinator: CorpusCoordinator,
    blobs: BlobStore,
    engine: KiwiEngine,
    cache: ImmutableCache = new ImmutableCache(),
  ) {
    this.#coordinator = coordinator;
    this.#blobs = blobs;
    this.#engine = engine;
    this.#cache = cache;
  }

  /** The served snapshot of `corpus`, or `null` before its first publish. */
  async current(corpus: string, scope?: TelemetryScope): Promise<ServedSnapshot | null> {
    const head = (): Promise<Pointer | null> => this.#coordinator.corpus(corpus).head();
    const pointer = await (scope === undefined ? head() : scope.span("kiwi.pointer", {}, head));
    return pointer === null ? null : this.at(corpus, pointer, scope);
  }

  async at(corpus: string, pointer: Pointer, scope?: TelemetryScope): Promise<ServedSnapshot> {
    const governance = (): ReturnType<Snapshots["governanceOf"]> => this.governanceOf(pointer);
    const parsed = await (scope === undefined
      ? governance()
      : scope.span("kiwi.governance", {}, governance));
    const blobs = this.#blobs;
    const cache = this.#cache;
    let manifest: Uint8Array | null = null;
    return {
      corpus,
      pointer,
      governance: parsed.governance,
      settings: parsed.settings,
      governanceFiles: parsed.files,
      async manifest(): Promise<Uint8Array> {
        manifest ??= await cache.load(MANIFEST_SPACE, pointer.manifest, () =>
          readManifest(blobs, pointer.manifest),
        );
        return manifest;
      },
    };
  }

  /** The parsed governance a pointer serves. */
  governanceOf(pointer: Pointer): Promise<ParsedGovernance> {
    // The governance JSON's hash names its files; a pointer without one reads them from
    // its manifest, whose id names them as well.
    const key = pointer.governance ?? `manifest:${pointer.manifest}`;
    return this.#cache.load(GOVERNANCE_SPACE, key, async () => {
      const files = await governanceFiles(this.#blobs, this.#engine, pointer);
      const governance = this.#engine.governance(files);
      return { governance, settings: readSettings(governance.kiwiToml), files };
    });
  }
}
