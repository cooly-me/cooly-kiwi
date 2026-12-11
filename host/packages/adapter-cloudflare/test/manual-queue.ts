import type { KiwiQueueMessage, QueueProducer } from "../src/index.js";

interface Pending {
  readonly id: string;
  readonly body: KiwiQueueMessage;
  attempts: number;
}

/**
 * A queue the test drives by hand, with Cloudflare Queues' consumer semantics: a message is
 * acknowledged by `ack()` or by its batch's handler returning, retried by `retry()` or by its
 * handler throwing, and carries its delivery count in `attempts`. Delays are not waited out.
 */
export class ManualQueue implements QueueProducer {
  readonly #pending: Pending[] = [];
  #next = 0;

  async sendBatch(messages: Iterable<{ body: KiwiQueueMessage }>): Promise<void> {
    for (const message of messages) {
      this.#pending.push({
        id: `m${++this.#next}`,
        body: structuredClone(message.body),
        attempts: 1,
      });
    }
  }

  async drain(
    handler: (batch: Pick<MessageBatch<KiwiQueueMessage>, "messages">) => Promise<void>,
    maxBatches = 500,
  ): Promise<void> {
    for (let round = 0; round < maxBatches && this.#pending.length > 0; round++) {
      const taken = this.#pending.splice(0, 100);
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
          item.attempts += 1;
          this.#pending.push(item);
        }
      }
    }
    if (this.#pending.length > 0) {
      throw new Error("the queue did not drain");
    }
  }
}
