import type { ForgeCredentials } from "@kiwi/connect-client";
import { WasmEngine, WasmShardEngines } from "@kiwi/engine-wasm";
import {
  CryptoRandom,
  SystemClock,
  deadLettersToBlobStore,
  type Embedder,
  type ImmutableCache,
  type Reranker,
} from "@kiwi/ports";
import {
  BuildOrchestration,
  CoordinatorReplayGuard,
  LateJobRunner,
  ShardQueries,
  forgeCredentials,
  type BuildDeps,
} from "@kiwi/server";
import { workersAiEmbedder, workersAiFor, workersAiReranker } from "./ai.js";
import { DurableLaneGate } from "./ai-gate.js";
import { R2BlobStore } from "./blob-r2.js";
import { DurableCorpusCoordinator, DurableShardHost } from "./durable.js";
import { workerConfig } from "./config.js";
import type { KiwiEnv } from "./env.js";
import { QueueEventBus } from "./events.js";
import { JobIndex } from "./job-index.js";
import { residentEnv } from "./jurisdiction.js";
import { WorkflowJobRunner } from "./jobs.js";
import { WorkerSecrets } from "./secrets.js";
import { WorkersTelemetry } from "./telemetry.js";
import type { WorkerComponents } from "./worker.js";

/**
 * A deployment's components on Workers over the engine's wasm modules: the build
 * orchestration (builds, merges, backfills, PR checks, record flushes, GC, the reconcile
 * tick), proposals and record ingest over the build module; the read tools over the query
 * module, through the shards (one instance of the query module per shard), with Workers AI
 * as the query embedder and reranker. All made from the bindings of one invocation.
 */

/** The plugin name the policy governs the embedder by: `plugin:embedder`. */
export const EMBEDDER_NAME = "embedder";
/** The plugin name the policy governs the reranker by: `plugin:reranker`. */
export const RERANKER_NAME = "reranker";

export interface WorkerComposition {
  /** The precompiled build module (`import module from "@kiwi/engine-wasm/kiwi_build.wasm"`). */
  readonly module: WebAssembly.Module;
  /** The precompiled query module (`@kiwi/engine-wasm/kiwi_query.wasm`): shards and queries. */
  readonly queryModule: WebAssembly.Module;
  /**
   * The isolate's cache of content-addressed values (`main.ts` makes it at module scope,
   * the one module-scope value the deployment keeps): parsed governance, manifests, views.
   * Without it each invocation keeps its own.
   */
  readonly cache?: ImmutableCache;
  /**
   * Whether a call that reads one shard runs on its `ShardDO` in one round trip (default);
   * off, every call runs round by round from the Worker (tests compare the two).
   */
  readonly onShard?: boolean;
  /** The most live vectors one exact dense scan of a shard reads (the engine's default if unset). */
  readonly denseCap?: number;
  /** Replacements for tests: the forge, outbound HTTP to GitHub, the embedder, the reranker. */
  readonly forge?: () => Promise<ForgeCredentials | null>;
  readonly fetch?: typeof globalThis.fetch;
  readonly githubApi?: string;
  readonly embedder?: Embedder | null;
  readonly reranker?: Reranker | null;
  /** Documents a build compiles before it reads the commit's archive (tests make it small). */
  readonly archiveThreshold?: number;
  /** Records one step of a record corpus's rewrite compiles (tests make it small). */
  readonly rewriteBatch?: number;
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
  const engine = new WasmEngine(composition.module, { query: composition.queryModule });
  const runner = new LateJobRunner();
  const orchestration = new BuildOrchestration((): BuildDeps => {
    const variables = {
      ...(env as unknown as Record<string, unknown>),
      ...composition.vars,
    };
    const config = workerConfig(variables);
    const clock = new SystemClock();
    const blobs = new R2BlobStore(env.KIWI_BLOBS);
    const coordinator = new DurableCorpusCoordinator(env.KIWI_CORPUS);
    const secrets = new WorkerSecrets(variables);
    const fetch = composition.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const ai = workersAiFor(env, "KIWI_EMBEDDER");
    const port =
      composition.embedder !== undefined
        ? composition.embedder
        : ai === null
          ? null
          : workersAiEmbedder(ai, new DurableLaneGate(env.KIWI_AI_GATE, clock));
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
      ...(composition.rewriteBatch === undefined ? {} : { rewriteBatch: composition.rewriteBatch }),
    };
  });
  runner.bind(
    new WorkflowJobRunner(
      env.KIWI_JOBS,
      new JobIndex(env.KIWI_JOB_INDEX),
      orchestration.jobs.definitions,
    ),
  );
  const query = new ShardQueries({
    engine,
    ...(composition.cache === undefined ? {} : { cache: composition.cache }),
    ...(composition.onShard === undefined ? {} : { onShard: composition.onShard }),
    plugins: () => {
      const ai = workersAiFor(env, "KIWI_RERANKER");
      const reranker =
        composition.reranker !== undefined
          ? composition.reranker
          : ai === null
            ? null
            : workersAiReranker(ai, new DurableLaneGate(env.KIWI_AI_GATE, new SystemClock()));
      return {
        embedder: orchestration.context.deps.embedder,
        reranker: reranker === null ? null : { port: reranker, name: RERANKER_NAME, network: true },
      };
    },
  });
  return {
    engine,
    query,
    proposals: orchestration.proposals,
    ingest: orchestration.ingest,
    signals: orchestration.signals,
    jobs: orchestration.jobs,
    ...(composition.cache === undefined ? {} : { cache: composition.cache }),
    shardPlugins: query.shardPlugins,
    shardEngines: new WasmShardEngines(
      composition.queryModule,
      composition.denseCap === undefined ? {} : { denseCap: composition.denseCap },
    ),
    orchestration,
  };
}
