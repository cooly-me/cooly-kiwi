import { GENESIS_CHAIN, sealBatch, type AuditBatch, type AuditReceipt } from "./audit.js";
import { assertBlobKey, type BlobStore } from "./blob-store.js";
import { Blake3 } from "./blake3.js";
import { contentAddressOf, toHex } from "./bytes.js";
import { PortError, check } from "./errors.js";
import {
  RPC_VERSION,
  assertRpcVersion,
  rpcResult,
  unwrapRpc,
  type RpcRequest,
  type RpcResult,
} from "./rpc.js";
import { SerialQueue } from "./serial.js";
import { Sha256 } from "./sha256.js";
import {
  asBytes,
  asNumber,
  asString,
  migrate,
  type Migration,
  type SqlRow,
  type SqlStore,
} from "./sql.js";

// ---------------------------------------------------------------------------------------
// The engine as the shard sees it. The engine (Rust compiled to wasm) is opaque here: the
// shard hands it a synchronous block reader over SQLite and the live memtable, and passes
// query bytes through. Nothing in this package depends on the engine's code.
// ---------------------------------------------------------------------------------------

/**
 * Synchronous reads of hydrated segments, backed by the shard's SQLite. A query never waits
 * on the network: the shard hydrates segments before it activates them.
 */
export interface BlockSource {
  /** The segment's size in bytes; fails with `not_found` when it is not active. */
  size(segment: string): number;
  /**
   * Exactly `length` bytes at `offset`; fails with `RangeError` when the range leaves the
   * segment and with `not_found` when the segment is not active.
   */
  read(segment: string, offset: number, length: number): Uint8Array;
}

/** One record of a record corpus, as it stands in the memtable. */
export interface MemtableRow {
  readonly path: string;
  /** The record's monotonic version, from the ingest API. */
  readonly version: number;
  /** A delete is kept as a tombstone until it is flushed into a segment. */
  readonly deleted: boolean;
  /** The compiled record (engine bytes), `null` for a tombstone. */
  readonly body: Uint8Array | null;
  /** The record's embedding (engine bytes), `null` until it is embedded. */
  readonly vector: Uint8Array | null;
  /**
   * The compile stamp of the governance the record was compiled under (opaque to the
   * shard); `null` when none was given.
   */
  readonly stamp: string | null;
  /** The record's source as written (opaque, compressed by the writer); `null` if none. */
  readonly source: Uint8Array | null;
}

/** What changed in a memtable since a version: rows written, and paths gone from it. */
export interface MemtableChanges {
  /** Rows written since, tombstones included, by path. */
  readonly rows: readonly MemtableRow[];
  /** Paths removed since (flushed, or compiled under another stamp than the active one). */
  readonly removed: readonly string[];
  /** The version these changes bring the reader to. */
  readonly version: number;
}

/**
 * The live memtable, read synchronously from the shard's SQLite. It shows a record only
 * when it was compiled under the active manifest's stamp: a record compiled under another
 * governance is left out (fails closed) until it is compiled again. Tombstones always show.
 */
export interface MemtableReader {
  get(path: string): MemtableRow | null;
  /** Every row shown, ordered by path. */
  scan(): Iterable<MemtableRow>;
  count(): number;
  /** Moves with every change of the rows, durably: equal versions, equal rows. */
  readonly version: number;
  /** What changed since `version`, for an engine that indexed the rows then. */
  changes(version: number): MemtableChanges;
}

export interface ShardEngineContext {
  readonly ref: ShardRef;
  /** The active manifest's blob key. */
  readonly manifest: string;
  /** The active segments, in the order the manifest lists them. */
  readonly segments: readonly string[];
  readonly blocks: BlockSource;
  readonly memtable: MemtableReader;
  /**
   * The active manifest's bytes, read from the blob store (`not_found` when it holds none);
   * an engine checks them against the manifest's id before it trusts them.
   */
  loadManifest(): Promise<Uint8Array>;
}

/**
 * The minimal engine surface the shard actor needs. One engine serves one shard and one
 * activated manifest; the shard opens a new one when it activates another manifest. `query`
 * is synchronous and must not keep references to buffers it was given. A query the engine
 * refuses because its request names another manifest or a memtable state the shard no
 * longer has fails with `stale_manifest`.
 */
export interface ShardEngine {
  /**
   * Runs one engine operation (`stats`, `search`, `atoms`, `map`, `literal`, …) on opaque
   * request bytes and returns opaque response bytes.
   */
  query(op: string, request: Uint8Array): Uint8Array;
  /**
   * Runs a whole read tool (the engine's stepped coordinator, `input` as the server would
   * start it) against this shard, answering each round's shard calls here and the others
   * (the embedder, the reranker) through `plugins`. Only for a call that reads this shard
   * alone: a call to another shard fails with `unsupported`. An engine without it answers
   * every read round by round.
   */
  run?(input: unknown, plugins: ShardPluginCall): Promise<ShardRunOutcome>;
  /** Releases the engine (its share of the wasm instance's memory). */
  close(): void;
}

export interface ShardEngineFactory {
  /** Opens the engine of a shard's active manifest; it may read the manifest first. */
  open(context: ShardEngineContext): ShardEngine | Promise<ShardEngine>;
}

// ---------------------------------------------------------------------------------------
// The port.
// ---------------------------------------------------------------------------------------

/** A call a shard's run makes beyond the shard: to the query embedder or the reranker. */
export interface ShardRunCall {
  readonly target: "embed" | "rerank";
  readonly op: string;
  /** The engine's request (JSON). */
  readonly request: string;
}

/** What a plugin call answers: the reply's bytes, or why it has none. */
export type ShardRunReply = Uint8Array | { readonly error: string };

export type ShardPluginCall = (call: ShardRunCall) => Promise<ShardRunReply>;

/**
 * The plugins a shard's runs reach (the deployment's query embedder and reranker, as the
 * server reaches them). A run begins with the texts it may embed (a search's queries), so
 * the embedder can start while the first round runs.
 */
export interface ShardPlugins {
  begin(prefetch: readonly string[] | null): ShardPluginCall;
}

/** How a shard's run ended: the engine's answer, or why it gave none. */
export type ShardRunOutcome =
  | {
      readonly kind: "done";
      readonly answer: string;
      readonly cursor: { readonly pointer: string; readonly payload: string } | null;
      /** Each corpus's audit part, as the engine wrote it. */
      readonly audit: readonly unknown[];
    }
  /** The request is not one the engine answers: the caller's tool error. */
  | { readonly kind: "invalid"; readonly message: string }
  /** The shard moved to another manifest meanwhile: the caller runs again. */
  | { readonly kind: "stale"; readonly message: string };

/**
 * A shard of a corpus. `corpus` is 1 to 128 characters of `A-Z a-z 0-9 . _ -`, not starting
 * with `.`; `shard` is 0 to 65535.
 */
export interface ShardRef {
  readonly corpus: string;
  readonly shard: number;
}

/**
 * Addressable single-threaded shard actors, one per `(corpus, shard)`, created on first use.
 * Each holds its hydrated segments, its memtable and its audit chain in its own SQLite.
 */
export interface ShardHost {
  shard(ref: ShardRef): ShardClient;
}

export interface ShardClient {
  /**
   * Copies segments from the blob store into the shard's SQLite. Segments already present
   * are skipped. A content-addressed key is checked against its digest with its family's
   * algorithm (`integrity`): `<id>.seg` BLAKE3, a bare hex digest SHA-256.
   */
  hydrate(segments: readonly string[]): Promise<HydrateReport>;
  /**
   * Makes `manifest` and its segments the ones queries run on, and drops every other
   * segment's blocks. Every segment must be hydrated (`not_found` otherwise). `generation`
   * is the coordinator pointer's generation that published the manifest: an activation
   * older than the active one fails with `superseded` and changes nothing, so a late caller
   * can never move a shard back; the same generation again is a no-op.
   */
  activate(
    manifest: string,
    generation: number,
    segments: readonly string[],
    stamp?: string | null,
  ): Promise<ShardStatus>;
  status(): Promise<ShardStatus>;
  /**
   * Runs an engine operation against the active manifest. Fails with `stale_manifest` when
   * `manifest` is not the active one, so a two-phase query never mixes snapshots.
   */
  query(manifest: string, op: string, request: Uint8Array): Promise<Uint8Array>;
  /**
   * Runs a whole read tool on this shard in one call ({@link ShardEngine.run}), for a call
   * that reads this shard alone: `stale_manifest` when `manifest` is not the active one,
   * `unsupported` when the shard's engine or plugins cannot (the caller then asks round by
   * round). `prefetch` names the texts the run may embed.
   */
  run(
    manifest: string,
    input: unknown,
    prefetch: readonly string[] | null,
  ): Promise<ShardRunOutcome>;
  /**
   * Applies record writes. A write applies only when its version is greater than the
   * newest version the shard has seen for the path, so replays are no-ops; a `vector`
   * write attaches an embedding to exactly that version.
   */
  ingest(writes: readonly MemtableWrite[]): Promise<IngestReport>;
  /** Memtable rows after `after` (by path), for a flush into a segment. */
  memtable(after: string | null, limit: number): Promise<readonly MemtableRow[]>;
  /**
   * Drops rows the segment of the manifest at `generation` holds, when their version did not
   * move since. That manifest must be active or older than the active one (`superseded`
   * otherwise), so a flush whose manifest was never published cannot lose records.
   */
  markFlushed(generation: number, rows: readonly FlushedRow[]): Promise<number>;
  /** Appends a hash-chained batch of audit records and returns its receipt. */
  appendAudit(records: readonly Uint8Array[]): Promise<AuditReceipt>;
  /** Batches with `seq > afterSeq`, oldest first, at most `limit` (1 to 100). */
  auditBatches(afterSeq: number, limit: number): Promise<readonly AuditBatch[]>;
  /**
   * Forgets batches up to and including `anchored`, the receipt the corpus coordinator
   * anchored (its `seq` and `chain` must match this shard's batch: `invalid_argument`
   * otherwise). Unanchored batches are never trimmed; the chain head is kept.
   */
  trimAudit(anchored: AuditReceipt): Promise<number>;
}

export interface HydrateReport {
  /** Segments fetched by this call. */
  readonly fetched: readonly string[];
  /** Segments that were already present. */
  readonly present: readonly string[];
  readonly bytes: number;
}

export interface ShardStatus {
  readonly manifest: string | null;
  /** The pointer generation of the active manifest (0 before the first activation). */
  readonly generation: number;
  readonly segments: readonly string[];
  readonly hydrated: readonly string[];
  readonly memtableRows: number;
  /** Memtable records compiled under another stamp than the active one: not shown. */
  readonly memtableStale: number;
  /** The active manifest's compile stamp, if its activation named one. */
  readonly stamp: string | null;
  /** Sequence number of the last appended audit batch (0 when none). */
  readonly auditSeq: number;
  readonly auditChain: string;
}

export type MemtableWrite =
  | {
      readonly op: "upsert";
      readonly path: string;
      readonly version: number;
      readonly body: Uint8Array;
      readonly vector?: Uint8Array | null;
      /** The compile stamp the body was compiled under. */
      readonly stamp?: string | null;
      /** The source as written, kept so the record can be compiled again. */
      readonly source?: Uint8Array | null;
    }
  | { readonly op: "delete"; readonly path: string; readonly version: number }
  | {
      readonly op: "vector";
      readonly path: string;
      readonly version: number;
      readonly vector: Uint8Array;
    }
  /** The record compiled again (another governance): its body and stamp, same version. */
  | {
      readonly op: "restamp";
      readonly path: string;
      readonly version: number;
      readonly body: Uint8Array;
      readonly stamp: string;
    };

export interface IngestReport {
  readonly applied: number;
  readonly ignored: number;
}

export interface FlushedRow {
  readonly path: string;
  readonly version: number;
}

// ---------------------------------------------------------------------------------------
// The wire protocol between a shard client and its actor (Durable Object RPC on
// Cloudflare, an in-process call on Node). Versioned per `RPC_VERSION`.
// ---------------------------------------------------------------------------------------

export interface ShardOps {
  hydrate: { args: { segments: readonly string[] }; result: HydrateReport };
  activate: {
    args: {
      manifest: string;
      generation: number;
      segments: readonly string[];
      stamp?: string | null;
    };
    result: ShardStatus;
  };
  status: { args: Record<never, never>; result: ShardStatus };
  query: { args: { manifest: string; query: string; request: Uint8Array }; result: Uint8Array };
  run: {
    args: { manifest: string; input: unknown; prefetch: readonly string[] | null };
    result: ShardRunOutcome;
  };
  ingest: { args: { writes: readonly MemtableWrite[] }; result: IngestReport };
  memtable: { args: { after: string | null; limit: number }; result: readonly MemtableRow[] };
  markFlushed: { args: { generation: number; rows: readonly FlushedRow[] }; result: number };
  appendAudit: { args: { records: readonly Uint8Array[] }; result: AuditReceipt };
  auditBatches: { args: { afterSeq: number; limit: number }; result: readonly AuditBatch[] };
  trimAudit: { args: { anchored: AuditReceipt }; result: number };
}

export type ShardOp = keyof ShardOps;

export type ShardRequest = {
  [K in ShardOp]: RpcRequest & { readonly ref: ShardRef; readonly op: K } & ShardOps[K]["args"];
}[ShardOp];

export type ShardTransport = (request: ShardRequest) => Promise<RpcResult<unknown>>;

/** The client half, shared by every adapter: it only needs a way to reach the actor. */
export class RpcShardClient implements ShardClient {
  constructor(
    readonly ref: ShardRef,
    readonly transport: ShardTransport,
  ) {
    assertShardRef(ref);
  }

  async #call<K extends ShardOp>(op: K, args: ShardOps[K]["args"]): Promise<ShardOps[K]["result"]> {
    const request = { v: RPC_VERSION, ref: this.ref, op, ...args } as ShardRequest;
    return unwrapRpc(await this.transport(request)) as ShardOps[K]["result"];
  }

  hydrate(segments: readonly string[]): Promise<HydrateReport> {
    return this.#call("hydrate", { segments });
  }
  activate(
    manifest: string,
    generation: number,
    segments: readonly string[],
    stamp: string | null = null,
  ): Promise<ShardStatus> {
    return this.#call("activate", { manifest, generation, segments, stamp });
  }
  status(): Promise<ShardStatus> {
    return this.#call("status", {});
  }
  query(manifest: string, op: string, request: Uint8Array): Promise<Uint8Array> {
    return this.#call("query", { manifest, query: op, request });
  }
  run(
    manifest: string,
    input: unknown,
    prefetch: readonly string[] | null,
  ): Promise<ShardRunOutcome> {
    return this.#call("run", { manifest, input, prefetch });
  }
  ingest(writes: readonly MemtableWrite[]): Promise<IngestReport> {
    return this.#call("ingest", { writes });
  }
  memtable(after: string | null, limit: number): Promise<readonly MemtableRow[]> {
    return this.#call("memtable", { after, limit });
  }
  markFlushed(generation: number, rows: readonly FlushedRow[]): Promise<number> {
    return this.#call("markFlushed", { generation, rows });
  }
  appendAudit(records: readonly Uint8Array[]): Promise<AuditReceipt> {
    return this.#call("appendAudit", { records });
  }
  auditBatches(afterSeq: number, limit: number): Promise<readonly AuditBatch[]> {
    return this.#call("auditBatches", { afterSeq, limit });
  }
  trimAudit(anchored: AuditReceipt): Promise<number> {
    return this.#call("trimAudit", { anchored });
  }
}

const CORPUS_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

export function assertCorpusName(corpus: string): void {
  check(CORPUS_PATTERN.test(corpus), `invalid corpus name: ${JSON.stringify(corpus)}`);
}

export function assertShardRef(ref: ShardRef): void {
  assertCorpusName(ref.corpus);
  check(Number.isInteger(ref.shard) && ref.shard >= 0 && ref.shard < 65_536, "shard is 0 to 65535");
}

/** The actor name a platform addresses a shard by. */
export function shardName(ref: ShardRef): string {
  return `${ref.corpus}/${ref.shard}`;
}

// ---------------------------------------------------------------------------------------
// The actor core: all shard logic over SQLite and the blob store. Adapters host one
// instance per shard and route `dispatch` to it.
// ---------------------------------------------------------------------------------------

/** Size of a stored block. Durable Object rows hold at most 2 MB. */
export const BLOCK_SIZE = 64 * 1024;
/** Bytes fetched from the blob store per range request while hydrating. */
export const HYDRATE_WINDOW = 4 * 1024 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
/**
 * The most bytes of records (bodies and vectors) a shard's memtable holds; past it, writes
 * are refused as `busy` until a flush drains it. Its engine indexes the whole memtable
 * whenever it changes, so this bounds that work and the memory it takes.
 */
export const MAX_MEMTABLE_BYTES = 8 * 1024 * 1024;

const SHARD_SCHEMA: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    statements: Object.freeze([
      "CREATE TABLE shard_identity (id INTEGER PRIMARY KEY CHECK (id = 1), corpus TEXT NOT NULL, shard INTEGER NOT NULL)",
      "CREATE TABLE segments (key TEXT PRIMARY KEY, size INTEGER NOT NULL, complete INTEGER NOT NULL)",
      "CREATE TABLE blocks (segment TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (segment, idx)) WITHOUT ROWID",
      "CREATE TABLE active (id INTEGER PRIMARY KEY CHECK (id = 1), manifest TEXT NOT NULL, generation INTEGER NOT NULL, segments TEXT NOT NULL)",
      "CREATE TABLE memtable (path TEXT PRIMARY KEY, version INTEGER NOT NULL, deleted INTEGER NOT NULL, body BLOB, vector BLOB) WITHOUT ROWID",
      "CREATE TABLE record_versions (path TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID",
      "CREATE TABLE audit_head (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, chain TEXT NOT NULL)",
      "CREATE TABLE audit_batches (seq INTEGER PRIMARY KEY, count INTEGER NOT NULL, root TEXT NOT NULL, prev_chain TEXT NOT NULL, chain TEXT NOT NULL)",
      "CREATE TABLE audit_records (seq INTEGER NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (seq, idx)) WITHOUT ROWID",
    ]),
  }),
  Object.freeze({
    version: 2,
    statements: Object.freeze([
      "ALTER TABLE memtable ADD COLUMN stamp TEXT",
      "ALTER TABLE memtable ADD COLUMN source BLOB",
      "ALTER TABLE memtable ADD COLUMN seq INTEGER NOT NULL DEFAULT 0",
      "CREATE INDEX memtable_seq ON memtable (seq)",
      "CREATE TABLE memtable_removed (path TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID",
      "CREATE TABLE memtable_clock (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL)",
      "ALTER TABLE active ADD COLUMN stamp TEXT",
    ]),
  }),
]);

const ROW_COLUMNS = "path, version, deleted, body, vector, stamp, source";

export class ShardCore {
  readonly #sql: SqlStore;
  readonly #blobs: BlobStore;
  readonly #engines: ShardEngineFactory;
  readonly #hydration = new SerialQueue();
  readonly #memtable: SqlMemtableReader;
  readonly #plugins: ShardPlugins | null;
  #engine: { manifest: string; engine: ShardEngine } | null = null;
  /** The engine being opened, so concurrent queries share one open. */
  #opening: { manifest: string; done: Promise<void> } | null = null;

  constructor(
    sql: SqlStore,
    blobs: BlobStore,
    engines: ShardEngineFactory,
    plugins: ShardPlugins | null = null,
  ) {
    this.#sql = sql;
    this.#blobs = blobs;
    this.#engines = engines;
    this.#plugins = plugins;
    migrate(sql, "kiwi_shard", SHARD_SCHEMA);
    this.#memtable = new SqlMemtableReader(sql, () => this.#active()?.stamp ?? null);
  }

  /** Answers one wire request; a {@link PortError} becomes an error result. */
  dispatch(request: ShardRequest): Promise<RpcResult<unknown>> {
    return rpcResult<unknown>(() => {
      assertRpcVersion(request);
      assertShardRef(request.ref);
      this.#bind(request.ref);
      switch (request.op) {
        case "hydrate":
          return this.hydrate(request.segments);
        case "activate":
          return this.activate(
            request.manifest,
            request.generation,
            request.segments,
            request.stamp ?? null,
          );
        case "status":
          return this.status();
        case "query":
          return this.query(request.manifest, request.query, request.request);
        case "run":
          return this.run(request.manifest, request.input, request.prefetch);
        case "ingest":
          return this.ingest(request.writes);
        case "memtable":
          return this.memtable(request.after, request.limit);
        case "markFlushed":
          return this.markFlushed(request.generation, request.rows);
        case "appendAudit":
          return this.appendAudit(request.records);
        case "auditBatches":
          return this.auditBatches(request.afterSeq, request.limit);
        case "trimAudit":
          return this.trimAudit(request.anchored);
        default:
          throw new PortError("invalid_argument", "unknown shard operation");
      }
    });
  }

  /** Releases the engine instance (an actor going idle, a test tearing down). */
  close(): void {
    this.#engine?.engine.close();
    this.#engine = null;
  }

  #bind(ref: ShardRef): void {
    const row = this.#sql.exec("SELECT corpus, shard FROM shard_identity")[0];
    if (row === undefined) {
      this.#sql.exec(
        "INSERT INTO shard_identity (id, corpus, shard) VALUES (1, ?, ?)",
        ref.corpus,
        ref.shard,
      );
      return;
    }
    if (row.corpus !== ref.corpus || row.shard !== ref.shard) {
      throw new PortError("misrouted", `this actor is ${String(row.corpus)}/${String(row.shard)}`);
    }
  }

  async hydrate(segments: readonly string[]): Promise<HydrateReport> {
    for (const key of segments) {
      assertBlobKey(key);
    }
    const fetched: string[] = [];
    const present: string[] = [];
    let bytes = 0;
    for (const key of new Set(segments)) {
      // One segment at a time: a concurrent call for the same segment waits and finds it.
      const result = await this.#hydration.run(() => this.#hydrateOne(key));
      if (result === null) {
        present.push(key);
      } else {
        fetched.push(key);
        bytes += result;
      }
    }
    return { fetched, present, bytes };
  }

  async #hydrateOne(key: string): Promise<number | null> {
    const row = this.#sql.exec("SELECT complete FROM segments WHERE key = ?", key)[0];
    if (row?.complete === 1) {
      return null;
    }
    const head = await this.#blobs.head(key);
    if (head === null) {
      throw new PortError("not_found", `no blob ${key}`);
    }
    this.#sql.transaction(() => {
      this.#sql.exec("DELETE FROM blocks WHERE segment = ?", key);
      this.#sql.exec(
        "INSERT INTO segments (key, size, complete) VALUES (?, ?, 0) " +
          "ON CONFLICT (key) DO UPDATE SET size = excluded.size, complete = 0",
        key,
        head.size,
      );
    });
    const expected = contentAddressOf(key);
    const hasher = expected?.algorithm === "blake3" ? new Blake3() : new Sha256();
    let offset = 0;
    let index = 0;
    while (offset < head.size) {
      const length = Math.min(HYDRATE_WINDOW, head.size - offset);
      const window = await this.#blobs.get(key, { offset, length });
      if (window === null || window.byteLength !== length) {
        throw new PortError("integrity", `blob ${key} changed while it was hydrated`);
      }
      hasher.update(window);
      this.#sql.transaction(() => {
        for (let at = 0; at < window.byteLength; at += BLOCK_SIZE) {
          this.#sql.exec(
            "INSERT INTO blocks (segment, idx, data) VALUES (?, ?, ?)",
            key,
            index++,
            window.subarray(at, Math.min(at + BLOCK_SIZE, window.byteLength)),
          );
        }
      });
      offset += length;
    }
    if (expected !== null && toHex(hasher.digest()) !== expected.digest) {
      this.#sql.exec("DELETE FROM blocks WHERE segment = ?", key);
      this.#sql.exec("DELETE FROM segments WHERE key = ?", key);
      throw new PortError("integrity", `blob ${key} does not match its hash`);
    }
    this.#sql.exec("UPDATE segments SET complete = 1 WHERE key = ?", key);
    return head.size;
  }

  activate(
    manifest: string,
    generation: number,
    segments: readonly string[],
    stamp: string | null = null,
  ): ShardStatus {
    assertBlobKey(manifest);
    checkGeneration(generation);
    for (const key of segments) {
      assertBlobKey(key);
    }
    check(new Set(segments).size === segments.length, "segments repeat");
    check(stamp === null || /^[0-9a-f]{64}$/.test(stamp), "a stamp is 64 hex digits");
    const changed = this.#sql.transaction(() => {
      const active = this.#active();
      if (active !== null && generation < active.generation) {
        throw new PortError(
          "superseded",
          `generation ${generation} is older than the active ${active.generation}`,
        );
      }
      if (active !== null && generation === active.generation) {
        if (active.manifest !== manifest) {
          throw new PortError(
            "superseded",
            `generation ${generation} is already ${active.manifest}`,
          );
        }
        return false;
      }
      for (const key of segments) {
        const row = this.#sql.exec("SELECT complete FROM segments WHERE key = ?", key)[0];
        if (row?.complete !== 1) {
          throw new PortError("not_found", `segment ${key} is not hydrated`);
        }
      }
      this.#sql.exec(
        "INSERT INTO active (id, manifest, generation, segments, stamp) VALUES (1, ?, ?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET manifest = excluded.manifest, " +
          "generation = excluded.generation, segments = excluded.segments, stamp = excluded.stamp",
        manifest,
        generation,
        JSON.stringify(segments),
        stamp,
      );
      // Segments still being hydrated (complete = 0) belong to a manifest on its way in.
      const keep = new Set(segments);
      for (const row of this.#sql.exec("SELECT key FROM segments WHERE complete = 1")) {
        const key = asString(row.key);
        if (!keep.has(key)) {
          this.#sql.exec("DELETE FROM blocks WHERE segment = ?", key);
          this.#sql.exec("DELETE FROM segments WHERE key = ?", key);
        }
      }
      return true;
    });
    if (changed) {
      this.close();
    }
    return this.status();
  }

  status(): ShardStatus {
    const active = this.#active();
    const head = this.#auditHead();
    return {
      manifest: active?.manifest ?? null,
      generation: active?.generation ?? 0,
      segments: active?.segments ?? [],
      hydrated: this.#sql
        .exec("SELECT key FROM segments WHERE complete = 1 ORDER BY key")
        .map((row) => asString(row.key)),
      memtableRows: asNumber(this.#sql.exec("SELECT count(*) AS n FROM memtable")[0]?.n),
      memtableStale: this.#memtable.stale(),
      stamp: active?.stamp ?? null,
      auditSeq: head.seq,
      auditChain: head.chain,
    };
  }

  async query(manifest: string, op: string, request: Uint8Array): Promise<Uint8Array> {
    check(/^[a-z][a-z0-9_]{0,31}$/.test(op), `invalid query operation: ${op}`);
    return (await this.#engineOf(manifest)).query(op, request);
  }

  async run(
    manifest: string,
    input: unknown,
    prefetch: readonly string[] | null,
  ): Promise<ShardRunOutcome> {
    check(
      prefetch === null ||
        (Array.isArray(prefetch) && prefetch.every((text) => typeof text === "string")),
      "prefetch is a list of texts",
    );
    const engine = await this.#engineOf(manifest);
    if (engine.run === undefined || this.#plugins === null) {
      throw new PortError("unsupported", "this shard answers reads round by round");
    }
    return engine.run(input, this.#plugins.begin(prefetch));
  }

  /** The engine of the active manifest `manifest`, opened if it is not yet. */
  async #engineOf(manifest: string): Promise<ShardEngine> {
    this.#serving(manifest);
    if (this.#engine?.manifest !== manifest) {
      await this.#open(manifest);
    }
    // Another activation may have landed while the engine opened.
    this.#serving(manifest);
    const engine = this.#engine;
    if (engine === null || engine.manifest !== manifest) {
      throw new PortError("stale_manifest", `shard no longer serves ${manifest}`);
    }
    return engine.engine;
  }

  /** Fails with `stale_manifest` unless `manifest` is the active one. */
  #serving(manifest: string): void {
    const active = this.#active();
    if (active === null || active.manifest !== manifest) {
      throw new PortError(
        "stale_manifest",
        `shard serves ${active?.manifest ?? "nothing"}, not ${manifest}`,
      );
    }
  }

  /**
   * Opens the engine of the active manifest `manifest` (once for concurrent callers) and
   * keeps it, unless another manifest became active meanwhile.
   */
  #open(manifest: string): Promise<void> {
    if (this.#opening?.manifest === manifest) {
      return this.#opening.done;
    }
    const active = this.#active();
    if (active === null || active.manifest !== manifest) {
      throw new PortError("stale_manifest", `shard no longer serves ${manifest}`);
    }
    const blobs = this.#blobs;
    const context: ShardEngineContext = {
      ref: this.#ref(),
      manifest,
      segments: active.segments,
      blocks: new SqlBlockSource(this.#sql, new Set(active.segments)),
      memtable: this.#memtable,
      async loadManifest(): Promise<Uint8Array> {
        const bytes = await blobs.get(manifest);
        if (bytes === null) {
          throw new PortError("not_found", `no blob ${manifest}`);
        }
        return bytes;
      },
    };
    const opening: { manifest: string; done: Promise<void> } = {
      manifest,
      done: Promise.resolve(),
    };
    this.#opening = opening;
    const release = (): void => {
      if (this.#opening === opening) {
        this.#opening = null;
      }
    };
    opening.done = (async () => {
      try {
        // Settles on a later turn even for a synchronous factory, after `opening` is set.
        await Promise.resolve();
        const engine = await this.#engines.open(context);
        if (this.#active()?.manifest === manifest && this.#engine?.manifest !== manifest) {
          this.close();
          this.#engine = { manifest, engine };
        } else {
          engine.close();
        }
      } finally {
        release();
      }
    })();
    return opening.done;
  }

  ingest(writes: readonly MemtableWrite[]): IngestReport {
    for (const write of writes) {
      check(
        write.path.length > 0 && write.path.length <= 1024,
        "a record path is 1 to 1024 characters",
      );
      check(
        Number.isSafeInteger(write.version) && write.version >= 0,
        "a record version is a non-negative integer",
      );
      if (write.op === "upsert" || write.op === "restamp") {
        check(write.body.byteLength <= MAX_RECORD_BYTES, "a record body is at most 1 MiB");
      }
      if ((write.op === "upsert" && write.stamp != null) || write.op === "restamp") {
        check(/^[0-9a-f]{64}$/.test(write.stamp ?? ""), "a stamp is 64 hex digits");
      }
      if (write.op === "upsert") {
        check(
          (write.source?.byteLength ?? 0) <= MAX_RECORD_BYTES,
          "a record source is at most 1 MiB",
        );
      }
    }
    const incoming = writes.reduce(
      (sum, write) =>
        sum +
        (write.op === "upsert"
          ? write.body.byteLength +
            (write.vector?.byteLength ?? 0) +
            (write.source?.byteLength ?? 0)
          : 0) +
        (write.op === "vector" ? write.vector.byteLength : 0),
      0,
    );
    if (incoming > 0 && this.memtableBytes() + incoming > MAX_MEMTABLE_BYTES) {
      throw new PortError(
        "busy",
        `the memtable holds its ${MAX_MEMTABLE_BYTES} bytes; write again once it has flushed`,
      );
    }
    let applied = 0;
    this.#sql.transaction(() => {
      for (const write of writes) {
        const seen = this.#sql.exec(
          "SELECT version FROM record_versions WHERE path = ?",
          write.path,
        )[0];
        const seenVersion = seen === undefined ? -1 : asNumber(seen.version);
        if (write.op === "vector") {
          const rows = this.#sql.exec(
            "UPDATE memtable SET vector = ?, seq = ? WHERE path = ? AND version = ? AND deleted = 0 RETURNING path",
            write.vector,
            this.#memtable.next(),
            write.path,
            write.version,
          );
          applied += rows.length;
          continue;
        }
        if (write.op === "restamp") {
          const rows = this.#sql.exec(
            "UPDATE memtable SET body = ?, stamp = ?, seq = ? WHERE path = ? AND version = ? AND deleted = 0 RETURNING path",
            write.body,
            write.stamp,
            this.#memtable.next(),
            write.path,
            write.version,
          );
          applied += rows.length;
          continue;
        }
        if (write.version <= seenVersion) {
          continue;
        }
        this.#sql.exec(
          "INSERT INTO record_versions (path, version) VALUES (?, ?) " +
            "ON CONFLICT (path) DO UPDATE SET version = excluded.version",
          write.path,
          write.version,
        );
        this.#sql.exec(
          "INSERT INTO memtable (path, version, deleted, body, vector, stamp, source, seq) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT (path) DO UPDATE SET version = excluded.version, deleted = excluded.deleted, " +
            "body = excluded.body, vector = excluded.vector, stamp = excluded.stamp, " +
            "source = excluded.source, seq = excluded.seq",
          write.path,
          write.version,
          write.op === "delete" ? 1 : 0,
          write.op === "upsert" ? write.body : null,
          write.op === "upsert" ? (write.vector ?? null) : null,
          write.op === "upsert" ? (write.stamp ?? null) : null,
          write.op === "upsert" ? (write.source ?? null) : null,
          this.#memtable.next(),
        );
        this.#sql.exec("DELETE FROM memtable_removed WHERE path = ?", write.path);
        applied += 1;
      }
    });
    return { applied, ignored: writes.length - applied };
  }

  /** Bytes of the memtable's bodies and vectors. */
  memtableBytes(): number {
    return asNumber(
      this.#sql.exec(
        "SELECT coalesce(sum(coalesce(length(body), 0) + coalesce(length(vector), 0) + " +
          "coalesce(length(source), 0)), 0) AS n FROM memtable",
      )[0]?.n,
    );
  }

  memtable(after: string | null, limit: number): MemtableRow[] {
    check(Number.isInteger(limit) && limit >= 1 && limit <= 1000, "limit is 1 to 1000");
    return this.#sql
      .exec(
        `SELECT ${ROW_COLUMNS} FROM memtable WHERE path > ? ORDER BY path LIMIT ?`,
        after ?? "",
        limit,
      )
      .map(memtableRow);
  }

  markFlushed(generation: number, rows: readonly FlushedRow[]): number {
    checkGeneration(generation);
    let removed = 0;
    this.#sql.transaction(() => {
      const active = this.#active()?.generation ?? 0;
      if (generation > active) {
        throw new PortError(
          "superseded",
          `generation ${generation} is not active yet (the shard serves ${active})`,
        );
      }
      for (const row of rows) {
        const gone = this.#sql.exec(
          "DELETE FROM memtable WHERE path = ? AND version = ? RETURNING path",
          row.path,
          row.version,
        ).length;
        if (gone > 0) {
          this.#sql.exec(
            "INSERT INTO memtable_removed (path, seq) VALUES (?, ?) " +
              "ON CONFLICT (path) DO UPDATE SET seq = excluded.seq",
            row.path,
            this.#memtable.next(),
          );
        }
        removed += gone;
      }
    });
    return removed;
  }

  appendAudit(records: readonly Uint8Array[]): AuditReceipt {
    check(records.length >= 1 && records.length <= 1000, "an audit batch has 1 to 1000 records");
    for (const record of records) {
      check(record.byteLength <= 64 * 1024, "an audit record is at most 64 KiB");
    }
    return this.#sql.transaction(() => {
      const head = this.#auditHead();
      const receipt = sealBatch(records, head.seq + 1, head.chain);
      this.#sql.exec(
        "INSERT INTO audit_batches (seq, count, root, prev_chain, chain) VALUES (?, ?, ?, ?, ?)",
        receipt.seq,
        receipt.count,
        receipt.root,
        receipt.prevChain,
        receipt.chain,
      );
      for (const [index, record] of records.entries()) {
        this.#sql.exec(
          "INSERT INTO audit_records (seq, idx, data) VALUES (?, ?, ?)",
          receipt.seq,
          index,
          record,
        );
      }
      this.#sql.exec(
        "INSERT INTO audit_head (id, seq, chain) VALUES (1, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, chain = excluded.chain",
        receipt.seq,
        receipt.chain,
      );
      return receipt;
    });
  }

  auditBatches(afterSeq: number, limit: number): AuditBatch[] {
    check(Number.isInteger(limit) && limit >= 1 && limit <= 100, "limit is 1 to 100");
    return this.#sql
      .exec(
        "SELECT seq, count, root, prev_chain, chain FROM audit_batches WHERE seq > ? ORDER BY seq LIMIT ?",
        afterSeq,
        limit,
      )
      .map((row) => {
        const seq = asNumber(row.seq);
        return {
          seq,
          count: asNumber(row.count),
          root: asString(row.root),
          prevChain: asString(row.prev_chain),
          chain: asString(row.chain),
          records: this.#sql
            .exec("SELECT data FROM audit_records WHERE seq = ? ORDER BY idx", seq)
            .map((record) => asBytes(record.data)),
        };
      });
  }

  trimAudit(anchored: AuditReceipt): number {
    return this.#sql.transaction(() => {
      const batch = this.#sql.exec(
        "SELECT chain FROM audit_batches WHERE seq = ?",
        anchored.seq,
      )[0];
      if (batch === undefined || batch.chain !== anchored.chain) {
        throw new PortError(
          "invalid_argument",
          `batch ${anchored.seq} is not on this shard with chain ${anchored.chain}`,
        );
      }
      this.#sql.exec("DELETE FROM audit_records WHERE seq <= ?", anchored.seq);
      return this.#sql.exec("DELETE FROM audit_batches WHERE seq <= ? RETURNING seq", anchored.seq)
        .length;
    });
  }

  #active(): {
    manifest: string;
    generation: number;
    segments: string[];
    stamp: string | null;
  } | null {
    const row = this.#sql.exec("SELECT manifest, generation, segments, stamp FROM active")[0];
    if (row === undefined) {
      return null;
    }
    return {
      manifest: asString(row.manifest),
      generation: asNumber(row.generation),
      segments: JSON.parse(asString(row.segments)) as string[],
      stamp: row.stamp === null || row.stamp === undefined ? null : asString(row.stamp),
    };
  }

  #auditHead(): { seq: number; chain: string } {
    const row = this.#sql.exec("SELECT seq, chain FROM audit_head")[0];
    return row === undefined
      ? { seq: 0, chain: GENESIS_CHAIN }
      : { seq: asNumber(row.seq), chain: asString(row.chain) };
  }

  #ref(): ShardRef {
    const row = this.#sql.exec("SELECT corpus, shard FROM shard_identity")[0];
    return { corpus: asString(row?.corpus), shard: asNumber(row?.shard) };
  }
}

function checkGeneration(generation: number): void {
  check(Number.isSafeInteger(generation) && generation >= 1, "a generation is a positive integer");
}

function memtableRow(row: SqlRow): MemtableRow {
  return {
    path: asString(row.path),
    version: asNumber(row.version),
    deleted: row.deleted === 1,
    body: row.body === null ? null : asBytes(row.body),
    vector: row.vector === null ? null : asBytes(row.vector),
    stamp: row.stamp === null || row.stamp === undefined ? null : asString(row.stamp),
    source: row.source === null || row.source === undefined ? null : asBytes(row.source),
  };
}

class SqlBlockSource implements BlockSource {
  readonly #sizes = new Map<string, number>();

  constructor(
    readonly sql: SqlStore,
    readonly segments: ReadonlySet<string>,
  ) {}

  size(segment: string): number {
    const cached = this.#sizes.get(segment);
    if (cached !== undefined) {
      return cached;
    }
    if (!this.segments.has(segment)) {
      throw new PortError("not_found", `segment ${segment} is not active`);
    }
    const row = this.sql.exec(
      "SELECT size FROM segments WHERE key = ? AND complete = 1",
      segment,
    )[0];
    if (row === undefined) {
      throw new PortError("not_found", `segment ${segment} is not hydrated`);
    }
    const size = asNumber(row.size);
    this.#sizes.set(segment, size);
    return size;
  }

  read(segment: string, offset: number, length: number): Uint8Array {
    const size = this.size(segment);
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > size
    ) {
      throw new RangeError(`read ${offset}+${length} leaves segment ${segment} of ${size} bytes`);
    }
    const out = new Uint8Array(length);
    if (length === 0) {
      return out;
    }
    const first = Math.floor(offset / BLOCK_SIZE);
    const last = Math.floor((offset + length - 1) / BLOCK_SIZE);
    const rows = this.sql.exec(
      "SELECT idx, data FROM blocks WHERE segment = ? AND idx BETWEEN ? AND ? ORDER BY idx",
      segment,
      first,
      last,
    );
    if (rows.length !== last - first + 1) {
      throw new PortError("integrity", `segment ${segment} is missing blocks ${first} to ${last}`);
    }
    for (const [position, row] of rows.entries()) {
      const index = asNumber(row.idx);
      const data = asBytes(row.data);
      const expected = Math.min(BLOCK_SIZE, size - index * BLOCK_SIZE);
      if (index !== first + position || data.byteLength !== expected) {
        throw new PortError("integrity", `block ${index} of segment ${segment} is damaged`);
      }
      const blockStart = index * BLOCK_SIZE;
      const from = Math.max(offset, blockStart);
      const to = Math.min(offset + length, blockStart + data.byteLength);
      out.set(data.subarray(from - blockStart, to - blockStart), from - offset);
    }
    return out;
  }
}

class SqlMemtableReader implements MemtableReader {
  constructor(
    readonly sql: SqlStore,
    /** The active manifest's stamp: a record compiled under another is not shown. */
    readonly stamp: () => string | null,
  ) {}

  get version(): number {
    return asNumber(this.sql.exec("SELECT seq FROM memtable_clock")[0]?.seq ?? 0);
  }

  /** The next version, taken by a change of a row. */
  next(): number {
    const seq = this.version + 1;
    this.sql.exec(
      "INSERT INTO memtable_clock (id, seq) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET seq = excluded.seq",
      seq,
    );
    return seq;
  }

  /** Whether a row shows under the active stamp: tombstones always, records on a match. */
  #shown(row: MemtableRow): boolean {
    return row.deleted || row.stamp === this.stamp();
  }

  get(path: string): MemtableRow | null {
    const row = this.sql.exec(`SELECT ${ROW_COLUMNS} FROM memtable WHERE path = ?`, path)[0];
    if (row === undefined) {
      return null;
    }
    const decoded = memtableRow(row);
    return this.#shown(decoded) ? decoded : null;
  }

  *scan(): Iterable<MemtableRow> {
    let after = "";
    for (;;) {
      const rows = this.sql.exec(
        `SELECT ${ROW_COLUMNS} FROM memtable WHERE path > ? ORDER BY path LIMIT 256`,
        after,
      );
      for (const row of rows) {
        const decoded = memtableRow(row);
        if (this.#shown(decoded)) {
          yield decoded;
        }
      }
      const last = rows.at(-1);
      if (last === undefined || rows.length < 256) {
        return;
      }
      after = asString(last.path);
    }
  }

  count(): number {
    const stamp = this.stamp();
    return asNumber(
      this.sql.exec("SELECT count(*) AS n FROM memtable WHERE deleted = 1 OR stamp IS ?", stamp)[0]
        ?.n,
    );
  }

  /** Records not shown: compiled under another stamp than the active one. */
  stale(): number {
    return asNumber(
      this.sql.exec(
        "SELECT count(*) AS n FROM memtable WHERE deleted = 0 AND stamp IS NOT ?",
        this.stamp(),
      )[0]?.n,
    );
  }

  changes(version: number): MemtableChanges {
    const now = this.version;
    const rows: MemtableRow[] = [];
    const removed: string[] = [];
    for (const row of this.sql.exec(
      `SELECT ${ROW_COLUMNS} FROM memtable WHERE seq > ? ORDER BY path`,
      version,
    )) {
      const decoded = memtableRow(row);
      if (this.#shown(decoded)) {
        rows.push(decoded);
      } else {
        removed.push(decoded.path);
      }
    }
    for (const row of this.sql.exec(
      "SELECT path FROM memtable_removed WHERE seq > ? ORDER BY path",
      version,
    )) {
      removed.push(asString(row.path));
    }
    // The reader's one engine has what came before: it is not asked for again.
    this.sql.exec("DELETE FROM memtable_removed WHERE seq <= ?", version);
    return { rows, removed, version: now };
  }
}
