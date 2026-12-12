/**
 * The test Worker: the adapter's classes and the Worker entry over test components, in the
 * shape of the deployment's module (`src/main.ts`): the fake engine's server components for
 * the server suite, and the components over the real wasm modules against a fake GitHub for
 * the build and query suites, with the conformance jobs and probe shards the port suites
 * use. Each shard opens the engine its manifest is for.
 */
import buildModule from "@kiwi/engine-wasm/kiwi_build.wasm";
import queryModule from "@kiwi/engine-wasm/kiwi_query.wasm";
import { FakeShardEngineFactory, decodeFakeManifest } from "@kiwi/engine/testing";
import { WasmShardEngines } from "@kiwi/engine-wasm";
import type {
  Embedder,
  ShardEngine,
  ShardEngineContext,
  ShardEngineFactory,
  ShardPlugins,
} from "@kiwi/ports";
import { conformanceJobs } from "@kiwi/ports/conformance";
import { ProbeEngineFactory } from "@kiwi/ports/testing";
import {
  FAKE_GITHUB_API,
  FakeEmbedder,
  FakeGitHub,
  FakeReranker,
  fakeComponents,
} from "@kiwi/server/testing";
import {
  AiGateDO,
  CorpusDO,
  JobIndexDO,
  KiwiIngestEntrypoint,
  KiwiJobsWorkflow,
  KiwiShardDO,
  handleFetch,
  handleQueue,
  handleScheduled,
  wasmWorkerComponents,
  type KiwiEnv,
  type KiwiQueueMessage,
  type WorkerComponents,
} from "../src/index.js";

export { AiGateDO, CorpusDO, JobIndexDO };

/**
 * What the build suite's current test builds: its corpus, GitHub and embedder. Workflows run
 * in this isolate, so the jobs they run see what the test set.
 */
export const buildState = {
  corpus: "default",
  github: new FakeGitHub(),
  /** `null`: the deployment has no embedder. */
  embedder: new FakeEmbedder() as FakeEmbedder | null,
  reranker: new FakeReranker(),
  /** Whether a read on one shard runs on its ShardDO (the default) or round by round. */
  onShard: true,
};

/**
 * The embedder of the current test. A component made while it had one and used after it
 * has none (a Durable Object made before) answers as an embedder that is down.
 */
const embedder: Embedder = {
  get model() {
    return buildState.embedder?.model ?? "";
  },
  get dimensions() {
    return buildState.embedder?.dimensions ?? 0;
  },
  embed: async (texts, options) =>
    buildState.embedder === null
      ? { status: "degraded", reason: "unavailable", retryAfterMs: null }
      : buildState.embedder.embed(texts, options),
};

/** The components over the wasm modules, against the fake GitHub. */
export const buildComponents = (env: KiwiEnv) =>
  wasmWorkerComponents(env, {
    module: buildModule,
    queryModule,
    forge: async () => buildState.github.credentials(),
    fetch: (input, init) => buildState.github.fetch(input, init),
    githubApi: FAKE_GITHUB_API,
    archiveThreshold: 3,
    rewriteBatch: 1,
    onShard: buildState.onShard,
    embedder: buildState.embedder === null ? null : embedder,
    reranker: {
      get model() {
        return buildState.reranker.model;
      },
      rerank: (query: string, documents: readonly string[]) =>
        buildState.reranker.rerank(query, documents),
    },
    vars: {
      KIWI_CORPUS_NAME: buildState.corpus,
      KIWI_FORGE: "github-app",
      KIWI_GITHUB_APP_ID: "1",
      KIWI_GITHUB_CLIENT_ID: "client",
      KIWI_INSTALLATION_ID: "42",
      KIWI_REPOSITORY: buildState.github.repository,
      KIWI_CURSOR_SECRET: "a-test-secret-for-sealing-cursors-only",
    },
  });

/**
 * The shards of every suite: a manifest the blob store does not hold is a port suite's probe;
 * a fake engine's manifest is the server suite's; any other is the real engine's.
 */
class TestShardEngines implements ShardEngineFactory {
  readonly #probe = new ProbeEngineFactory();
  readonly #fake = new FakeShardEngineFactory();
  readonly #wasm = new WasmShardEngines(queryModule);

  async open(context: ShardEngineContext): Promise<ShardEngine> {
    let manifest: Uint8Array;
    try {
      manifest = await context.loadManifest();
    } catch {
      return this.#probe.open(context);
    }
    try {
      decodeFakeManifest(manifest);
      return this.#fake.open(context);
    } catch {
      return this.#wasm.open(context);
    }
  }
}

/** The fake server components, the build jobs and tasks, the conformance jobs, probe shards. */
export const components = (env: KiwiEnv): WorkerComponents => {
  const fake = fakeComponents(
    String((env as unknown as Record<string, unknown>).KIWI_CORPUS_NAME ?? "default"),
  );
  const builds = buildComponents(env);
  return {
    ...fake,
    shardEngines: new TestShardEngines(),
    jobs: {
      definitions: [...builds.jobs.definitions, ...conformanceJobs()],
      tasks: builds.jobs.tasks ?? [],
    },
  };
};

/**
 * The plugins of the deployment the current test runs: made again once its embedder changed,
 * as a deploy with another embedder starts every Durable Object again.
 */
function currentPlugins(env: KiwiEnv): ShardPlugins {
  let made: { readonly embedder: FakeEmbedder | null; readonly plugins: ShardPlugins } | null =
    null;
  return {
    begin(prefetch) {
      if (made === null || made.embedder !== buildState.embedder) {
        const plugins = buildComponents(env).shardPlugins;
        if (plugins === undefined) {
          throw new Error("the build components have no shard plugins");
        }
        made = { embedder: buildState.embedder, plugins };
      }
      return made.plugins.begin(prefetch);
    },
  };
}

export class ShardDO extends KiwiShardDO {
  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    // A read on one shard runs here, with the build components' embedder and reranker.
    super(ctx, env, components(env).shardEngines, currentPlugins(env));
  }
}

export class KiwiJobs extends KiwiJobsWorkflow {
  constructor(ctx: ExecutionContext, env: KiwiEnv) {
    super(ctx, env, components(env).jobs.definitions);
  }
}

export class KiwiIngest extends KiwiIngestEntrypoint {
  constructor(ctx: ExecutionContext, env: KiwiEnv) {
    super(ctx, env, buildComponents(env).orchestration.ingest);
  }
}

export default {
  fetch: (request: Request, env: KiwiEnv, ctx: ExecutionContext) =>
    handleFetch(components(env), request, env, ctx),
  queue: (batch: MessageBatch<KiwiQueueMessage>, env: KiwiEnv, ctx: ExecutionContext) =>
    handleQueue(components(env), batch, env, ctx),
  scheduled: (controller: ScheduledController, env: KiwiEnv, ctx: ExecutionContext) =>
    handleScheduled(components(env), controller, env, ctx),
} satisfies ExportedHandler<KiwiEnv, KiwiQueueMessage>;
