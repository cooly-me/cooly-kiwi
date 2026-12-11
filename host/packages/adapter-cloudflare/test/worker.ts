/**
 * The test Worker: the adapter's classes and the Worker entry over test components, in the
 * shape of the deployment's module (`src/main.ts`): the fake engine's server components for
 * the server suite, and the build orchestration over the real wasm build module against a
 * fake GitHub for the build suite, with the conformance jobs and probe shards the port
 * suites use.
 */
import buildModule from "@kiwi/engine-wasm/kiwi_build.wasm";
import type { Embedder } from "@kiwi/ports";
import { conformanceJobs } from "@kiwi/ports/conformance";
import { ProbeEngineFactory } from "@kiwi/ports/testing";
import { FAKE_GITHUB_API, FakeEmbedder, FakeGitHub, fakeComponents } from "@kiwi/server/testing";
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
  embedder: new FakeEmbedder(),
};

/** The embedder of the current test. */
const embedder: Embedder = {
  get model() {
    return buildState.embedder.model;
  },
  get dimensions() {
    return buildState.embedder.dimensions;
  },
  embed: (texts: readonly string[]) => buildState.embedder.embed(texts),
};

/** The build orchestration over the wasm build module, against the fake GitHub. */
export const buildComponents = (env: KiwiEnv) =>
  wasmWorkerComponents(env, {
    module: buildModule,
    forge: async () => buildState.github.credentials(),
    fetch: (input, init) => buildState.github.fetch(input, init),
    githubApi: FAKE_GITHUB_API,
    archiveThreshold: 3,
    embedder,
    vars: {
      KIWI_CORPUS_NAME: buildState.corpus,
      KIWI_FORGE: "github-app",
      KIWI_GITHUB_APP_ID: "1",
      KIWI_GITHUB_CLIENT_ID: "client",
      KIWI_INSTALLATION_ID: "42",
      KIWI_REPOSITORY: buildState.github.repository,
    },
  });

/** The fake server components, the build jobs and tasks, the conformance jobs, probe shards. */
export const components = (env: KiwiEnv): WorkerComponents => {
  const fake = fakeComponents(
    String((env as unknown as Record<string, unknown>).KIWI_CORPUS_NAME ?? "default"),
  );
  const builds = buildComponents(env);
  return {
    ...fake,
    shardEngines: new ProbeEngineFactory(),
    jobs: {
      definitions: [...builds.jobs.definitions, ...conformanceJobs()],
      tasks: builds.jobs.tasks ?? [],
    },
  };
};

export class ShardDO extends KiwiShardDO {
  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env, components(env).shardEngines);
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
