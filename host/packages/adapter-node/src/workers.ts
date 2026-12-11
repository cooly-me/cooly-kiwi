import {
  JobStore,
  SqlJobRunner,
  SqlOutbox,
  TickDispatcher,
  type Clock,
  type DeadLetter,
  type DeliveryPolicy,
  type EventBus,
  type EventConsumer,
  type JobDefinition,
  type JobRunner,
  type JobStatus,
  type JsonValue,
  type OutboxReport,
  type PublishedEvent,
  type ScheduledTask,
  type Scheduler,
  type TickReport,
  type Telemetry,
} from "@kiwi/ports";
import { NodeSqlStore } from "./sqlite.js";

/** A loop that runs `step` until it reports no work, then waits `idleMs` or a wake-up. */
class WorkLoop {
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #stopped = true;
  #again = false;

  constructor(
    readonly idleMs: number,
    readonly step: () => Promise<boolean>,
    readonly onError: (error: unknown) => void,
  ) {}

  start(): void {
    this.#stopped = false;
    this.wake();
  }

  wake(): void {
    if (this.#stopped) {
      return;
    }
    if (this.#running) {
      this.#again = true;
      return;
    }
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    void this.#run();
  }

  async #run(): Promise<void> {
    this.#running = true;
    try {
      while (!this.#stopped && (await this.step())) {
        this.#again = false;
      }
    } catch (error) {
      this.onError(error);
    } finally {
      this.#running = false;
    }
    if (this.#stopped) {
      return;
    }
    if (this.#again) {
      this.#again = false;
      this.wake();
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.wake();
    }, this.idleMs);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    while (this.#running) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

export interface NodeJobRunnerOptions {
  /** The SQLite file of the job table. */
  readonly path: string;
  readonly definitions: readonly JobDefinition[];
  readonly clock: Clock;
  readonly telemetry: Telemetry;
  /** This process's name in claims (no `:`); each loop adds its number. */
  readonly worker: string;
  /** Jobs run at once, one worker loop each. */
  readonly concurrency?: number;
  /** How often an idle runner looks for work (a crashed run's lease expiring). */
  readonly pollMs?: number;
  readonly leaseMs?: number;
  /** Runs a job may start before it fails as abandoned. */
  readonly maxRuns?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** The job runner on a SQLite job table with in-process worker loops. */
export class NodeJobRunner implements JobRunner {
  readonly #sql: NodeSqlStore;
  readonly #runners: readonly SqlJobRunner[];
  readonly #loops: readonly WorkLoop[];

  constructor(options: NodeJobRunnerOptions) {
    this.#sql = new NodeSqlStore(options.path);
    const store = new JobStore(this.#sql, options.clock, options.maxRuns);
    this.#runners = Array.from(
      { length: Math.max(1, options.concurrency ?? 2) },
      (_, index) =>
        new SqlJobRunner(store, options.definitions, {
          worker: `${options.worker}-${index + 1}`,
          ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
          ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        }),
    );
    this.#loops = this.#runners.map(
      (runner) =>
        new WorkLoop(
          options.pollMs ?? 5_000,
          () => runner.runOne(),
          (error) =>
            options.telemetry.log("error", "job loop failed", {
              "exception.message": String(error),
            }),
        ),
    );
  }

  #first(): SqlJobRunner {
    const runner = this.#runners[0];
    if (runner === undefined) {
      throw new Error("a job runner has at least one loop");
    }
    return runner;
  }

  async start(kind: string, id: string, input: JsonValue): Promise<JobStatus> {
    const status = await this.#first().start(kind, id, input);
    for (const loop of this.#loops) {
      loop.wake();
    }
    return status;
  }

  status(id: string): Promise<JobStatus | null> {
    return this.#first().status(id);
  }

  /** Starts the worker loops. */
  run(): void {
    for (const loop of this.#loops) {
      loop.start();
    }
  }

  async stop(): Promise<void> {
    await Promise.all(this.#loops.map((loop) => loop.stop()));
    this.#sql.close();
  }
}

export interface NodeEventBusOptions {
  /** The SQLite file of the outbox. */
  readonly path: string;
  readonly consumers: readonly EventConsumer[];
  readonly deadLetter: (letter: DeadLetter) => Promise<void>;
  readonly clock: Clock;
  readonly telemetry: Telemetry;
  readonly policy?: DeliveryPolicy;
  readonly pollMs?: number;
}

/** The event bus on a SQLite outbox with an in-process delivery loop. */
export class NodeEventBus implements EventBus {
  readonly #sql: NodeSqlStore;
  readonly #outbox: SqlOutbox;
  readonly #loop: WorkLoop;

  constructor(options: NodeEventBusOptions) {
    this.#sql = new NodeSqlStore(options.path);
    this.#outbox = new SqlOutbox(
      this.#sql,
      options.clock,
      options.consumers,
      options.deadLetter,
      options.policy,
    );
    this.#loop = new WorkLoop(
      options.pollMs ?? 1_000,
      async () => {
        const report = await this.#outbox.deliverDue();
        return report.delivered + report.retried + report.deadLettered > 0;
      },
      (error) =>
        options.telemetry.log("error", "outbox delivery failed", {
          "exception.message": String(error),
        }),
    );
  }

  async publish(topic: string, events: readonly PublishedEvent[]): Promise<void> {
    await this.#outbox.publish(topic, events);
    this.#loop.wake();
  }

  /** Replaces the consumers; deliveries to destinations that are gone are dropped. */
  reconfigure(consumers: readonly EventConsumer[]): void {
    this.#outbox.reconfigure(consumers);
    this.#loop.wake();
  }

  /** Delivers everything due now, once (tests and shutdown). */
  deliverDue(): Promise<OutboxReport> {
    return this.#outbox.deliverDue();
  }

  pending(): number {
    return this.#outbox.pending();
  }

  /** When the earliest pending delivery is due, or `null`. */
  nextDue(): number | null {
    return this.#outbox.nextDue();
  }

  run(): void {
    this.#loop.start();
  }

  async stop(): Promise<void> {
    await this.#loop.stop();
    this.#sql.close();
  }
}

/** Fires the tasks every minute, on the minute boundary, from an in-process timer. */
export class IntervalScheduler implements Scheduler {
  readonly #dispatcher: TickDispatcher;
  readonly #clock: Clock;
  readonly #telemetry: Telemetry;
  #timer: NodeJS.Timeout | null = null;

  constructor(tasks: readonly ScheduledTask[], clock: Clock, telemetry: Telemetry) {
    this.#dispatcher = new TickDispatcher(tasks);
    this.#clock = clock;
    this.#telemetry = telemetry;
  }

  fire(scheduledTime: number, cron?: string): Promise<TickReport> {
    return this.#dispatcher.fire(scheduledTime, cron);
  }

  run(): void {
    if (this.#timer !== null) {
      return;
    }
    const arm = (): void => {
      const now = this.#clock.now();
      const next = Math.floor(now / 60_000) * 60_000 + 60_000;
      this.#timer = setTimeout(() => {
        void this.fire(next).then(
          (report) => {
            for (const failure of report.failed) {
              this.#telemetry.log("error", "scheduled task failed", {
                "kiwi.task": failure.task,
                "exception.message": failure.error,
              });
            }
          },
          (error: unknown) =>
            this.#telemetry.log("error", "tick failed", { "exception.message": String(error) }),
        );
        arm();
      }, next - now);
      this.#timer.unref();
    };
    arm();
  }

  stop(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }
}
