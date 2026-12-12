import { NoopTelemetry, SystemClock } from "@kiwi/ports";
import { describe, expect, it, vi } from "vitest";
import { IntervalScheduler } from "../src/index.js";

// In its own file: fake timers here never touch the worker loops of the conformance suites.
describe("IntervalScheduler timer", () => {
  it("fires on each minute boundary while running", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 0, 30));
      const ticks: number[] = [];
      const scheduler = new IntervalScheduler(
        [
          {
            name: "every",
            periodMinutes: 1,
            run: async (tick) => void ticks.push(tick.scheduledTime),
          },
        ],
        new SystemClock(),
        new NoopTelemetry(),
      );
      scheduler.run();
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      scheduler.stop();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(ticks).toEqual([1, 2, 3].map((m) => Date.UTC(2026, 0, 1, 12, m)));
    } finally {
      vi.useRealTimers();
    }
  });
});
