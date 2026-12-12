import type { ForgeSignal } from "@kiwi/connect-client";
import {
  PortError,
  type JobRunner,
  type JobStatus,
  type JsonValue,
  type ScheduledTask,
} from "@kiwi/ports";
import type { JobCatalog, JobStart, SignalRouter } from "../orchestration.js";
import { buildJob } from "./build-job.js";
import { checkJob } from "./check-job.js";
import { BuildContext, JOB_KINDS, type BuildDeps } from "./deps.js";
import { gcJob } from "./gc.js";
import { MEMTABLE_SHARD, RecordIngest, flushJob, startFlush } from "./ingest.js";
import { rewriteJob, scheduleRewrites } from "./rewrite.js";
import { backfillJob, mergeJob } from "./maintenance-jobs.js";
import { manifestBytes, repairActivation } from "./publish.js";
import { ForgeProposals } from "./proposals.js";
import { servedGovernance } from "./records.js";

export * from "./archive.js";
export * from "./blocks.js";
export * from "./build-job.js";
export * from "./check-job.js";
export * from "./deps.js";
export * from "./forge.js";
export * from "./gc.js";
export * from "./ingest.js";
export * from "./maintenance-jobs.js";
export * from "./proposals.js";
export * from "./publish.js";
export * from "./records.js";
export * from "./source.js";

const COMMIT = /^[0-9a-f]{40}$/;
const NO_COMMIT = /^0{40}$/;

/**
 * Which jobs a verified forge signal starts: a push to the served branch of the knowledge
 * repository builds `<corpus>/<commit>`; a pull request into it is checked (and its open
 * record dropped once it closes). Signals of other repositories and branches start nothing.
 */
export class BuildSignalRouter implements SignalRouter {
  readonly #context: BuildContext;

  constructor(context: BuildContext) {
    this.#context = context;
  }

  route(signal: ForgeSignal): readonly JobStart[] {
    const { config } = this.#context.deps;
    const repository = signal.repository?.name.toLowerCase();
    if (config.repository === null || repository !== config.repository.toLowerCase()) {
      return [];
    }
    const corpus = this.#context.corpus;
    if (signal.kind === "push") {
      const sha = signal.sha ?? "";
      if (
        signal.ref !== `refs/heads/${config.branch}` ||
        !COMMIT.test(sha) ||
        NO_COMMIT.test(sha)
      ) {
        return [];
      }
      return [{ kind: JOB_KINDS.build, id: `${corpus}/${sha}`, input: { commit: sha } }];
    }
    if (signal.kind === "pull_request" && signal.pullRequest !== null) {
      if (signal.baseRef !== config.branch) {
        return [];
      }
      const pull = signal.pullRequest;
      if (signal.action === "closed") {
        return [
          {
            kind: JOB_KINDS.check,
            id: `check/${corpus}/${pull}/closed/${signal.delivery}`,
            input: { pull, closed: true },
          },
        ];
      }
      if (
        ["opened", "synchronize", "reopened", "edited", "ready_for_review"].includes(
          signal.action ?? "",
        )
      ) {
        const sha = signal.sha ?? signal.delivery;
        return [{ kind: JOB_KINDS.check, id: `check/${corpus}/${pull}/${sha}`, input: { pull } }];
      }
    }
    return [];
  }
}

/** A job runner bound after the job definitions exist (they start jobs themselves). */
export class LateJobRunner implements JobRunner {
  #runner: JobRunner | null = null;

  bind(runner: JobRunner): void {
    this.#runner = runner;
  }

  #bound(): JobRunner {
    if (this.#runner === null) {
      throw new PortError("not_found", "the job runner is not bound yet");
    }
    return this.#runner;
  }

  start(kind: string, id: string, input: JsonValue): Promise<JobStatus> {
    return this.#bound().start(kind, id, input);
  }

  status(id: string): Promise<JobStatus | null> {
    return this.#bound().status(id);
  }
}

/**
 * The scheduled task that builds a repository head not yet served, among the others; a
 * deployment serving a local repository also runs it when that repository's head moves.
 */
export const RECONCILE_TASK = "kiwi.builds.reconcile";

/** Something a deployment reconciles on every tick beside the forge (a record source). */
export type ReconcileHook = (context: BuildContext) => Promise<void>;

/**
 * The build orchestration of a deployment: the jobs (build, merge, backfill, PR check,
 * record flush, GC), the signal router, the reconcile tick, proposals and record ingest.
 */
export class BuildOrchestration {
  readonly context: BuildContext;
  readonly signals: BuildSignalRouter;
  readonly proposals: ForgeProposals;
  readonly ingest: RecordIngest;
  readonly jobs: JobCatalog;
  readonly #hooks: readonly ReconcileHook[];

  constructor(
    deps: BuildDeps | (() => BuildDeps),
    options: { readonly hooks?: readonly ReconcileHook[] } = {},
  ) {
    this.context = new BuildContext(deps);
    this.signals = new BuildSignalRouter(this.context);
    this.proposals = new ForgeProposals(this.context);
    this.ingest = new RecordIngest(this.context);
    this.#hooks = options.hooks ?? [];
    const tasks: ScheduledTask[] = [
      {
        name: RECONCILE_TASK,
        periodMinutes: 5,
        run: async () => {
          await this.reconcile();
        },
      },
      { name: "kiwi.builds.gc", periodMinutes: 1440, run: () => this.collect() },
    ];
    this.jobs = {
      definitions: [
        buildJob(this.context),
        mergeJob(this.context),
        backfillJob(this.context),
        checkJob(this.context),
        flushJob(this.context),
        gcJob(this.context),
        rewriteJob(this.context),
      ],
      tasks,
    };
  }

  /**
   * Starts `id`, or `retry` when `id` already ran without its outcome being served; answers
   * the job started, if any.
   */
  async #startOrRetry(
    kind: string,
    id: string,
    retry: string,
    input: JsonValue,
  ): Promise<string | null> {
    const jobs = this.context.deps.jobs;
    const status = await jobs.status(id);
    if (status === null) {
      await jobs.start(kind, id, input);
      return id;
    }
    if (status.state === "failed" || status.state === "succeeded") {
      await jobs.start(kind, retry, input);
      return retry;
    }
    return null;
  }

  /**
   * The reconcile tick: a branch head that is not served is built (a lost signal, a failed
   * build retried hourly), a served snapshot missing vectors (once the AI gate lets backfills
   * through) or built under another embedder than the deployment's is backfilled to the
   * deployment's embedder, record memtables are flushed, shards behind their pointer are
   * activated, and the deployment's hooks run.
   * Answers the jobs it started.
   */
  async reconcile(): Promise<readonly string[]> {
    const started: string[] = [];
    const context = this.context;
    const { config, engine } = context.deps;
    const hour = context.hour();
    if (context.buildable) {
      const source = await context.source();
      const head = await source.branch(config.branch);
      const served = await context.coordinatorOf(context.corpus).head();
      if (head !== null && served?.commit !== head) {
        const id = `${context.corpus}/${head}`;
        const job = await this.#startOrRetry(JOB_KINDS.build, id, `${id}/${hour}`, {
          commit: head,
        });
        if (job !== null) {
          started.push(job);
        }
      }
    }
    // A record corpus not built under the served governance is rewritten.
    started.push(...(await scheduleRewrites(context)));
    const corpora = [context.corpus];
    const governance = await servedGovernance(context);
    const published: string[] = [];
    for (const name of governance?.records.keys() ?? []) {
      corpora.push(name);
      if ((await context.coordinatorOf(name).head()) !== null) {
        published.push(name);
      }
      const status = await context.deps.shards
        .shard({ corpus: name, shard: MEMTABLE_SHARD })
        .status();
      if (status.memtableRows > 0) {
        started.push(await startFlush(context, name));
      }
    }
    // Calls read only the record corpora that have published (Session.published); a flush
    // records its own, and this records every one, once and again each tick.
    if (governance !== null) {
      await context.coordinatorOf(context.corpus).notePublished(published, true);
    }
    // A served snapshot built under another embedder than the deployment's now (one turned
    // on, off or to another model) is backfilled to it, keyed by that embedder; one under
    // the same embedder, only when it misses vectors.
    for (const corpus of corpora) {
      const served = await context.coordinatorOf(corpus).head();
      if (served === null) {
        continue;
      }
      const info = engine.build.manifestInfo(await manifestBytes(context, served.manifest));
      const matches = context.embedderMatches(info.embedder);
      if (matches && info.vectorsMissing === 0) {
        continue;
      }
      const id = matches
        ? `backfill/${corpus}/${served.manifest}`
        : `backfill/${corpus}/${served.manifest}/${context.embedderKey()}`;
      const job = await this.#startOrRetry(JOB_KINDS.backfill, id, `${id}/${hour}`, { corpus });
      if (job !== null) {
        started.push(job);
      }
    }
    // A shard serving an older generation than its pointer (an activation that never ran)
    // is brought to the served manifest.
    for (const corpus of corpora) {
      await repairActivation(context, corpus);
    }
    for (const hook of this.#hooks) {
      await hook(context);
    }
    return started;
  }

  /** Starts the day's garbage collection. */
  async collect(): Promise<void> {
    const day = new Date(this.context.deps.clock.now())
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, "");
    await this.context.deps.jobs.start(JOB_KINDS.gc, `gc/${this.context.corpus}/${day}`, {});
  }
}
