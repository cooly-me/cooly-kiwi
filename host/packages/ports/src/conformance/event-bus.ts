import { describe, expect, it } from "vitest";
import { isPortError } from "../errors.js";
import type {
  DeadLetter,
  DeliveryPolicy,
  EventBus,
  EventConsumer,
  EventEnvelope,
} from "../events.js";

export interface EventBusHarness {
  readonly bus: EventBus;
  /** Runs delivery (and redelivery after backoff) until nothing is pending. */
  settle(): Promise<void>;
}

export type MakeEventBus = (
  consumers: readonly EventConsumer[],
  deadLetter: (letter: DeadLetter) => Promise<void>,
  policy: DeliveryPolicy,
) => Promise<EventBusHarness> | EventBusHarness;

/** A consumer that records what it receives and fails as told. */
class Recorder implements EventConsumer {
  readonly received: EventEnvelope[] = [];
  calls = 0;

  constructor(
    readonly destination: string,
    readonly topics: readonly string[],
    readonly failures: (call: number, events: readonly EventEnvelope[]) => boolean = () => false,
  ) {}

  async deliver(events: readonly EventEnvelope[]): Promise<void> {
    this.calls += 1;
    if (this.failures(this.calls, events)) {
      throw new Error(`${this.destination} is down`);
    }
    this.received.push(...events);
  }

  ids(): string[] {
    return [...new Set(this.received.map((event) => event.id))].sort();
  }
}

const POLICY: DeliveryPolicy = Object.freeze({ maxAttempts: 3, backoffMs: () => 0, batchSize: 10 });

/** The EventBus contract. */
export function describeEventBus(name: string, make: MakeEventBus): void {
  describe(`EventBus conformance: ${name}`, () => {
    it("delivers every event to every consumer of its topic", async () => {
      const audit = new Recorder("audit-archive", ["kiwi.audit"]);
      const hooks = new Recorder("webhook:ops", ["kiwi.audit", "kiwi.build.published"]);
      const other = new Recorder("webhook:other", ["kiwi.lint.findings"]);
      const { bus, settle } = await make([audit, hooks, other], async () => {}, POLICY);
      await bus.publish("kiwi.audit", [
        { id: "e1", data: { n: 1 }, time: 1_700_000_000_000 },
        { id: "e2", data: [1, 2] },
      ]);
      await bus.publish("kiwi.build.published", [{ id: "b1", data: "done" }]);
      await settle();
      expect(audit.ids()).toEqual(["e1", "e2"]);
      expect(hooks.ids()).toEqual(["b1", "e1", "e2"]);
      expect(other.received).toEqual([]);
      const e1 = audit.received.find((event) => event.id === "e1");
      expect(e1).toEqual({
        id: "e1",
        topic: "kiwi.audit",
        time: 1_700_000_000_000,
        data: { n: 1 },
        attempt: 1,
      });
      expect(typeof hooks.received.find((event) => event.id === "e2")?.time).toBe("number");
    });

    it("redelivers to a failing destination without repeating the others", async () => {
      const healthy = new Recorder("healthy", ["kiwi.audit"]);
      const flaky = new Recorder("flaky", ["kiwi.audit"], (call) => call === 1);
      const { bus, settle } = await make([healthy, flaky], async () => {}, POLICY);
      await bus.publish("kiwi.audit", [{ id: "x", data: null }]);
      await settle();
      expect(healthy.received.map((event) => event.id)).toEqual(["x"]);
      expect(flaky.received.map((event) => [event.id, event.attempt])).toEqual([["x", 2]]);
    });

    it("dead-letters after the last attempt and keeps going", async () => {
      const letters: DeadLetter[] = [];
      const broken = new Recorder("broken", ["kiwi.audit"], () => true);
      const fine = new Recorder("fine", ["kiwi.audit"]);
      const { bus, settle } = await make(
        [broken, fine],
        async (letter) => {
          letters.push(letter);
        },
        POLICY,
      );
      await bus.publish("kiwi.audit", [{ id: "lost", data: { important: true } }]);
      await settle();
      expect(fine.ids()).toEqual(["lost"]);
      expect(broken.calls).toBe(3);
      expect(letters).toHaveLength(1);
      expect(letters[0]).toMatchObject({
        destination: "broken",
        event: { id: "lost", topic: "kiwi.audit", data: { important: true }, attempt: 3 },
      });
      expect(letters[0]?.error).toContain("broken is down");
    });

    it("delivers large publishes in batches", async () => {
      const sink = new Recorder("sink", ["kiwi.audit"]);
      const batches: number[] = [];
      const counting: EventConsumer = {
        destination: "counting",
        topics: ["kiwi.audit"],
        async deliver(events) {
          batches.push(events.length);
        },
      };
      const { bus, settle } = await make([sink, counting], async () => {}, POLICY);
      await bus.publish(
        "kiwi.audit",
        Array.from({ length: 25 }, (_, i) => ({ id: `e${i}`, data: i })),
      );
      await settle();
      expect(sink.ids()).toHaveLength(25);
      expect(batches.reduce((a, b) => a + b, 0)).toBe(25);
      expect(Math.max(...batches)).toBeLessThanOrEqual(10);
    });

    it("delivers large events to many destinations", async () => {
      const sinks = ["a", "b", "c", "d", "e"].map(
        (name) => new Recorder(`sink-${name}`, ["kiwi.audit"]),
      );
      const letters: DeadLetter[] = [];
      const { bus, settle } = await make(
        sinks,
        async (letter) => void letters.push(letter),
        POLICY,
      );
      // Each event's data is close to the limit; five destinations multiply it.
      const big = "é".repeat(32_000);
      await bus.publish(
        "kiwi.audit",
        Array.from({ length: 6 }, (_, i) => ({ id: `big-${i}`, data: { i, big } })),
      );
      await settle();
      expect(letters).toEqual([]);
      for (const sink of sinks) {
        expect(sink.ids()).toEqual(["big-0", "big-1", "big-2", "big-3", "big-4", "big-5"]);
      }
    });

    it("refuses event data over 64 KiB of UTF-8", async () => {
      const { bus } = await make([new Recorder("ok", ["kiwi.audit"])], async () => {}, POLICY);
      await expect(
        bus.publish("kiwi.audit", [{ id: "x", data: "é".repeat(33_000) }]),
      ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
    });

    it("accepts publishes nobody subscribes to", async () => {
      const sink = new Recorder("sink", ["kiwi.audit"]);
      const { bus, settle } = await make([sink], async () => {}, POLICY);
      await bus.publish("kiwi.reconcile.done", [{ id: "r", data: null }]);
      await settle();
      expect(sink.received).toEqual([]);
    });

    it("refuses duplicate destinations, bad topics and bad events", async () => {
      expect(() =>
        make(
          [new Recorder("same", ["kiwi.audit"]), new Recorder("same", ["kiwi.audit"])],
          async () => {},
          POLICY,
        ),
      ).toThrow();
      const { bus } = await make([new Recorder("ok", ["kiwi.audit"])], async () => {}, POLICY);
      await expect(bus.publish("Bad Topic", [])).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      await expect(bus.publish("kiwi.audit", [{ id: "", data: null }])).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
    });
  });
}
