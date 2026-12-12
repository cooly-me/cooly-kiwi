import {
  PortError,
  fromUtf8,
  isPortError,
  sha256Hex,
  utf8,
  type AuditBatch,
  type AuditReceipt,
  type BlobStore,
  type Clock,
  type CorpusCoordinator,
  type EventBus,
  type JsonValue,
  type ShardHost,
} from "@kiwi/ports";
import { BLOB_LAYOUT } from "../snapshots.js";

/**
 * Audit and product events: one stream of records, hash-chained in a corpus's audit shard
 * (shard 0), anchored by its coordinator, archived as NDJSON in the blob store and published
 * as events for the telemetry destinations. Audit is never sampled.
 */

/** The shard whose chain holds the server's audit records of a corpus. */
export const AUDIT_SHARD = 0;

/** The topic records are published on, and the topic of a replay to one destination. */
export const TELEMETRY_TOPIC = "kiwi.telemetry";
export const REPLAY_TOPIC = "kiwi.telemetry.replay";

export type CallStatus = "ok" | "refused" | "failed";

/** One call's audit record. Optional fields are left out when empty, so hashes are stable. */
export interface CallRecord {
  readonly v: 1;
  readonly kind: "call";
  readonly ts: string;
  readonly call: string;
  readonly corpus: string;
  /** The commit the answer is pinned to; empty when no snapshot was consulted. */
  readonly snapshot: string;
  readonly principal: string;
  readonly client: string;
  readonly credential: string;
  readonly channel: string;
  readonly tool: string;
  readonly status: CallStatus;
  readonly latency_ms: number;
  readonly ids?: readonly string[];
  readonly docs?: readonly string[];
  readonly results?: number;
  readonly blocked?: number;
  readonly tokens?: number;
  readonly budget?: number;
  readonly degraded?: boolean;
  /** For a call that read several corpora: what each returned, withheld and degraded. */
  readonly corpora?: readonly {
    readonly namespace: string;
    readonly sections: readonly string[];
    readonly blocked: number;
    readonly degraded?: boolean;
  }[];
  /** Only with `[telemetry] record_requests`. */
  readonly queries?: readonly string[];
  /** For a `failed` call: the reference the caller was given. */
  readonly reference?: string;
  /** For a `refused` call: why, in a word. */
  readonly reason?: string;
  /** HMAC-SHA-256 of the call's audit note, which only the corpus coordinator keeps. */
  readonly note_mac?: string;
}

/** A product event (`kiwi.build.published`, `kiwi.token.revoked`, …) in the same stream. */
export interface EventRecord {
  readonly v: 1;
  readonly kind: "event";
  readonly ts: string;
  readonly corpus: string;
  readonly type: string;
  readonly data: JsonValue;
}

export type TelemetryRecord = CallRecord | EventRecord;

/** What a record becomes on the event bus. */
export interface PublishedRecord {
  readonly corpus: string;
  readonly seq: number;
  readonly index: number;
  /** The record's JSON, exactly the bytes the chain hashed. */
  readonly record: string;
  /** For a replay: the one destination it is for. */
  readonly destination?: string;
}

function drop<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, field]) => field !== undefined && !(Array.isArray(field) && field.length === 0),
    ),
  ) as T;
}

/** The record's bytes: compact JSON with empty optional fields left out. */
export function encodeRecord(record: TelemetryRecord): Uint8Array {
  return utf8(JSON.stringify(drop(record)));
}

export interface AuditLogDeps {
  readonly shards: ShardHost;
  readonly coordinator: CorpusCoordinator;
  readonly blobs: BlobStore;
  readonly events: EventBus;
  readonly clock: Clock;
}

export class AuditLog {
  readonly #deps: AuditLogDeps;

  constructor(deps: AuditLogDeps) {
    this.#deps = deps;
  }

  /** Appends records to the corpus's chain and anchors the batch; resolves its receipt. */
  async append(corpus: string, records: readonly TelemetryRecord[]): Promise<AuditReceipt> {
    const receipt = await this.#appendDurably(corpus, records);
    await this.#anchor(corpus, receipt);
    return receipt;
  }

  /**
   * Appends records to the corpus's chain, which keeps them durably before this resolves,
   * and anchors the batch in the background (`defer`): a tool call is answered once its
   * record is kept, without waiting on the coordinator. A batch whose anchoring was lost is
   * anchored by the next append (the coordinator answers `gap` and the batches between are
   * anchored first) or by the next {@link flush}, and nothing leaves the shard unanchored.
   */
  async record(
    corpus: string,
    records: readonly TelemetryRecord[],
    defer: (anchoring: Promise<void>) => void,
  ): Promise<AuditReceipt> {
    const receipt = await this.#appendDurably(corpus, records);
    defer(this.#anchor(corpus, receipt));
    return receipt;
  }

  #appendDurably(corpus: string, records: readonly TelemetryRecord[]): Promise<AuditReceipt> {
    return this.#deps.shards
      .shard({ corpus, shard: AUDIT_SHARD })
      .appendAudit(records.map(encodeRecord));
  }

  /**
   * Anchors `receipt`. Calls append concurrently, so an earlier batch may not be anchored
   * yet: the coordinator then answers `gap`, and the batches between are anchored first, in
   * order.
   */
  async #anchor(corpus: string, receipt: AuditReceipt): Promise<void> {
    const coordinator = this.#deps.coordinator.corpus(corpus);
    for (let round = 0; round < 8; round += 1) {
      const result = await coordinator.anchorAudit(AUDIT_SHARD, receipt);
      if (result.ok) {
        return;
      }
      if (result.reason !== "gap" || result.expectedSeq > receipt.seq) {
        throw new PortError("integrity", `audit anchor refused (${result.reason})`);
      }
      const shard = this.#deps.shards.shard({ corpus, shard: AUDIT_SHARD });
      const missing = await shard.auditBatches(result.expectedSeq - 1, 100);
      for (const batch of missing) {
        if (batch.seq >= receipt.seq) {
          break;
        }
        const earlier = await coordinator.anchorAudit(AUDIT_SHARD, receiptOf(batch));
        if (!earlier.ok && earlier.reason !== "gap") {
          throw new PortError("integrity", `audit anchor refused (${earlier.reason})`);
        }
      }
    }
    throw new PortError("integrity", "audit anchoring did not converge");
  }

  /**
   * Moves anchored batches out of the shard: each is archived (when `archive`), published
   * for the destinations, then trimmed. A batch the shard holds that no one anchored yet
   * (its call's background anchoring was lost) is anchored first. Safe to run concurrently
   * and again: anchoring is idempotent, archive writes are put-if-absent and events are
   * deduplicated by their record hash.
   */
  async flush(corpus: string, archive: boolean): Promise<number> {
    const shard = this.#deps.shards.shard({ corpus, shard: AUDIT_SHARD });
    const batches = await shard.auditBatches(0, 100);
    const first = batches[0];
    if (first === undefined) {
      return 0;
    }
    const anchors = async (): Promise<Set<string>> =>
      new Set(
        (await this.#deps.coordinator.corpus(corpus).anchors(AUDIT_SHARD, first.seq - 1, 100)).map(
          (receipt) => `${receipt.seq}:${receipt.chain}`,
        ),
      );
    let anchored = await anchors();
    const newest = batches[batches.length - 1];
    if (newest !== undefined && !anchored.has(`${newest.seq}:${newest.chain}`)) {
      await this.#anchor(corpus, receiptOf(newest));
      anchored = await anchors();
    }
    let last: AuditBatch | null = null;
    for (const batch of batches) {
      if (!anchored.has(`${batch.seq}:${batch.chain}`)) {
        break;
      }
      const lines = batch.records.map(fromUtf8);
      if (archive) {
        await this.#deps.blobs.put(
          BLOB_LAYOUT.archive(corpus, AUDIT_SHARD, batch.seq),
          utf8(`${lines.join("\n")}\n`),
          { ifAbsent: true },
        );
      }
      await this.#deps.events.publish(
        TELEMETRY_TOPIC,
        lines.map((record, index) => ({
          id: sha256Hex(record),
          data: { corpus, seq: batch.seq, index, record } satisfies PublishedRecord,
        })),
      );
      last = batch;
    }
    if (last === null) {
      return 0;
    }
    try {
      await shard.trimAudit(receiptOf(last));
    } catch (error) {
      // A flush running at the same time (another isolate, the minute tick) trimmed it first.
      const still = await shard.auditBatches(last.seq - 1, 1);
      if (still[0]?.seq === last.seq || !isPortError(error, "invalid_argument")) {
        throw error;
      }
    }
    return last.seq - first.seq + 1;
  }

  /**
   * Publishes archived batches from `fromSeq` again, to one destination only. Reads at most
   * `limit` batches; resolves the next seq to replay from, or `null` once the archive ends.
   */
  async replay(
    corpus: string,
    destination: string,
    fromSeq: number,
    limit: number,
    nonce: string,
  ): Promise<{ replayed: number; next: number | null }> {
    let seq = fromSeq;
    let replayed = 0;
    for (; seq < fromSeq + limit; seq += 1) {
      const bytes = await this.#deps.blobs.get(BLOB_LAYOUT.archive(corpus, AUDIT_SHARD, seq));
      if (bytes === null) {
        return { replayed, next: null };
      }
      const lines = fromUtf8(bytes)
        .split("\n")
        .filter((line) => line !== "");
      await this.#deps.events.publish(
        REPLAY_TOPIC,
        lines.map((record, index) => ({
          id: `${nonce}.${sha256Hex(record)}`,
          data: { corpus, seq, index, record, destination } satisfies PublishedRecord,
        })),
      );
      replayed += lines.length;
    }
    return { replayed, next: seq };
  }
}

function receiptOf(batch: AuditBatch): AuditReceipt {
  return {
    seq: batch.seq,
    count: batch.count,
    root: batch.root,
    prevChain: batch.prevChain,
    chain: batch.chain,
  };
}
