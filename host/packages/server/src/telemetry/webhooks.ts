import {
  sha256Hex,
  toArrayBuffer,
  utf8,
  type Clock,
  type CorpusCoordinator,
  type EventConsumer,
  type EventEnvelope,
  type JsonValue,
  type Secrets,
} from "@kiwi/ports";
import { z } from "zod";
import { eventMatches, type WebhookDestination } from "../settings.js";
import { REPLAY_TOPIC, TELEMETRY_TOPIC, type TelemetryRecord } from "./audit.js";

/**
 * Telemetry destinations: CloudEvents 1.0 in batches (`application/cloudevents-batch+json`),
 * signed per Standard Webhooks. Each destination is its own consumer of the event bus, so it
 * is retried with backoff and dead-lettered to the blob store on its own; a paused
 * destination (the kill switch) receives nothing until it is resumed or the pause expires.
 */

/** One CloudEvents 1.0 event, in the JSON format. */
export interface CloudEvent {
  readonly specversion: "1.0";
  /** The SHA-256 of the record's bytes: receivers deduplicate by it. */
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly time: string;
  readonly datacontenttype: "application/json";
  readonly data: JsonValue;
  /** The record's batch in the corpus's audit chain (the `seq` a replay starts from). */
  readonly kiwiseq: number;
  readonly kiwicorpus: string;
}

const publishedSchema = z.object({
  corpus: z.string(),
  seq: z.number().int(),
  index: z.number().int(),
  record: z.string(),
  destination: z.string().optional(),
});

/** The destination name of a webhook on the event bus. */
export function webhookDestination(name: string): string {
  return `webhook.${name}`;
}

/** The deny-list subject that pauses a destination. */
export function pauseSubject(name: string): string {
  return `destination:${name}`;
}

/** Builds a destination's CloudEvent from a published record. */
export function cloudEventOf(origin: string, envelope: EventEnvelope): CloudEvent | null {
  const published = publishedSchema.safeParse(envelope.data);
  if (!published.success) {
    return null;
  }
  const record = JSON.parse(published.data.record) as TelemetryRecord;
  return {
    specversion: "1.0",
    id: sha256Hex(published.data.record),
    source: `${origin}/corpora/${published.data.corpus}`,
    type: record.kind === "call" ? "kiwi.audit" : record.type,
    time: record.ts,
    datacontenttype: "application/json",
    data: record as unknown as JsonValue,
    kiwiseq: published.data.seq,
    kiwicorpus: published.data.corpus,
  };
}

/** The signing key of a Standard Webhooks secret (`whsec_<base64>`, or raw text). */
function secretKey(secret: string): Uint8Array {
  if (secret.startsWith("whsec_")) {
    const binary = atob(secret.slice("whsec_".length));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }
  return utf8(secret);
}

/** `v1,<base64 HMAC-SHA256(secret, "<id>.<timestamp>.<body>")>`, per Standard Webhooks. */
export async function signWebhook(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(secretKey(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, toArrayBuffer(utf8(`${id}.${timestamp}.${body}`))),
  );
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

export class WebhookFailed extends Error {
  override readonly name = "WebhookFailed";
}

export class DestinationPaused extends Error {
  override readonly name = "DestinationPaused";
}

/**
 * How the event bus delivers telemetry: twelve attempts, backing off from 2 seconds to 6
 * hours, about 27 hours in all, so a destination paused for its full 24 hours (or down
 * for a day) still receives its events before they are dead-lettered.
 */
export const TELEMETRY_DELIVERY = Object.freeze({
  maxAttempts: 12,
  backoffMs: (attempt: number) => Math.min(2_000 * 4 ** (attempt - 1), 6 * 3_600_000),
  batchSize: 50,
});

export interface WebhookDeps {
  readonly origin: string;
  readonly corpus: string;
  readonly coordinator: CorpusCoordinator;
  readonly secrets: Secrets;
  readonly clock: Clock;
  readonly fetch: typeof globalThis.fetch;
}

/** The event bus consumer of one webhook destination. */
export class WebhookConsumer implements EventConsumer {
  readonly destination: string;
  readonly topics = Object.freeze([TELEMETRY_TOPIC, REPLAY_TOPIC]);
  readonly #hook: WebhookDestination;
  readonly #deps: WebhookDeps;

  constructor(hook: WebhookDestination, deps: WebhookDeps) {
    this.#hook = hook;
    this.#deps = deps;
    this.destination = webhookDestination(hook.name);
  }

  async deliver(envelopes: readonly EventEnvelope[]): Promise<void> {
    const paused = await this.#deps.coordinator
      .corpus(this.#deps.corpus)
      .denied([pauseSubject(this.#hook.name)]);
    if (paused.length > 0) {
      // Paused means "later": the bus retries with backoff and delivers after the resume,
      // or dead-letters once its attempts run out (TELEMETRY_DELIVERY outlasts a pause).
      throw new DestinationPaused(`${this.#hook.name} is paused`);
    }
    const events = envelopes
      .filter((envelope) => {
        const target = (envelope.data as { destination?: unknown } | null)?.destination;
        return envelope.topic === REPLAY_TOPIC ? target === this.#hook.name : true;
      })
      .map((envelope) => cloudEventOf(this.#deps.origin, envelope))
      .filter(
        (event): event is CloudEvent =>
          event !== null && eventMatches(this.#hook.events, event.type),
      );
    const unique = [...new Map(events.map((event) => [event.id, event])).values()];
    for (let start = 0; start < unique.length; start += this.#hook.batch) {
      await this.#post(unique.slice(start, start + this.#hook.batch));
    }
  }

  async #post(events: readonly CloudEvent[]): Promise<void> {
    const secret = await this.#deps.secrets.require(this.#hook.secret);
    const body = JSON.stringify(events);
    const id = `msg_${sha256Hex(events.map((event) => event.id).join(",")).slice(0, 32)}`;
    const timestamp = Math.floor(this.#deps.clock.now() / 1000);
    const response = await this.#deps.fetch(this.#hook.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/cloudevents-batch+json",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(secret, id, timestamp, body),
      },
      body,
    });
    await response.body?.cancel();
    if (response.status < 200 || response.status >= 300) {
      throw new WebhookFailed(`${this.#hook.name} answered ${response.status}`);
    }
  }
}
