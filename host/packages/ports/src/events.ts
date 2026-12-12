import { assertBlobKey, type BlobStore } from "./blob-store.js";
import { sha256Hex, utf8 } from "./bytes.js";
import type { Clock } from "./clock.js";
import { check } from "./errors.js";
import { errorMessage } from "./jobs.js";
import { parseJson, type JsonValue } from "./json.js";
import { asNumber, asString, migrate, type Migration, type SqlStore } from "./sql.js";

/**
 * At-least-once topics, delivered to each destination independently.
 *
 * Consumers are fixed when the bus is built; each has one destination name (unique per bus)
 * and the topics it receives. Every published event reaches every consumer of its topic at
 * least once, in batches. A consumer that throws gets the batch again after a backoff; after
 * `maxAttempts` the event goes to the dead-letter sink and the consumer moves on. One
 * destination failing never delays or repeats delivery to another. Order is not guaranteed
 * and an event may arrive twice: consumers deduplicate by `id`.
 */
export interface EventBus {
  /** Durably accepts the events; resolves once each will be delivered. */
  publish(topic: string, events: readonly PublishedEvent[]): Promise<void>;
}

export interface PublishedEvent {
  /** Unique within the topic (1 to 128 characters). */
  readonly id: string;
  readonly data: JsonValue;
  /** Milliseconds since the epoch; defaults to the time of publishing. */
  readonly time?: number;
}

export interface EventEnvelope {
  readonly id: string;
  readonly topic: string;
  readonly time: number;
  readonly data: JsonValue;
  /** Delivery attempt to this destination, 1 for the first. */
  readonly attempt: number;
}

export interface EventConsumer {
  readonly destination: string;
  readonly topics: readonly string[];
  deliver(events: readonly EventEnvelope[]): Promise<void>;
}

export interface DeadLetter {
  readonly destination: string;
  readonly event: EventEnvelope;
  readonly error: string;
}

export interface DeliveryPolicy {
  /** Attempts before an event is dead-lettered (1 to 100). */
  readonly maxAttempts: number;
  /** Delay before attempt `attempt + 1`. */
  readonly backoffMs: (attempt: number) => number;
  /** Events per delivery call (1 to 100). */
  readonly batchSize: number;
}

export const DEFAULT_DELIVERY: DeliveryPolicy = Object.freeze({
  maxAttempts: 8,
  backoffMs: (attempt: number) => Math.min(1_000 * 2 ** (attempt - 1), 15 * 60_000),
  batchSize: 50,
});

/**
 * Most bytes of an event's data, as UTF-8 JSON. It leaves room for the envelope within the
 * smallest transport's message limit (Cloudflare Queues: 128 KB per message).
 */
export const EVENT_DATA_MAX = 64 * 1024;

const TOPIC = /^[a-z][a-z0-9_.-]{0,127}$/;
const DESTINATION = /^[A-Za-z0-9._:-]{1,128}$/;

export function assertTopic(topic: string): void {
  check(TOPIC.test(topic), `invalid topic: ${JSON.stringify(topic)}`);
}

export function assertEvents(events: readonly PublishedEvent[]): void {
  check(events.length <= 1000, "publish at most 1000 events at once");
  for (const event of events) {
    check(event.id.length >= 1 && event.id.length <= 128, "an event id is 1 to 128 characters");
    check(
      event.time === undefined || Number.isSafeInteger(event.time),
      "an event time is an integer",
    );
    check(
      utf8(JSON.stringify(event.data)).byteLength <= EVENT_DATA_MAX,
      "event data is at most 64 KiB of JSON (UTF-8)",
    );
  }
}

/** Checks a consumer set: unique destinations, valid topics. */
export function assertConsumers(consumers: readonly EventConsumer[]): void {
  const seen = new Set<string>();
  for (const consumer of consumers) {
    check(DESTINATION.test(consumer.destination), `invalid destination: ${consumer.destination}`);
    check(!seen.has(consumer.destination), `destination ${consumer.destination} appears twice`);
    seen.add(consumer.destination);
    for (const topic of consumer.topics) {
      assertTopic(topic);
    }
  }
}

export function assertDeliveryPolicy(policy: DeliveryPolicy): void {
  check(
    Number.isInteger(policy.maxAttempts) && policy.maxAttempts >= 1 && policy.maxAttempts <= 100,
    "maxAttempts is 1 to 100",
  );
  check(
    Number.isInteger(policy.batchSize) && policy.batchSize >= 1 && policy.batchSize <= 100,
    "batchSize is 1 to 100",
  );
}

const OUTBOX_SCHEMA: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    statements: Object.freeze([
      "CREATE TABLE outbox_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, id TEXT NOT NULL, time INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE (topic, id))",
      "CREATE TABLE outbox_deliveries (seq INTEGER NOT NULL, destination TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, PRIMARY KEY (destination, seq)) WITHOUT ROWID",
      "CREATE INDEX outbox_due ON outbox_deliveries (destination, next_at)",
    ]),
  }),
]);

export interface OutboxReport {
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
}

/**
 * The event bus over an SQLite outbox: publishing writes the event and one delivery row per
 * subscribed destination in one transaction; `deliverDue` hands each destination its due
 * batch, all destinations concurrently. Platform-neutral; the host drives `deliverDue`.
 */
export class SqlOutbox implements EventBus {
  readonly #sql: SqlStore;
  readonly #clock: Clock;
  #consumers: readonly EventConsumer[];
  readonly #policy: DeliveryPolicy;
  readonly #deadLetter: (letter: DeadLetter) => Promise<void>;

  constructor(
    sql: SqlStore,
    clock: Clock,
    consumers: readonly EventConsumer[],
    deadLetter: (letter: DeadLetter) => Promise<void>,
    policy: DeliveryPolicy = DEFAULT_DELIVERY,
  ) {
    assertConsumers(consumers);
    assertDeliveryPolicy(policy);
    this.#sql = sql;
    this.#clock = clock;
    this.#consumers = consumers;
    this.#policy = policy;
    this.#deadLetter = deadLetter;
    migrate(sql, "kiwi_outbox", OUTBOX_SCHEMA);
  }

  async publish(topic: string, events: readonly PublishedEvent[]): Promise<void> {
    assertTopic(topic);
    assertEvents(events);
    const destinations = this.#consumers
      .filter((consumer) => consumer.topics.includes(topic))
      .map((consumer) => consumer.destination);
    if (destinations.length === 0) {
      return;
    }
    const now = this.#clock.now();
    this.#sql.transaction(() => {
      for (const event of events) {
        const row = this.#sql.exec(
          "INSERT INTO outbox_events (topic, id, time, data) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT (topic, id) DO NOTHING RETURNING seq",
          topic,
          event.id,
          event.time ?? now,
          JSON.stringify(event.data),
        )[0];
        if (row === undefined) {
          continue;
        }
        for (const destination of destinations) {
          this.#sql.exec(
            "INSERT INTO outbox_deliveries (seq, destination, next_at) VALUES (?, ?, ?)",
            row.seq ?? null,
            destination,
            now,
          );
        }
      }
    });
  }

  /**
   * Replaces the consumers (destinations configured in governance change with a snapshot).
   * Pending deliveries to a destination that is gone are dropped, as a queue consumer drops
   * messages for a destination removed from the configuration; the rest carry on.
   */
  reconfigure(consumers: readonly EventConsumer[]): void {
    assertConsumers(consumers);
    this.#consumers = consumers;
    const kept = consumers.map((consumer) => consumer.destination);
    this.#sql.transaction(() => {
      const placeholders = kept.map(() => "?").join(", ");
      this.#sql.exec(
        kept.length === 0
          ? "DELETE FROM outbox_deliveries"
          : `DELETE FROM outbox_deliveries WHERE destination NOT IN (${placeholders})`,
        ...kept,
      );
      this.#sql.exec(
        "DELETE FROM outbox_events WHERE NOT EXISTS (SELECT 1 FROM outbox_deliveries d WHERE d.seq = outbox_events.seq)",
      );
    });
  }

  /** Deliveries not yet done or dead-lettered. */
  pending(): number {
    return asNumber(this.#sql.exec("SELECT count(*) AS n FROM outbox_deliveries")[0]?.n);
  }

  /** The earliest time a pending delivery is due, or `null`. */
  nextDue(): number | null {
    const row = this.#sql.exec("SELECT min(next_at) AS at FROM outbox_deliveries")[0];
    return typeof row?.at === "number" ? row.at : null;
  }

  async deliverDue(): Promise<OutboxReport> {
    const reports = await Promise.all(this.#consumers.map((consumer) => this.#deliverTo(consumer)));
    return reports.reduce(
      (sum, report) => ({
        delivered: sum.delivered + report.delivered,
        retried: sum.retried + report.retried,
        deadLettered: sum.deadLettered + report.deadLettered,
      }),
      { delivered: 0, retried: 0, deadLettered: 0 },
    );
  }

  async #deliverTo(consumer: EventConsumer): Promise<OutboxReport> {
    const now = this.#clock.now();
    const rows = this.#sql.exec(
      "SELECT d.seq, d.attempts, e.topic, e.id, e.time, e.data FROM outbox_deliveries d " +
        "JOIN outbox_events e ON e.seq = d.seq WHERE d.destination = ? AND d.next_at <= ? " +
        "ORDER BY d.next_at, d.seq LIMIT ?",
      consumer.destination,
      now,
      this.#policy.batchSize,
    );
    if (rows.length === 0) {
      return { delivered: 0, retried: 0, deadLettered: 0 };
    }
    const batch = rows.map((row) => ({
      seq: asNumber(row.seq),
      envelope: {
        id: asString(row.id),
        topic: asString(row.topic),
        time: asNumber(row.time),
        data: parseJson(asString(row.data)),
        attempt: asNumber(row.attempts) + 1,
      },
    }));
    try {
      await consumer.deliver(batch.map((item) => item.envelope));
    } catch (error) {
      return this.#failed(consumer.destination, batch, errorMessage(error));
    }
    this.#sql.transaction(() => {
      for (const item of batch) {
        this.#done(consumer.destination, item.seq);
      }
    });
    return { delivered: batch.length, retried: 0, deadLettered: 0 };
  }

  async #failed(
    destination: string,
    batch: readonly { seq: number; envelope: EventEnvelope }[],
    error: string,
  ): Promise<OutboxReport> {
    let retried = 0;
    let deadLettered = 0;
    for (const item of batch) {
      if (item.envelope.attempt >= this.#policy.maxAttempts) {
        await this.#deadLetter({ destination, event: item.envelope, error });
        this.#done(destination, item.seq);
        deadLettered += 1;
      } else {
        this.#sql.exec(
          "UPDATE outbox_deliveries SET attempts = ?, next_at = ? WHERE destination = ? AND seq = ?",
          item.envelope.attempt,
          this.#clock.now() + this.#policy.backoffMs(item.envelope.attempt),
          destination,
          item.seq,
        );
        retried += 1;
      }
    }
    return { delivered: 0, retried, deadLettered };
  }

  #done(destination: string, seq: number): void {
    this.#sql.exec(
      "DELETE FROM outbox_deliveries WHERE destination = ? AND seq = ?",
      destination,
      seq,
    );
    this.#sql.exec(
      "DELETE FROM outbox_events WHERE seq = ? AND NOT EXISTS (SELECT 1 FROM outbox_deliveries WHERE seq = ?)",
      seq,
      seq,
    );
  }
}

/**
 * A dead-letter sink that writes each letter as JSON to the blob store under
 * `<prefix><destination>/<time>-<event hash>.json` (characters a key cannot hold become
 * `_`), where an operator can inspect and
 * replay it.
 */
export function deadLettersToBlobStore(
  blobs: BlobStore,
  clock: Clock,
  prefix = "dead-letters/",
): (letter: DeadLetter) => Promise<void> {
  return async (letter) => {
    const name = `${clock.now()}-${sha256Hex(`${letter.event.topic}\n${letter.event.id}`).slice(0, 16)}`;
    const folder = letter.destination.replace(/[^A-Za-z0-9._-]/g, "_");
    const key = `${prefix}${folder}/${name}.json`;
    assertBlobKey(key);
    await blobs.put(key, utf8(JSON.stringify(letter)), { ifAbsent: true });
  };
}
