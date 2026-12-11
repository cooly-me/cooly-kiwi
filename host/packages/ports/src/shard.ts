import { GENESIS_CHAIN, sealBatch, type AuditBatch, type AuditReceipt } from "./audit.js";
import { assertBlobKey, type BlobStore } from "./blob-store.js";
import { contentHashOf, toHex } from "./bytes.js";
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
}

/** The live memtable, read synchronously from the shard's SQLite. */
export interface MemtableReader {
  get(path: string): MemtableRow | null;
  /** Every row, ordered by path. */
  scan(): Iterable<MemtableRow>;
  count(): number;
}

export interface ShardEngineContext {
  readonly ref: ShardRef;
  readonly manifest: string;
  /** The active segments, in the order the manifest lists them. */
  readonly segments: readonly string[];
  readonly blocks: BlockSource;
  readonly memtable: MemtableReader;
}

/**
 * The minimal engine surface the shard actor needs. One engine instance serves one shard and
 * one activated manifest; the shard opens a new one when it activates another manifest.
 * `query` is synchronous and must not keep references to buffers it was given.
 */
export interface ShardEngine {
  /**
   * Runs one engine operation (`stats`, `search`, `read`, `map`, `trace`, `literal`, …) on
   * opaque request bytes and returns opaque response bytes.
   */
  query(op: string, request: Uint8Array): Uint8Array;
  /** Releases the instance (its wasm memory). */
  close(): void;
}

export interface ShardEngineFactory {
  open(context: ShardEngineContext): ShardEngine;
}

// ---------------------------------------------------------------------------------------
// The port.
// ---------------------------------------------------------------------------------------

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
   * are skipped. A key ending in a SHA-256 hex digest is checked against it (`integrity`).
   */
  hydrate(segments: readonly string[]): Promise<HydrateReport>;
  /**
   * Makes `manifest` and its segments the ones queries run on, and drops every other
   * segment's blocks. Every segment must be hydrated (`not_found` otherwise).
   */
  activate(manifest: string, segments: readonly string[]): Promise<ShardStatus>;
  status(): Promise<ShardStatus>;
  /**
   * Runs an engine operation against the active manifest. Fails with `stale_manifest` when
   * `manifest` is not the active one, so a two-phase query never mixes snapshots.
   */
  query(manifest: string, op: string, request: Uint8Array): Promise<Uint8Array>;
  /**
   * Applies record writes. A write applies only when its version is greater than the
   * newest version the shard has seen for the path, so replays are no-ops; a `vector`
   * write attaches an embedding to exactly that version.
   */
  ingest(writes: readonly MemtableWrite[]): Promise<IngestReport>;
  /** Memtable rows after `after` (by path), for a flush into a segment. */
  memtable(after: string | null, limit: number): Promise<readonly MemtableRow[]>;
  /** Drops rows a published segment now holds, when their version did not move since. */
  markFlushed(rows: readonly FlushedRow[]): Promise<number>;
  /** Appends a hash-chained batch of audit records and returns its receipt. */
  appendAudit(records: readonly Uint8Array[]): Promise<AuditReceipt>;
  /** Batches with `seq > afterSeq`, oldest first, at most `limit` (1 to 100). */
  auditBatches(afterSeq: number, limit: number): Promise<readonly AuditBatch[]>;
  /** Forgets delivered batches up to `throughSeq`, keeping the chain head. */
  trimAudit(throughSeq: number): Promise<number>;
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
  readonly segments: readonly string[];
  readonly hydrated: readonly string[];
  readonly memtableRows: number;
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
    }
  | { readonly op: "delete"; readonly path: string; readonly version: number }
  | {
      readonly op: "vector";
      readonly path: string;
      readonly version: number;
      readonly vector: Uint8Array;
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
  activate: { args: { manifest: string; segments: readonly string[] }; result: ShardStatus };
  status: { args: Record<never, never>; result: ShardStatus };
  query: { args: { manifest: string; query: string; request: Uint8Array }; result: Uint8Array };
  ingest: { args: { writes: readonly MemtableWrite[] }; result: IngestReport };
  memtable: { args: { after: string | null; limit: number }; result: readonly MemtableRow[] };
  markFlushed: { args: { rows: readonly FlushedRow[] }; result: number };
  appendAudit: { args: { records: readonly Uint8Array[] }; result: AuditReceipt };
  auditBatches: { args: { afterSeq: number; limit: number }; result: readonly AuditBatch[] };
  trimAudit: { args: { throughSeq: number }; result: number };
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
  activate(manifest: string, segments: readonly string[]): Promise<ShardStatus> {
    return this.#call("activate", { manifest, segments });
  }
  status(): Promise<ShardStatus> {
    return this.#call("status", {});
  }
  query(manifest: string, op: string, request: Uint8Array): Promise<Uint8Array> {
    return this.#call("query", { manifest, query: op, request });
  }
  ingest(writes: readonly MemtableWrite[]): Promise<IngestReport> {
    return this.#call("ingest", { writes });
  }
  memtable(after: string | null, limit: number): Promise<readonly MemtableRow[]> {
    return this.#call("memtable", { after, limit });
  }
  markFlushed(rows: readonly FlushedRow[]): Promise<number> {
    return this.#call("markFlushed", { rows });
  }
  appendAudit(records: readonly Uint8Array[]): Promise<AuditReceipt> {
    return this.#call("appendAudit", { records });
  }
  auditBatches(afterSeq: number, limit: number): Promise<readonly AuditBatch[]> {
    return this.#call("auditBatches", { afterSeq, limit });
  }
  trimAudit(throughSeq: number): Promise<number> {
    return this.#call("trimAudit", { throughSeq });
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

const SHARD_SCHEMA: readonly Migration[] = Object.freeze([
  {
    version: 1,
    statements: [
      "CREATE TABLE shard_identity (id INTEGER PRIMARY KEY CHECK (id = 1), corpus TEXT NOT NULL, shard INTEGER NOT NULL)",
      "CREATE TABLE segments (key TEXT PRIMARY KEY, size INTEGER NOT NULL, complete INTEGER NOT NULL)",
      "CREATE TABLE blocks (segment TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (segment, idx)) WITHOUT ROWID",
      "CREATE TABLE active (id INTEGER PRIMARY KEY CHECK (id = 1), manifest TEXT NOT NULL, segments TEXT NOT NULL)",
      "CREATE TABLE memtable (path TEXT PRIMARY KEY, version INTEGER NOT NULL, deleted INTEGER NOT NULL, body BLOB, vector BLOB) WITHOUT ROWID",
      "CREATE TABLE record_versions (path TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID",
      "CREATE TABLE audit_head (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, chain TEXT NOT NULL)",
      "CREATE TABLE audit_batches (seq INTEGER PRIMARY KEY, count INTEGER NOT NULL, root TEXT NOT NULL, prev_chain TEXT NOT NULL, chain TEXT NOT NULL)",
      "CREATE TABLE audit_records (seq INTEGER NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (seq, idx)) WITHOUT ROWID",
    ],
  },
]);

export class ShardCore {
  readonly #sql: SqlStore;
  readonly #blobs: BlobStore;
  readonly #engines: ShardEngineFactory;
  readonly #hydration = new SerialQueue();
  #engine: { manifest: string; engine: ShardEngine } | null = null;

  constructor(sql: SqlStore, blobs: BlobStore, engines: ShardEngineFactory) {
    this.#sql = sql;
    this.#blobs = blobs;
    this.#engines = engines;
    migrate(sql, "kiwi_shard", SHARD_SCHEMA);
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
          return this.activate(request.manifest, request.segments);
        case "status":
          return this.status();
        case "query":
          return this.query(request.manifest, request.query, request.request);
        case "ingest":
          return this.ingest(request.writes);
        case "memtable":
          return this.memtable(request.after, request.limit);
        case "markFlushed":
          return this.markFlushed(request.rows);
        case "appendAudit":
          return this.appendAudit(request.records);
        case "auditBatches":
          return this.auditBatches(request.afterSeq, request.limit);
        case "trimAudit":
          return this.trimAudit(request.throughSeq);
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
    const expected = contentHashOf(key);
    const hasher = new Sha256();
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
    if (expected !== null && toHex(hasher.digest()) !== expected) {
      this.#sql.exec("DELETE FROM blocks WHERE segment = ?", key);
      this.#sql.exec("DELETE FROM segments WHERE key = ?", key);
      throw new PortError("integrity", `blob ${key} does not match its hash`);
    }
    this.#sql.exec("UPDATE segments SET complete = 1 WHERE key = ?", key);
    return head.size;
  }

  activate(manifest: string, segments: readonly string[]): ShardStatus {
    assertBlobKey(manifest);
    for (const key of segments) {
      assertBlobKey(key);
    }
    check(new Set(segments).size === segments.length, "segments repeat");
    this.#sql.transaction(() => {
      for (const key of segments) {
        const row = this.#sql.exec("SELECT complete FROM segments WHERE key = ?", key)[0];
        if (row?.complete !== 1) {
          throw new PortError("not_found", `segment ${key} is not hydrated`);
        }
      }
      this.#sql.exec(
        "INSERT INTO active (id, manifest, segments) VALUES (1, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET manifest = excluded.manifest, segments = excluded.segments",
        manifest,
        JSON.stringify(segments),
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
    });
    this.close();
    return this.status();
  }

  status(): ShardStatus {
    const active = this.#active();
    const head = this.#auditHead();
    return {
      manifest: active?.manifest ?? null,
      segments: active?.segments ?? [],
      hydrated: this.#sql
        .exec("SELECT key FROM segments WHERE complete = 1 ORDER BY key")
        .map((row) => asString(row.key)),
      memtableRows: asNumber(this.#sql.exec("SELECT count(*) AS n FROM memtable")[0]?.n),
      auditSeq: head.seq,
      auditChain: head.chain,
    };
  }

  query(manifest: string, op: string, request: Uint8Array): Uint8Array {
    check(/^[a-z][a-z0-9_]{0,31}$/.test(op), `invalid query operation: ${op}`);
    const active = this.#active();
    if (active === null || active.manifest !== manifest) {
      throw new PortError(
        "stale_manifest",
        `shard serves ${active?.manifest ?? "nothing"}, not ${manifest}`,
      );
    }
    if (this.#engine === null || this.#engine.manifest !== manifest) {
      this.close();
      const segments = new Set(active.segments);
      this.#engine = {
        manifest,
        engine: this.#engines.open({
          ref: this.#ref(),
          manifest,
          segments: active.segments,
          blocks: new SqlBlockSource(this.#sql, segments),
          memtable: new SqlMemtableReader(this.#sql),
        }),
      };
    }
    return this.#engine.engine.query(op, request);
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
      if (write.op === "upsert") {
        check(write.body.byteLength <= MAX_RECORD_BYTES, "a record body is at most 1 MiB");
      }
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
            "UPDATE memtable SET vector = ? WHERE path = ? AND version = ? AND deleted = 0 RETURNING path",
            write.vector,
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
          "INSERT INTO memtable (path, version, deleted, body, vector) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT (path) DO UPDATE SET version = excluded.version, deleted = excluded.deleted, " +
            "body = excluded.body, vector = excluded.vector",
          write.path,
          write.version,
          write.op === "delete" ? 1 : 0,
          write.op === "upsert" ? write.body : null,
          write.op === "upsert" ? (write.vector ?? null) : null,
        );
        applied += 1;
      }
    });
    return { applied, ignored: writes.length - applied };
  }

  memtable(after: string | null, limit: number): MemtableRow[] {
    check(Number.isInteger(limit) && limit >= 1 && limit <= 1000, "limit is 1 to 1000");
    return this.#sql
      .exec(
        "SELECT path, version, deleted, body, vector FROM memtable WHERE path > ? ORDER BY path LIMIT ?",
        after ?? "",
        limit,
      )
      .map(memtableRow);
  }

  markFlushed(rows: readonly FlushedRow[]): number {
    let removed = 0;
    this.#sql.transaction(() => {
      for (const row of rows) {
        removed += this.#sql.exec(
          "DELETE FROM memtable WHERE path = ? AND version = ? RETURNING path",
          row.path,
          row.version,
        ).length;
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

  trimAudit(throughSeq: number): number {
    return this.#sql.transaction(() => {
      this.#sql.exec("DELETE FROM audit_records WHERE seq <= ?", throughSeq);
      return this.#sql.exec("DELETE FROM audit_batches WHERE seq <= ? RETURNING seq", throughSeq)
        .length;
    });
  }

  #active(): { manifest: string; segments: string[] } | null {
    const row = this.#sql.exec("SELECT manifest, segments FROM active")[0];
    if (row === undefined) {
      return null;
    }
    return {
      manifest: asString(row.manifest),
      segments: JSON.parse(asString(row.segments)) as string[],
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

function memtableRow(row: SqlRow): MemtableRow {
  return {
    path: asString(row.path),
    version: asNumber(row.version),
    deleted: row.deleted === 1,
    body: row.body === null ? null : asBytes(row.body),
    vector: row.vector === null ? null : asBytes(row.vector),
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
    for (const row of rows) {
      const index = asNumber(row.idx);
      const data = asBytes(row.data);
      const blockStart = index * BLOCK_SIZE;
      const from = Math.max(offset, blockStart);
      const to = Math.min(offset + length, blockStart + data.byteLength);
      out.set(data.subarray(from - blockStart, to - blockStart), from - offset);
    }
    return out;
  }
}

class SqlMemtableReader implements MemtableReader {
  constructor(readonly sql: SqlStore) {}

  get(path: string): MemtableRow | null {
    const row = this.sql.exec(
      "SELECT path, version, deleted, body, vector FROM memtable WHERE path = ?",
      path,
    )[0];
    return row === undefined ? null : memtableRow(row);
  }

  *scan(): Iterable<MemtableRow> {
    let after = "";
    for (;;) {
      const rows = this.sql.exec(
        "SELECT path, version, deleted, body, vector FROM memtable WHERE path > ? ORDER BY path LIMIT 256",
        after,
      );
      for (const row of rows) {
        yield memtableRow(row);
      }
      const last = rows.at(-1);
      if (last === undefined || rows.length < 256) {
        return;
      }
      after = asString(last.path);
    }
  }

  count(): number {
    return asNumber(this.sql.exec("SELECT count(*) AS n FROM memtable")[0]?.n);
  }
}
