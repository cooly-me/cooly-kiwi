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
 * Builds the Workflow class that runs Kiwi jobs: one class for every kind, dispatching on
 * the instance's `kind`. Each job step is a Workflow step, so Workflows records its output
 * and replays it after a restart, and retries it by the step's policy.
 */
export function createJobWorkflow(
  definitions: readonly JobDefinition[],
): typeof WorkflowEntrypoint<KiwiEnv, JobParams> {
  const byKind = definitionsByKind(definitions);
  return class KiwiJobs extends WorkflowEntrypoint<KiwiEnv, JobParams> {
    override async run(
      event: Readonly<WorkflowEvent<JobParams>>,
      step: WorkflowStep,
    ): Promise<string> {
      const { id, kind, input } = event.payload;
      const definition = byKind.get(kind);
      if (definition === undefined) {
        throw new Error(`no job kind ${kind}`);
      }
      const used = new Set<string>();
      const context: JobContext = {
        id,
        step: async (name, fn, options) => {
          assertStepName(name);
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
      try {
        const output = await definition.run(input, context);
        assertStepOutput(output);
        return output;
      } catch (error) {
        // Steps have already retried; the job fails with the step's own message. Workflows
        // reports an error named or worded as a NonRetryableError without its message.
        throw new Error(
          (error instanceof Error ? error.message : errorMessage(error)).replace(
            /^(?:(?:NonRetryable)?Error: )+/,
            "",
          ),
        );
      }
    }
  };
}

/** The job runner over a Workflow binding. */
export class WorkflowJobRunner implements JobRunner {
  readonly #workflow: Workflow;
  readonly #kinds: ReadonlySet<string>;

  constructor(workflow: Workflow, definitions: readonly JobDefinition[]) {
    this.#workflow = workflow;
    this.#kinds = new Set(definitionsByKind(definitions).keys());
  }

  async start(kind: string, id: string, input: JsonValue): Promise<JobStatus> {
    assertJobKind(kind);
    assertJobId(id);
    if (!this.#kinds.has(kind)) {
      throw new PortError("invalid_argument", `no job kind ${kind}`);
    }
    const existing = await this.status(id);
    if (existing !== null) {
      return existing;
    }
    const params: JobParams = { id, kind, input };
    try {
      await this.#workflow.create({ id: instanceIdOf(id), params });
    } catch (error) {
      // Another caller created it first (create refuses a used id); answer that instance.
      const raced = await this.status(id);
      if (raced !== null) {
        return raced;
      }
      throw error;
    }
    return (await this.status(id)) ?? { id, state: "queued", output: null, error: null };
  }

  async status(id: string): Promise<JobStatus | null> {
    assertJobId(id);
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
