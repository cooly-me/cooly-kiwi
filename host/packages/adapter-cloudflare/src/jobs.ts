import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  DEFAULT_RETRIES,
  NonRetryableError,
  PortError,
  assertJobId,
  assertJobKind,
  assertRetryPolicy,
  assertStepName,
  assertStepOutput,
  definitionsByKind,
  errorMessage,
  sha256Hex,
  type JobContext,
  type JobDefinition,
  type JobRunner,
  type JobStatus,
  type JsonValue,
} from "@kiwi/ports";
import type { KiwiEnv } from "./env.js";
import { JobIndex, statusOf } from "./job-index.js";
import { residentEnv } from "./jurisdiction.js";

/** Marks a step outcome that fails the job without retries. */
const FATAL = "\u0000kiwi:fatal:";

/** What a Kiwi job instance carries as its Workflow parameters. */
export interface JobParams {
  readonly id: string;
  readonly kind: string;
  readonly input: JsonValue;
}

/**
 * A Workflow instance id for a job id. Instance ids are 1 to 100 characters of letters,
 * digits, `_` and `-`; job ids (`<corpus>/<commit>`) are not, so the instance is named by
 * the SHA-256 of the job id.
 */
export function instanceIdOf(jobId: string): string {
  return `job-${sha256Hex(jobId)}`;
}

/**
 * The Workflow class that runs Kiwi jobs: one class for every kind, dispatching on the
 * instance's `kind`. Each job step is a Workflow step, so Workflows records its output and
 * replays it after a restart, and retries it by the step's policy. The Worker entry
 * subclasses it with a two-argument constructor that names the job definitions.
 */
export class KiwiJobsWorkflow extends WorkflowEntrypoint<KiwiEnv, JobParams> {
  readonly #byKind: ReadonlyMap<string, JobDefinition>;

  constructor(ctx: ExecutionContext, env: KiwiEnv, definitions: readonly JobDefinition[]) {
    super(ctx, residentEnv(env));
    this.#byKind = definitionsByKind(definitions);
  }

  override async run(
    event: Readonly<WorkflowEvent<JobParams>>,
    step: WorkflowStep,
  ): Promise<string> {
    const { id, kind, input } = event.payload;
    const definition = this.#byKind.get(kind);
    if (definition === undefined) {
      throw new Error(`no job kind ${kind}`);
    }
    const used = new Set<string>();
    const context: JobContext = {
      id,
      step: async (name, fn, options) => {
        assertStepName(name);
        if (name.startsWith("kiwi:")) {
          throw new NonRetryableError(`step names starting with "kiwi:" are reserved`);
        }
        if (used.has(name)) {
          throw new NonRetryableError(`step ${name} ran twice in one run`);
        }
        used.add(name);
        const policy = options?.retries ?? definition.retries ?? DEFAULT_RETRIES;
        assertRetryPolicy(policy);
        const recorded = await step.do(
          name,
          { retries: { limit: policy.limit, delay: policy.delayMs, backoff: policy.backoff } },
          async (stepContext) => {
            try {
              const output = await fn({ attempt: stepContext.attempt });
              assertStepOutput(output);
              return output;
            } catch (error) {
              if (error instanceof NonRetryableError) {
                // Recorded as the step's outcome, so a replay fails the same way; the
                // job then fails outside any step, where nothing retries it.
                return `${FATAL}${error.message}`;
              }
              throw error;
            }
          },
        );
        if (recorded.startsWith(FATAL)) {
          throw new NonRetryableError(recorded.slice(FATAL.length));
        }
        return recorded;
      },
    };
    const index = new JobIndex(this.env.KIWI_JOB_INDEX);
    const record = (outcome: { output: string } | { error: string }): Promise<string> =>
      step.do(RECORD_STEP, async () => {
        await index.finish(id, outcome);
        return "recorded";
      });
    let output: string;
    try {
      output = await definition.run(input, context);
      assertStepOutput(output);
    } catch (error) {
      const message = (error instanceof Error ? error.message : errorMessage(error)).replace(
        /^(?:(?:NonRetryable)?Error: )+/,
        "",
      );
      await record({ error: message });
      throw new Error(message);
    }
    await record({ output });
    return output;
  }
}

/** The Workflow class for job definitions (tests and compositions that hold them). */
export function createJobWorkflow(
  definitions: readonly JobDefinition[],
): typeof WorkflowEntrypoint<KiwiEnv, JobParams> {
  return class KiwiJobs extends KiwiJobsWorkflow {
    constructor(ctx: ExecutionContext, env: KiwiEnv) {
      super(ctx, env, definitions);
    }
  };
}

/** The step that writes a job's outcome to its durable record. */
const RECORD_STEP = "kiwi:record";

/**
 * The job runner over a Workflow binding and the durable job records. A job id is registered
 * in its record before its instance is created, so a second start with the same id (at any
 * time, also after Workflows dropped the instance) answers the first job.
 */
export class WorkflowJobRunner implements JobRunner {
  readonly #workflow: Workflow;
  readonly #index: JobIndex;
  readonly #kinds: ReadonlySet<string>;

  constructor(workflow: Workflow, index: JobIndex, definitions: readonly JobDefinition[]) {
    this.#workflow = workflow;
    this.#index = index;
    this.#kinds = new Set(definitionsByKind(definitions).keys());
  }

  async start(kind: string, id: string, input: JsonValue): Promise<JobStatus> {
    assertJobKind(kind);
    assertJobId(id);
    if (!this.#kinds.has(kind)) {
      throw new PortError("invalid_argument", `no job kind ${kind}`);
    }
    const { record } = await this.#index.register(id, kind, input);
    if (record.state === "succeeded" || record.state === "failed") {
      return statusOf(record);
    }
    const instance = await this.#instanceStatus(id);
    if (instance !== null) {
      return instance;
    }
    // Registered but no instance yet (this call, or an earlier one that stopped before
    // creating it): create it from the record, so the first input wins.
    const params: JobParams = { id, kind: record.kind, input: record.input };
    try {
      await this.#workflow.create({ id: instanceIdOf(id), params });
    } catch (error) {
      const raced = await this.#instanceStatus(id);
      if (raced !== null) {
        return raced;
      }
      throw error;
    }
    return (await this.#instanceStatus(id)) ?? statusOf(record);
  }

  async status(id: string): Promise<JobStatus | null> {
    assertJobId(id);
    const record = await this.#index.get(id);
    if (record === null) {
      return null;
    }
    if (record.state === "succeeded" || record.state === "failed") {
      return statusOf(record);
    }
    return (await this.#instanceStatus(id)) ?? statusOf(record);
  }

  async #instanceStatus(id: string): Promise<JobStatus | null> {
    let instance: WorkflowInstance;
    try {
      instance = await this.#workflow.get(instanceIdOf(id));
    } catch {
      return null;
    }
    const status = await instance.status();
    switch (status.status) {
      case "complete":
        return {
          id,
          state: "succeeded",
          output: typeof status.output === "string" ? status.output : null,
          error: null,
        };
      case "errored":
      case "terminated":
        return { id, state: "failed", output: null, error: describeError(status.error) };
      case "queued":
        return { id, state: "queued", output: null, error: null };
      default:
        return { id, state: "running", output: null, error: null };
    }
  }
}

function describeError(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "object" && error !== null) {
    const { name, message } = error as { name?: unknown; message?: unknown };
    return `${typeof name === "string" ? name : "Error"}: ${typeof message === "string" ? message : ""}`;
  }
  return "the job failed";
}
