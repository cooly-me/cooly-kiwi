import { describe, expect, it } from "vitest";
import { cronOf, type ScheduledTask, type Tick, type TickReport } from "../scheduler.js";

export interface SchedulerHarness {
  /**
   * Makes the platform tick at `minute` (ms since the epoch, a minute boundary) the way it
   * would in production (every cron trigger due that minute on Cloudflare, the minute timer
   * on Node) and returns the combined report.
   */
  tick(minute: number): Promise<TickReport>;
  /** Stops timers the harness started. */
  close?(): Promise<void>;
}

export type MakeScheduler = (
  tasks: readonly ScheduledTask[],
) => Promise<SchedulerHarness> | SchedulerHarness;

const MINUTE = 60_000;
/** 2026-05-01T23:50:00Z */
const START = 1777679400000;

class Counting implements ScheduledTask {
  readonly ticks: Tick[] = [];

  constructor(
    readonly name: string,
    readonly periodMinutes: ScheduledTask["periodMinutes"],
    readonly fail = false,
  ) {}

  async run(tick: Tick): Promise<void> {
    this.ticks.push(tick);
    if (this.fail) {
      throw new Error(`${this.name} failed`);
    }
  }
}

/** The Scheduler contract. */
export function describeScheduler(name: string, make: MakeScheduler): void {
  describe(`Scheduler conformance: ${name}`, () => {
    it("fires each task on the minutes of its period, across midnight", async () => {
      const every = new Counting("every-minute", 1);
      const five = new Counting("five", 5);
      const hourly = new Counting("hourly", 60);
      const daily = new Counting("daily", 1440);
      const harness = await make([every, five, hourly, daily]);
      try {
        for (let minute = 0; minute < 20; minute++) {
          await harness.tick(START + minute * MINUTE);
        }
      } finally {
        await harness.close?.();
      }
      expect(every.ticks).toHaveLength(20);
      expect(five.ticks.map((t) => new Date(t.scheduledTime).toISOString().slice(11, 16))).toEqual([
        "23:50",
        "23:55",
        "00:00",
        "00:05",
      ]);
      expect(hourly.ticks.map((t) => t.scheduledTime)).toEqual([Date.UTC(2026, 4, 2)]);
      expect(daily.ticks.map((t) => t.scheduledTime)).toEqual([Date.UTC(2026, 4, 2)]);
      expect(five.ticks.every((t) => t.task === "five")).toBe(true);
    });

    it("isolates a failing task", async () => {
      const broken = new Counting("broken", 1, true);
      const fine = new Counting("fine", 1);
      const harness = await make([broken, fine]);
      try {
        const report = await harness.tick(START);
        expect(report.ran).toEqual(["fine"]);
        expect(report.failed).toEqual([{ task: "broken", error: "Error: broken failed" }]);
        expect(fine.ticks).toHaveLength(1);
      } finally {
        await harness.close?.();
      }
    });

    it("refuses duplicate names and unsupported periods", async () => {
      expect(() => make([new Counting("a", 1), new Counting("a", 5)])).toThrow();
      expect(() => make([new Counting("seven", 7 as ScheduledTask["periodMinutes"])])).toThrow();
    });

    it("maps periods to exact cron expressions", () => {
      expect(cronOf(1)).toBe("* * * * *");
      expect(cronOf(15)).toBe("*/15 * * * *");
      expect(cronOf(60)).toBe("0 * * * *");
      expect(cronOf(360)).toBe("0 */6 * * *");
      expect(cronOf(1440)).toBe("0 0 * * *");
    });
  });
}
