import {
  DEFAULT_DELIVERY,
  assertConsumers,
  assertDeliveryPolicy,
  assertEvents,
  assertTopic,
  PortError,
  errorMessage,
  utf8,
  type Clock,
  type DeadLetter,
  type DeliveryPolicy,
  type EventBus,
  type EventConsumer,
  type EventEnvelope,
  type JsonValue,
  type PublishedEvent,
} from "@kiwi/ports";

/**
 * Messages on the Kiwi queue. A publish sends one `fanout` message per event; its consumer
 * turns it into one `deliver` message per subscribed destination, so each destination is
 * acknowledged, retried and dead-lettered on its own.
 */
export type KiwiQueueMessage =
  | {
      readonly kind: "fanout";
      readonly topic: string;
      readonly id: string;
      readonly time: number;
      readonly data: JsonValue;
    }
  | {
      readonly kind: "deliver";
      readonly destination: string;
      readonly topic: string;
      readonly id: string;
      readonly time: number;
      readonly data: JsonValue;
    };

/** The part of a Queue producer binding the bus uses. */
export interface QueueProducer {
  sendBatch(messages: Iterable<{ body: KiwiQueueMessage; contentType: "json" }>): Promise<unknown>;
}

/**
 * Cloudflare Queues' limits (1 KB = 1000 bytes): 128 KB per message and 256 KB and 100
 * messages per `sendBatch`, each message counting about 100 bytes of metadata. Messages are
 * sent as JSON, so their size is their UTF-8 JSON; an event's data is at most
 * `EVENT_DATA_MAX` (64 KiB), which leaves room for the envelope.
 */
export const QUEUE_LIMITS = Object.freeze({
  messageBytes: 128_000,
  batchBytes: 256_000,
  batchMessages: 100,
  metadataBytes: 100,
});

/** The bytes a message counts towards the Queues limits. */
export function queueMessageBytes(body: KiwiQueueMessage): number {
  return utf8(JSON.stringify(body)).byteLength + QUEUE_LIMITS.metadataBytes;
}

/**
 * The event bus on Cloudflare Queues. Configure the queue's `max_retries` at least
 * `policy.maxAttempts`, so this consumer, not the platform, decides when to dead-letter.
 */
export class QueueEventBus implements EventBus {
  readonly #queue: QueueProducer;
  readonly #consumers: readonly EventConsumer[];
  readonly #deadLetter: (letter: DeadLetter) => Promise<void>;
  readonly #policy: DeliveryPolicy;
  readonly #clock: Clock;

  constructor(
    queue: QueueProducer,
    consumers: readonly EventConsumer[],
    deadLetter: (letter: DeadLetter) => Promise<void>,
    clock: Clock,
    policy: DeliveryPolicy = DEFAULT_DELIVERY,
  ) {
    assertConsumers(consumers);
    assertDeliveryPolicy(policy);
    this.#queue = queue;
    this.#consumers = consumers;
    this.#deadLetter = deadLetter;
    this.#policy = policy;
    this.#clock = clock;
  }

  async publish(topic: string, events: readonly PublishedEvent[]): Promise<void> {
    assertTopic(topic);
    assertEvents(events);
    if (!this.#consumers.some((consumer) => consumer.topics.includes(topic))) {
      return;
    }
    const now = this.#clock.now();
    const messages = events.map((event) => ({
      body: {
        kind: "fanout" as const,
        topic,
        id: event.id,
        time: event.time ?? now,
        data: event.data,
      },
    }));
    await this.#send(messages);
  }

  /** Sends in batches that stay within the Queues limits by count and by bytes. */
  async #send(messages: readonly { body: KiwiQueueMessage }[]): Promise<void> {
    let batch: { body: KiwiQueueMessage; contentType: "json" }[] = [];
    let bytes = 0;
    for (const message of messages) {
      const size = queueMessageBytes(message.body);
      if (size > QUEUE_LIMITS.messageBytes) {
        throw new PortError(
          "invalid_argument",
          `a queue message of ${size} bytes is over the limit`,
        );
      }
      if (batch.length === QUEUE_LIMITS.batchMessages || bytes + size > QUEUE_LIMITS.batchBytes) {
        await this.#queue.sendBatch(batch);
        batch = [];
        bytes = 0;
      }
      batch.push({ body: message.body, contentType: "json" });
      bytes += size;
    }
    if (batch.length > 0) {
      await this.#queue.sendBatch(batch);
    }
  }

  /** The queue consumer: call it from the Worker's `queue` handler. */
  async handleBatch(batch: Pick<MessageBatch<KiwiQueueMessage>, "messages">): Promise<void> {
    const deliveries = new Map<string, Message<KiwiQueueMessage>[]>();
    for (const message of batch.messages) {
      const body = message.body;
      if (body.kind === "fanout") {
        await this.#fanOut(message, body);
      } else {
        const list = deliveries.get(body.destination) ?? [];
        list.push(message);
        deliveries.set(body.destination, list);
      }
    }
    await Promise.all(
      [...deliveries].map(([destination, messages]) => this.#deliver(destination, messages)),
    );
  }

  async #fanOut(
    message: Message<KiwiQueueMessage>,
    body: Extract<KiwiQueueMessage, { kind: "fanout" }>,
  ): Promise<void> {
    const destinations = this.#consumers.filter((consumer) => consumer.topics.includes(body.topic));
    try {
      await this.#send(
        destinations.map((consumer) => ({
          body: { ...body, kind: "deliver" as const, destination: consumer.destination },
        })),
      );
      message.ack();
    } catch (error) {
      if (message.attempts < this.#policy.maxAttempts) {
        message.retry({ delaySeconds: this.#delaySeconds(message.attempts) });
        return;
      }
      // The fan-out itself keeps failing: every destination of the event loses it, so each
      // gets a dead letter rather than the platform dropping the message silently.
      const reason = errorMessage(error);
      const event: EventEnvelope = {
        id: body.id,
        topic: body.topic,
        time: body.time,
        data: body.data,
        attempt: message.attempts,
      };
      for (const consumer of destinations) {
        await this.#deadLetter({ destination: consumer.destination, event, error: reason });
      }
      message.ack();
    }
  }

  async #deliver(
    destination: string,
    messages: readonly Message<KiwiQueueMessage>[],
  ): Promise<void> {
    const consumer = this.#consumers.find((candidate) => candidate.destination === destination);
    if (consumer === undefined) {
      // A destination removed from the configuration: nothing will ever take these.
      for (const message of messages) {
        message.ack();
      }
      return;
    }
    for (let start = 0; start < messages.length; start += this.#policy.batchSize) {
      const chunk = messages.slice(start, start + this.#policy.batchSize);
      const envelopes: EventEnvelope[] = chunk.map((message) => ({
        id: message.body.id,
        topic: message.body.topic,
        time: message.body.time,
        data: message.body.data,
        attempt: message.attempts,
      }));
      try {
        await consumer.deliver(envelopes);
        for (const message of chunk) {
          message.ack();
        }
      } catch (error) {
        const reason = errorMessage(error);
        for (const [index, message] of chunk.entries()) {
          const envelope = envelopes[index];
          if (envelope !== undefined && message.attempts >= this.#policy.maxAttempts) {
            await this.#deadLetter({ destination, event: envelope, error: reason });
            message.ack();
          } else {
            message.retry({ delaySeconds: this.#delaySeconds(message.attempts) });
          }
        }
      }
    }
  }

  #delaySeconds(attempt: number): number {
    return Math.min(43_200, Math.ceil(this.#policy.backoffMs(attempt) / 1000));
  }
}
