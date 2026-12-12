import {
  QUEUE_LIMITS,
  queueMessageBytes,
  type KiwiQueueMessage,
  type QueueProducer,
} from "../src/index.js";

interface Pending {
  readonly id: string;
  readonly body: KiwiQueueMessage;
  attempts: number;
}

export interface ManualQueueOptions {
  /** The queue's `max_retries`: a message retried more often is dropped by the platform. */
  readonly maxRetries?: number;
  /** Makes `sendBatch` fail for batches holding a matching message. */
  readonly refuse?: (body: KiwiQueueMessage) => boolean;
}

/**
 * A queue the test drives by hand, with Cloudflare Queues' semantics and limits:
 * `sendBatch` refuses more than 100 messages, more than 256 KB, or a message over 128 KB
 * (1 KB = 1000 bytes, about 100 bytes of metadata per message); a message is acknowledged
 * by `ack()` or by its batch's handler returning, retried by `retry()` or by the handler
 * throwing, carries its delivery count in `attempts`, and is dropped after `maxRetries`
 * retries. Delays are not waited out.
 */
export class ManualQueue implements QueueProducer {
  readonly #pending: Pending[] = [];
  readonly #maxRetries: number;
  readonly #refuse: (body: KiwiQueueMessage) => boolean;
  readonly dropped: KiwiQueueMessage[] = [];
  #next = 0;

  constructor(options: ManualQueueOptions = {}) {
    this.#maxRetries = options.maxRetries ?? 10;
    this.#refuse = options.refuse ?? (() => false);
  }

  async sendBatch(
    messages: Iterable<{ body: KiwiQueueMessage; contentType?: string }>,
  ): Promise<void> {
    const list = [...messages];
    if (list.length > QUEUE_LIMITS.batchMessages) {
      throw new Error(`BatchCountOutOfBounds: ${list.length} messages`);
    }
    let total = 0;
    for (const message of list) {
      if (message.contentType !== "json") {
        throw new Error("the bus sends JSON messages, whose size is their UTF-8 JSON");
      }
      const size = queueMessageBytes(message.body);
      if (size > QUEUE_LIMITS.messageBytes) {
        throw new Error(`MessageSizeOutOfBounds: ${size} bytes`);
      }
      total += size;
    }
    if (total > QUEUE_LIMITS.batchBytes) {
      throw new Error(`BatchSizeOutOfBounds: ${total} bytes`);
    }
    if (list.some((message) => this.#refuse(message.body))) {
      throw new Error("the queue refused the batch");
    }
    for (const message of list) {
      this.#pending.push({
        id: `m${++this.#next}`,
        body: structuredClone(message.body),
        attempts: 1,
      });
    }
  }

  /**
   * Delivers every pending message once: what is retried stays pending for a later round,
   * as a delay would keep it.
   */
  async step(
    handler: (batch: Pick<MessageBatch<KiwiQueueMessage>, "messages">) => Promise<void>,
  ): Promise<void> {
    const taken = this.#pending.splice(0, this.#pending.length);
    const outcome = new Map<string, "ack" | "retry">();
    const messages: Message<KiwiQueueMessage>[] = taken.map((item) => ({
      id: item.id,
      timestamp: new Date(),
      body: item.body,
      attempts: item.attempts,
      ack: () => void outcome.set(item.id, "ack"),
      retry: () => void outcome.set(item.id, "retry"),
    }));
    let threw = false;
    try {
      await handler({ messages });
    } catch {
      threw = true;
    }
    for (const item of taken) {
      if ((outcome.get(item.id) ?? (threw ? "retry" : "ack")) === "retry") {
        item.attempts += 1;
        this.#pending.push(item);
      }
    }
  }

  async drain(
    handler: (batch: Pick<MessageBatch<KiwiQueueMessage>, "messages">) => Promise<void>,
    maxBatches = 1000,
  ): Promise<void> {
    for (let round = 0; round < maxBatches && this.#pending.length > 0; round++) {
      const taken = this.#pending.splice(0, QUEUE_LIMITS.batchMessages);
      const outcome = new Map<string, "ack" | "retry">();
      const messages: Message<KiwiQueueMessage>[] = taken.map((item) => ({
        id: item.id,
        timestamp: new Date(),
        body: item.body,
        attempts: item.attempts,
        ack: () => void outcome.set(item.id, "ack"),
        retry: () => void outcome.set(item.id, "retry"),
      }));
      let threw = false;
      try {
        await handler({ messages });
      } catch {
        threw = true;
      }
      for (const item of taken) {
        const decided = outcome.get(item.id) ?? (threw ? "retry" : "ack");
        if (decided === "retry") {
          if (item.attempts > this.#maxRetries) {
            this.dropped.push(item.body);
          } else {
            item.attempts += 1;
            this.#pending.push(item);
          }
        }
      }
    }
    if (this.#pending.length > 0) {
      throw new Error("the queue did not drain");
    }
    if (this.dropped.length > 0) {
      throw new Error(`the platform dropped ${this.dropped.length} messages without a dead letter`);
    }
  }
}
