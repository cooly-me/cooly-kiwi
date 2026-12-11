import type { ForgeCredentials } from "@kiwi/connect-client";
import { UnboundShardEngines, WasmEngine, type QuerySide } from "@kiwi/engine-wasm";
import {
  CryptoRandom,
  SystemClock,
  deadLettersToBlobStore,
  type Embedder,
  type ShardEngineFactory,
} from "@kiwi/ports";
import {
  BuildOrchestration,
  CoordinatorReplayGuard,
  LateJobRunner,
  UnservedQueries,
  forgeCredentials,
  readConfig,
  type BuildDeps,
  type QueryOrchestrator,
} from "@kiwi/server";
import { workersAiEmbedder } from "./ai.js";
import { DurableLaneGate } from "./ai-gate.js";
import { R2BlobStore } from "./blob-r2.js";
import { DurableCorpusCoordinator, DurableShardHost } from "./durable.js";
import type { KiwiEnv } from "./env.js";
import { QueueEventBus } from "./events.js";
import { JobIndex } from "./job-index.js";
import { residentEnv } from "./jurisdiction.js";
import { WorkflowJobRunner } from "./jobs.js";
import { WorkerSecrets } from "./secrets.js";
import { WorkersTelemetry } from "./telemetry.js";
import type { WorkerComponents } from "./worker.js";

/**
 * A deployment's components on Workers over the engine's wasm build module: the build
 * orchestration (builds, merges, backfills, PR checks, record flushes, GC, the reconcile
 * tick), proposals and record ingest, all made from the bindings of one invocation.
 *
 * The query side (the shard engine over the query module, and the server's query
 * orchestration) is given by `query`; without it, read tools are refused as unavailable.
 */

/** The plugin name the policy governs the embedder by: `plugin:embedder`. */
export const EMBEDDER_NAME = "embedder";

export interface WorkerComposition {
  /** The precompiled build module (`import module from "@kiwi/engine-wasm/kiwi_build.wasm"`). */
  readonly module: WebAssembly.Module;
  /** The query side, when the deployment serves queries. */
  readonly query?: {
    readonly engine: QuerySide;
    readonly orchestrator: QueryOrchestrator;
    readonly shardEngines: ShardEngineFactory;
  };
  /** Replacements for tests: the forge, outbound HTTP to GitHub, the embedder. */
  readonly forge?: () => Promise<ForgeCredentials | null>;
  readonly fetch?: typeof globalThis.fetch;
  readonly githubApi?: string;
  readonly embedder?: Embedder | null;
  /** Documents a build compiles before it reads the commit's archive (tests make it small). */
  readonly archiveThreshold?: number;
  /** Variables beside the bindings (tests name another corpus or repository). */
  readonly vars?: Readonly<Record<string, string>>;
}

/**
 * The components of one invocation, with the job runner bound to the Workflow, over the
 * bindings with the deployment's jurisdiction applied (`residentEnv`).
 */
export function wasmWorkerComponents(
  bindings: KiwiEnv,
  composition: WorkerComposition,
): WorkerComponents & { readonly orchestration: BuildOrchestration } {
  const env = residentEnv(bindings);
  const engine = new WasmEngine(
    composition.module,
    composition.query === undefined ? {} : { query: composition.query.engine },
  );
  const runner = new LateJobRunner();
  const orchestration = new BuildOrchestration((): BuildDeps => {
    const variables = {
      ...(env as unknown as Record<string, unknown>),
      ...composition.vars,
    };
    const config = readConfig(variables);
    const clock = new SystemClock();
    const blobs = new R2BlobStore(env.KIWI_BLOBS);
    const coordinator = new DurableCorpusCoordinator(env.KIWI_CORPUS);
    const secrets = new WorkerSecrets(variables);
    const fetch = composition.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const port =
      composition.embedder !== undefined
        ? composition.embedder
        : env.KIWI_AI === undefined
          ? null
          : workersAiEmbedder(
              env.KIWI_AI as unknown as Parameters<typeof workersAiEmbedder>[0],
              new DurableLaneGate(env.KIWI_AI_GATE, clock),
            );
    return {
      config,
      engine,
      clock,
      random: new CryptoRandom(),
      blobs,
      coordinator,
      shards: new DurableShardHost(env.KIWI_SHARD),
      jobs: runner,
      events: new QueueEventBus(env.KIWI_EVENTS, [], deadLettersToBlobStore(blobs, clock), clock),
      telemetry: new WorkersTelemetry({ serviceName: "kiwi", clock, random: new CryptoRandom() }),
      forge:
        composition.forge ??
        (() =>
          forgeCredentials(
            config,
            secrets,
            new CoordinatorReplayGuard(coordinator.corpus(config.corpus)),
            fetch,
            clock,
          )),
      fetch,
      embedder: port === null ? null : { port, name: EMBEDDER_NAME, network: true },
      ...(composition.githubApi === undefined ? {} : { githubApi: composition.githubApi }),
      ...(composition.archiveThreshold === undefined
        ? {}
        : { archiveThreshold: composition.archiveThreshold }),
    };
  });
  runner.bind(
    new WorkflowJobRunner(
      env.KIWI_JOBS,
      new JobIndex(env.KIWI_JOB_INDEX),
      orchestration.jobs.definitions,
    ),
  );
  return {
    engine,
    query: composition.query?.orchestrator ?? new UnservedQueries(),
    proposals: orchestration.proposals,
    ingest: orchestration.ingest,
    signals: orchestration.signals,
    jobs: orchestration.jobs,
    shardEngines: composition.query?.shardEngines ?? new UnboundShardEngines(),
    orchestration,
  };
}
