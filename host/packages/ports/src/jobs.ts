import { sleep as realSleep, type Clock } from "./clock.js";
import { PortError, check } from "./errors.js";
import { parseJson, type JsonValue } from "./json.js";
import {
  asNumber,
  asOptionalString,
  asString,
  migrate,
  type Migration,
  type SqlRow,
  type SqlStore,
} from "./sql.js";

/**
 * Durable, idempotent jobs: a build (`<corpus>/<commit>`), a backfill, a flush, a GC.
 *
 * A job runs its definition's `run`, which does its work in named steps. A step that
 * completed is never run again for that job: when the job is resumed (after a crash, a
 * deploy, a retry) the step returns the output it recorded. Step outputs are therefore
 * small strings, hashes and blob keys, never payloads (at most {@link STEP_OUTPUT_MAX}
 * characters); payloads go to the blob store first. A failing step is retried by its retry
 * policy; once it runs out, or throws {@link NonRetryableError}, the job fails.
 */
export interface JobRunner {
  /**
   * Starts job `id` of `kind` with `input`, unless a job with that id exists: then it
   * returns that job untouched (the first input wins). Resolves once the job is durable.
   */
  start(kind: string, id: string, input: JsonValue): Promise<JobStatus>;
  /** The job's status, or `null` when no job has that id. */
  status(id: string): Promise<JobStatus | null>;
}

export type JobState = "queued" | "running" | "succeeded" | "failed";

export interface JobStatus {
  readonly id: string;
  readonly state: JobState;
  /** The job's result once it succeeded. */
  readonly output: string | null;
  /** Why it failed. */
  readonly error: string | null;
}

export interface RetryPolicy {
  /** Retries after the first attempt (0 to 100). */
  readonly limit: number;
  /** Delay before the first retry. */
  readonly delayMs: number;
  readonly backoff: "constant" | "linear" | "exponential";
}

export interface StepOptions {
  readonly retries?: RetryPolicy;
}

export interface StepAttempt {
  /** 1 for the first attempt of the step, 2 for its first retry, … */
  readonly attempt: number;
}

export interface JobContext {
  readonly id: string;
  /**
   * Runs `fn` once for this job under `name` (1 to 128 characters, unique within a run) and
   * returns its output; on a resumed run returns the recorded output without running it.
   */
  step(
    name: string,
    fn: (attempt: StepAttempt) => Promise<string>,
    options?: StepOptions,
  ): Promise<string>;
}

export interface JobDefinition {
  readonly kind: string;
  /** The default retry policy of this job's steps. */
  readonly retries?: RetryPolicy;
  run(input: JsonValue, context: JobContext): Promise<string>;
}

/** Thrown by a step to fail the job at once, without retries. */
export class NonRetryableError extends Error {
  override readonly name = "NonRetryableError";
}

export const STEP_OUTPUT_MAX = 1024;
export const DEFAULT_RETRIES: RetryPolicy = Object.freeze({
  limit: 5,
  delayMs: 1_000,
  backoff: "exponential",
});

const JOB_ID = /^[A-Za-z0-9._:/@-]{1,256}$/;
const JOB_KIND = /^[a-z][a-z0-9_.-]{0,63}$/;

export function assertJobId(id: string): void {
  check(JOB_ID.test(id), `invalid job id: ${JSON.stringify(id)}`);
}

export function assertJobKind(kind: string): void {
  check(JOB_KIND.test(kind), `invalid job kind: ${JSON.stringify(kind)}`);
}

export function assertStepName(name: string): void {
  check(name.length >= 1 && name.length <= 128, "a step name is 1 to 128 characters");
}

export function assertStepOutput(output: unknown): asserts output is string {
  if (typeof output !== "string" || output.length > STEP_OUTPUT_MAX) {
    throw new NonRetryableError(
      `a step or job output is a string of at most ${STEP_OUTPUT_MAX} characters`,
    );
  }
}

export function assertRetryPolicy(policy: RetryPolicy): void {
  check(
    Number.isInteger(policy.limit) && policy.limit >= 0 && policy.limit <= 100,
    "retry limit is 0 to 100",
  );
  check(
    Number.isInteger(policy.delayMs) && policy.delayMs >= 0 && policy.delayMs <= 3_600_000,
    "retry delay is 0 to 1 h",
  );
}

/** The delay before retry number `retry` (1 for the first retry). */
export function retryDelay(policy: RetryPolicy, retry: number): number {
  switch (policy.backoff) {
    case "constant":
      return policy.delayMs;
    case "linear":
      return policy.delayMs * retry;
    case "exponential":
      return policy.delayMs * 2 ** (retry - 1);
  }
}

export function definitionsByKind(
  definitions: readonly JobDefinition[],
): ReadonlyMap<string, JobDefinition> {
  const map = new Map<string, JobDefinition>();
  for (const definition of definitions) {
    assertJobKind(definition.kind);
    if (definition.retries !== undefined) {
      assertRetryPolicy(definition.retries);
    }
    check(!map.has(definition.kind), `job kind ${definition.kind} is defined twice`);
    map.set(definition.kind, definition);
  }
  return map;
}

export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.slice(0, 2000);
}

// ---------------------------------------------------------------------------------------
// The job table and its state machine:
//
//   queued ──claim──▶ running ──run resolves──▶ succeeded
//      ▲                 │  └──run throws────▶ failed
//      └──lease expires──┘
//
// A running job holds a lease that its runner renews while it works; a lease that expires
// (the process died) makes the job claimable again, and the new run replays recorded steps.
// ---------------------------------------------------------------------------------------

const JOB_SCHEMA: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    statements: Object.freeze([
      "CREATE TABLE jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, input TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed')), output TEXT, error TEXT, runs INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, lease_until INTEGER, claim TEXT) WITHOUT ROWID",
      "CREATE INDEX jobs_claim ON jobs (state, created_at)",
      "CREATE TABLE job_steps (job_id TEXT NOT NULL, name TEXT NOT NULL, done INTEGER NOT NULL, output TEXT, attempts INTEGER NOT NULL, error TEXT, PRIMARY KEY (job_id, name)) WITHOUT ROWID",
    ]),
  }),
]);

/**
 * A job claimed by one run. `claim` is unique to that run (`<worker>:<run number>`); every
 * write of the run names it, and a write whose claim is no longer the job's is refused, so
 * a run that lost its lease can never record a step or an outcome.
 */
export interface ClaimedJob {
  readonly id: string;
  readonly kind: string;
  readonly input: JsonValue;
  readonly claim: string;
}

/** Raised inside a run that no longer holds its job. */
export class LostClaimError extends Error {
  override readonly name = "LostClaimError";
}

export class JobStore {
  readonly #sql: SqlStore;
  readonly #clock: Clock;
  readonly #maxRuns: number;

  /** `maxRuns`: runs a job may start before it fails as abandoned (each lost lease is one). */
  constructor(sql: SqlStore, clock: Clock, maxRuns = 10) {
    check(Number.isInteger(maxRuns) && maxRuns >= 1, "maxRuns is at least 1");
    this.#sql = sql;
    this.#clock = clock;
    this.#maxRuns = maxRuns;
    migrate(sql, "kiwi_jobs", JOB_SCHEMA);
  }

  create(kind: string, id: string, input: JsonValue): JobStatus {
    assertJobKind(kind);
    assertJobId(id);
    const text = JSON.stringify(input);
    check(text.length <= 64 * 1024, "job input is at most 64 KiB of JSON");
    const now = this.#clock.now();
    this.#sql.exec(
      "INSERT INTO jobs (id, kind, input, state, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?) " +
        "ON CONFLICT (id) DO NOTHING",
      id,
      kind,
      text,
      now,
      now,
    );
    const status = this.get(id);
    if (status === null) {
      throw new Error("job vanished after insert");
    }
    return status;
  }

  get(id: string): JobStatus | null {
    const row = this.#sql.exec("SELECT id, state, output, error FROM jobs WHERE id = ?", id)[0];
    return row === undefined ? null : jobStatus(row);
  }

  /**
   * Claims the oldest runnable job for `worker`, or `null`. A job whose lease expired is
   * runnable again, unless it already started `maxRuns` runs: then it fails as abandoned.
   */
  claim(worker: string, leaseMs: number): ClaimedJob | null {
    const now = this.#clock.now();
    return this.#sql.transaction(() => {
      this.#sql.exec(
        "UPDATE jobs SET state = 'failed', error = ?, lease_until = NULL, claim = NULL, updated_at = ? " +
          "WHERE state = 'running' AND lease_until <= ? AND runs >= ?",
        `abandoned after ${this.#maxRuns} runs that did not finish`,
        now,
        now,
        this.#maxRuns,
      );
      const row = this.#sql.exec(
        "UPDATE jobs SET state = 'running', lease_until = ?, runs = runs + 1, " +
          "claim = ? || ':' || (runs + 1), updated_at = ? " +
          "WHERE id = (SELECT id FROM jobs WHERE state = 'queued' OR (state = 'running' AND lease_until <= ?) " +
          "ORDER BY created_at, id LIMIT 1) RETURNING id, kind, input, claim",
        now + leaseMs,
        worker,
        now,
        now,
      )[0];
      return row === undefined
        ? null
        : {
            id: asString(row.id),
            kind: asString(row.kind),
            input: parseJson(asString(row.input)),
            claim: asString(row.claim),
          };
    });
  }

  /** Whether `claim` still holds the job with a live lease. */
  holds(job: ClaimedJob): boolean {
    return (
      this.#sql.exec(
        "SELECT 1 AS held FROM jobs WHERE id = ? AND claim = ? AND state = 'running' AND lease_until > ?",
        job.id,
        job.claim,
        this.#clock.now(),
      ).length > 0
    );
  }

  /** Extends the lease while the claim holds the job; `false` when it lost it. */
  renew(job: ClaimedJob, leaseMs: number): boolean {
    const now = this.#clock.now();
    return (
      this.#sql.exec(
        "UPDATE jobs SET lease_until = ? WHERE id = ? AND claim = ? AND state = 'running' " +
          "AND lease_until > ? RETURNING id",
        now + leaseMs,
        job.id,
        job.claim,
        now,
      ).length > 0
    );
  }

  /** Records the outcome; `false` (nothing written) when the claim no longer holds the job. */
  finish(job: ClaimedJob, outcome: { output: string } | { error: string }): boolean {
    const succeeded = "output" in outcome;
    return (
      this.#sql.exec(
        "UPDATE jobs SET state = ?, output = ?, error = ?, lease_until = NULL, claim = NULL, updated_at = ? " +
          "WHERE id = ? AND claim = ? AND state = 'running' RETURNING id",
        succeeded ? "succeeded" : "failed",
        succeeded ? outcome.output : null,
        succeeded ? null : outcome.error,
        this.#clock.now(),
        job.id,
        job.claim,
      ).length > 0
    );
  }

  step(
    id: string,
    name: string,
  ): { done: boolean; output: string | null; attempts: number } | null {
    const row = this.#sql.exec(
      "SELECT done, output, attempts FROM job_steps WHERE job_id = ? AND name = ?",
      id,
      name,
    )[0];
    return row === undefined
      ? null
      : {
          done: row.done === 1,
          output: asOptionalString(row.output),
          attempts: asNumber(row.attempts),
        };
  }

  /** Counts a new attempt of a step and returns its number; throws {@link LostClaimError}. */
  beginAttempt(job: ClaimedJob, name: string): number {
    return this.#sql.transaction(() => {
      this.#assertHeld(job);
      const row = this.#sql.exec(
        "INSERT INTO job_steps (job_id, name, done, attempts) VALUES (?, ?, 0, 1) " +
          "ON CONFLICT (job_id, name) DO UPDATE SET attempts = attempts + 1 RETURNING attempts",
        job.id,
        name,
      )[0];
      return asNumber(row?.attempts);
    });
  }

  /** Records a step's output; throws {@link LostClaimError} without writing. */
  completeStep(job: ClaimedJob, name: string, output: string): void {
    this.#sql.transaction(() => {
      this.#assertHeld(job);
      this.#sql.exec(
        "UPDATE job_steps SET done = 1, output = ?, error = NULL WHERE job_id = ? AND name = ?",
        output,
        job.id,
        name,
      );
    });
  }

  failAttempt(job: ClaimedJob, name: string, error: string): void {
    this.#sql.transaction(() => {
      this.#assertHeld(job);
      this.#sql.exec(
        "UPDATE job_steps SET error = ? WHERE job_id = ? AND name = ?",
        error,
        job.id,
        name,
      );
    });
  }

  #assertHeld(job: ClaimedJob): void {
    if (!this.holds(job)) {
      throw new LostClaimError(`the run ${job.claim} no longer holds job ${job.id}`);
    }
  }
}

function jobStatus(row: SqlRow): JobStatus {
  const state = asString(row.state);
  return {
    id: asString(row.id),
    state: state === "queued" || state === "running" || state === "succeeded" ? state : "failed",
    output: asOptionalString(row.output),
    error: asOptionalString(row.error),
  };
}

export interface SqlJobRunnerOptions {
  /** This runner's name in claims; unique per worker loop. */
  readonly worker: string;
  /** How long a claim lasts without renewal; renewed every third of it. */
  readonly leaseMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * The job runner over the job table: platform-neutral, driven by its host's timer. `runOne`
 * claims and runs one job; `drain` runs until nothing is runnable. A run that fails to renew
 * its lease stops at its next step and records nothing more.
 */
export class SqlJobRunner implements JobRunner {
  readonly #store: JobStore;
  readonly #definitions: ReadonlyMap<string, JobDefinition>;
  readonly #worker: string;
  readonly #leaseMs: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(
    store: JobStore,
    definitions: readonly JobDefinition[],
    options: SqlJobRunnerOptions,
  ) {
    check(options.worker.length > 0 && !options.worker.includes(":"), "a worker name has no ':'");
    this.#store = store;
    this.#definitions = definitionsByKind(definitions);
    this.#worker = options.worker;
    this.#leaseMs = options.leaseMs ?? 60_000;
    this.#sleep = options.sleep ?? realSleep;
  }

  async start(kind: string, id: string, input: JsonValue): Promise<JobStatus> {
    if (!this.#definitions.has(kind)) {
      throw new PortError("invalid_argument", `no job kind ${kind}`);
    }
    return this.#store.create(kind, id, input);
  }

  async status(id: string): Promise<JobStatus | null> {
    return this.#store.get(id);
  }

  /** Claims and runs one job; `false` when none was runnable. */
  async runOne(): Promise<boolean> {
    const job = this.#store.claim(this.#worker, this.#leaseMs);
    if (job === null) {
      return false;
    }
    const definition = this.#definitions.get(job.kind);
    if (definition === undefined) {
      this.#store.finish(job, { error: `no job kind ${job.kind}` });
      return true;
    }
    let lost = false;
    const renewal = setInterval(
      () => {
        if (!lost && !this.#store.renew(job, this.#leaseMs)) {
          lost = true;
        }
      },
      Math.max(10, Math.floor(this.#leaseMs / 3)),
    );
    try {
      const output = await definition.run(
        job.input,
        this.#context(job, definition, () => lost),
      );
      assertStepOutput(output);
      this.#store.finish(job, { output });
    } catch (error) {
      if (!(error instanceof LostClaimError)) {
        this.#store.finish(job, { error: errorMessage(error) });
      }
    } finally {
      clearInterval(renewal);
    }
    return true;
  }

  async drain(): Promise<number> {
    let ran = 0;
    while (await this.runOne()) {
      ran += 1;
    }
    return ran;
  }

  #context(job: ClaimedJob, definition: JobDefinition, lost: () => boolean): JobContext {
    const used = new Set<string>();
    const ensureHeld = (): void => {
      if (lost() || !this.#store.holds(job)) {
        throw new LostClaimError(`the run ${job.claim} lost job ${job.id}`);
      }
    };
    return {
      id: job.id,
      step: async (name, fn, options) => {
        assertStepName(name);
        ensureHeld();
        if (used.has(name)) {
          throw new NonRetryableError(`step ${name} ran twice in one run`);
        }
        used.add(name);
        const recorded = this.#store.step(job.id, name);
        if (recorded?.done === true && recorded.output !== null) {
          return recorded.output;
        }
        const policy = options?.retries ?? definition.retries ?? DEFAULT_RETRIES;
        assertRetryPolicy(policy);
        for (;;) {
          ensureHeld();
          const attempt = this.#store.beginAttempt(job, name);
          try {
            const output = await fn({ attempt });
            assertStepOutput(output);
            ensureHeld();
            this.#store.completeStep(job, name, output);
            return output;
          } catch (error) {
            if (error instanceof LostClaimError) {
              throw error;
            }
            this.#store.failAttempt(job, name, errorMessage(error));
            if (error instanceof NonRetryableError || attempt > policy.limit) {
              throw error;
            }
            await this.#sleep(retryDelay(policy, attempt));
          }
        }
      },
    };
  }
}
