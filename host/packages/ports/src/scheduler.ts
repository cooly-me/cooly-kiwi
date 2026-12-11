import { check } from "./errors.js";
import { errorMessage } from "./jobs.js";

/**
 * Periodic ticks. The server declares its tasks with a period in minutes; the adapter fires
 * them (a cron trigger per period on Cloudflare, a minute timer on Node). Periods divide an
 * hour or a day, so every period has an exact cron expression ({@link cronOf}) and the same
 * minutes fire on both platforms: a task is due at UTC minute-of-day `m` when
 * `m % period === 0`.
 *
 * A tick may be fired late, twice, or (when the platform is down) not at all, and a slow
 * task may still run when its next tick fires: tasks are idempotent and catch up on their
 * own, usually by starting durable jobs.
 */
export interface Scheduler {
  /**
   * Runs the tasks due at `scheduledTime` (ms since the epoch, on a minute boundary). With
   * `cron` (a Cloudflare trigger names its expression) only the tasks of that expression run.
   * A failing task is reported and never stops the others.
   */
  fire(scheduledTime: number, cron?: string): Promise<TickReport>;
}

export const PERIODS = Object.freeze([
  1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440,
] as const);

export type Period = (typeof PERIODS)[number];

export interface Tick {
  readonly task: string;
  readonly scheduledTime: number;
}

export interface ScheduledTask {
  readonly name: string;
  readonly periodMinutes: Period;
  run(tick: Tick): Promise<void>;
}

export interface TickReport {
  readonly ran: readonly string[];
  readonly failed: readonly { readonly task: string; readonly error: string }[];
}

/** The cron expression that fires every `period` minutes on the minutes Kiwi expects. */
export function cronOf(period: Period): string {
  if (period < 60) {
    return period === 1 ? "* * * * *" : `*/${period} * * * *`;
  }
  const hours = period / 60;
  return hours === 1 ? "0 * * * *" : hours === 24 ? "0 0 * * *" : `0 */${hours} * * *`;
}

export function isDue(period: Period, scheduledTime: number): boolean {
  const minuteOfDay = Math.floor(scheduledTime / 60_000) % 1440;
  return minuteOfDay % period === 0;
}

export function assertTasks(tasks: readonly ScheduledTask[]): void {
  const names = new Set<string>();
  for (const task of tasks) {
    check(/^[a-z][a-z0-9_.-]{0,63}$/.test(task.name), `invalid task name: ${task.name}`);
    check(!names.has(task.name), `task ${task.name} appears twice`);
    check(
      (PERIODS as readonly number[]).includes(task.periodMinutes),
      `invalid period for ${task.name}`,
    );
    names.add(task.name);
  }
}

/** The cron expressions a deployment must configure for `tasks`. */
export function cronsFor(tasks: readonly ScheduledTask[]): string[] {
  return [...new Set(tasks.map((task) => cronOf(task.periodMinutes)))].sort();
}

/** The scheduler logic both adapters share; they only decide when to call `fire`. */
export class TickDispatcher implements Scheduler {
  readonly #tasks: readonly ScheduledTask[];

  constructor(tasks: readonly ScheduledTask[]) {
    assertTasks(tasks);
    this.#tasks = tasks;
  }

  async fire(scheduledTime: number, cron?: string): Promise<TickReport> {
    check(Number.isSafeInteger(scheduledTime), "a tick has an integer time");
    const minute = Math.floor(scheduledTime / 60_000) * 60_000;
    const due = this.#tasks.filter((task) =>
      cron === undefined ? isDue(task.periodMinutes, minute) : cronOf(task.periodMinutes) === cron,
    );
    const outcomes = await Promise.allSettled(
      due.map((task) => task.run({ task: task.name, scheduledTime: minute })),
    );
    const ran: string[] = [];
    const failed: { task: string; error: string }[] = [];
    outcomes.forEach((outcome, index) => {
      const task = due[index];
      if (task === undefined) {
        return;
      }
      if (outcome.status === "fulfilled") {
        ran.push(task.name);
      } else {
        failed.push({ task: task.name, error: errorMessage(outcome.reason) });
      }
    });
    return { ran, failed };
  }
}
