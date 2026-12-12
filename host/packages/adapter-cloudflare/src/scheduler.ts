import {
  TickDispatcher,
  cronsFor,
  type ScheduledTask,
  type Scheduler,
  type TickReport,
} from "@kiwi/ports";

/**
 * The scheduler on cron triggers. The Worker configures one trigger per period
 * ({@link CronScheduler.triggers}); each invocation runs the tasks of the expression that
 * fired.
 */
export class CronScheduler implements Scheduler {
  readonly #dispatcher: TickDispatcher;
  readonly triggers: readonly string[];

  constructor(tasks: readonly ScheduledTask[]) {
    this.#dispatcher = new TickDispatcher(tasks);
    this.triggers = Object.freeze(cronsFor(tasks));
  }

  fire(scheduledTime: number, cron?: string): Promise<TickReport> {
    return this.#dispatcher.fire(scheduledTime, cron);
  }

  /** The Worker's `scheduled` handler body. */
  scheduled(controller: ScheduledController): Promise<TickReport> {
    return this.fire(controller.scheduledTime, controller.cron);
  }
}
