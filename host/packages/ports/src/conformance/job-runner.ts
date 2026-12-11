import { describe, expect, it } from "vitest";
import { isPortError } from "../errors.js";
import {
  NonRetryableError,
  type JobDefinition,
  type JobRunner,
  type JobStatus,
  type RetryPolicy,
} from "../jobs.js";
import type { JsonValue } from "../json.js";
import { uniqueName } from "../testing/index.js";

const FAST: RetryPolicy = Object.freeze({ limit: 3, delayMs: 5, backoff: "constant" });

function field(input: JsonValue, key: string): JsonValue {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? ((input as Record<string, JsonValue>)[key] ?? null)
    : null;
}

/**
 * The job kinds the JobRunner suite starts. An adapter registers exactly these with the
 * runner it hands to {@link describeJobRunner}. They are pure functions of their input and
 * the step attempt, so they behave the same on every platform.
 */
export function conformanceJobs(): JobDefinition[] {
  return [
    {
      kind: "echo",
      retries: FAST,
      async run(input, job) {
        const a = await job.step("a", async () => `a:${String(field(input, "value"))}`);
        const b = await job.step("b", async () => `${a}|b`);
        return `${b}|${job.id}`;
      },
    },
    {
      // "second" fails until its third attempt; "first" must not run again meanwhile.
      kind: "flaky",
      retries: FAST,
      async run(_input, job) {
        const first = await job.step("first", async ({ attempt }) => `first@${attempt}`);
        const second = await job.step("second", async ({ attempt }) => {
          if (attempt < 3) {
            throw new Error(`transient failure ${attempt}`);
          }
          return `second@${attempt}`;
        });
        return `${first} ${second}`;
      },
    },
    {
      kind: "doomed",
      retries: { limit: 2, delayMs: 5, backoff: "exponential" },
      async run(_input, job) {
        return job.step("never", async ({ attempt }) => {
          throw new Error(`doomed attempt ${attempt}`);
        });
      },
    },
    {
      kind: "fatal",
      retries: FAST,
      async run(_input, job) {
        return job.step("stop", async ({ attempt }) => {
          throw new NonRetryableError(`fatal at attempt ${attempt}`);
        });
      },
    },
    {
      kind: "oversize",
      retries: FAST,
      async run(_input, job) {
        return job.step("big", async () => "x".repeat(5000));
      },
    },
  ];
}

export interface JobRunnerHarness {
  /** A runner with {@link conformanceJobs} registered. */
  readonly runner: JobRunner;
  /** Lets the runner work until job `id` is finished, and returns its status. */
  settle(id: string): Promise<JobStatus>;
}

/** The JobRunner contract. Each test uses its own job ids. */
export function describeJobRunner(
  name: string,
  make: () => Promise<JobRunnerHarness> | JobRunnerHarness,
): void {
  describe(`JobRunner conformance: ${name}`, () => {
    it("runs a job's steps and records its output", async () => {
      const { runner, settle } = await make();
      const id = `corpus/${uniqueName("echo")}`;
      const started = await runner.start("echo", id, { value: 42 });
      expect(started).toMatchObject({ id, kind: "echo" });
      expect(["queued", "running", "succeeded"]).toContain(started.state);
      expect(await settle(id)).toEqual({
        id,
        kind: "echo",
        state: "succeeded",
        output: `a:42|a:42|b|${id}`,
        error: null,
      });
    });

    it("is idempotent by id: the first input wins", async () => {
      const { runner, settle } = await make();
      const id = uniqueName("same");
      await runner.start("echo", id, { value: "first" });
      const again = await runner.start("echo", id, { value: "second" });
      expect(again.id).toBe(id);
      expect((await settle(id)).output).toBe(`a:first|a:first|b|${id}`);
      const afterwards = await runner.start("echo", id, { value: "third" });
      expect(afterwards).toMatchObject({ state: "succeeded", output: `a:first|a:first|b|${id}` });
    });

    it("retries a failing step without running completed steps again", async () => {
      const { runner, settle } = await make();
      const id = uniqueName("flaky");
      await runner.start("flaky", id, null);
      expect(await settle(id)).toMatchObject({ state: "succeeded", output: "first@1 second@3" });
    });

    it("fails a job whose step runs out of retries", async () => {
      const { runner, settle } = await make();
      const id = uniqueName("doomed");
      await runner.start("doomed", id, null);
      const status = await settle(id);
      expect(status.state).toBe("failed");
      expect(status.output).toBeNull();
      expect(status.error).toContain("doomed attempt 3");
    });

    it("fails at once on a non-retryable error", async () => {
      const { runner, settle } = await make();
      const id = uniqueName("fatal");
      await runner.start("fatal", id, null);
      const status = await settle(id);
      expect(status.state).toBe("failed");
      expect(status.error).toContain("fatal at attempt 1");
    });

    it("fails a step whose output is not a small string", async () => {
      const { runner, settle } = await make();
      const id = uniqueName("oversize");
      await runner.start("oversize", id, null);
      expect((await settle(id)).state).toBe("failed");
    });

    it("answers null for an unknown id and refuses unknown kinds and bad ids", async () => {
      const { runner } = await make();
      expect(await runner.status(uniqueName("nothing"))).toBeNull();
      await expect(runner.start("no-such-kind", uniqueName("x"), null)).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      await expect(runner.start("echo", "bad id with spaces", null)).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
    });

    it("runs many jobs independently", async () => {
      const { runner, settle } = await make();
      const ids = Array.from({ length: 5 }, (_, i) => `${uniqueName("many")}/${i}`);
      await Promise.all(ids.map((id, i) => runner.start("echo", id, { value: i })));
      const statuses = await Promise.all(ids.map((id) => settle(id)));
      expect(statuses.map((s) => s.output)).toEqual(ids.map((id, i) => `a:${i}|a:${i}|b|${id}`));
    });
  });
}
