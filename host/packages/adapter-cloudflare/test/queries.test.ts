import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import type { JobStatus } from "@kiwi/ports";
import { uniqueName } from "@kiwi/ports/testing";
import {
  FakeEmbedder,
  FakeGitHub,
  FakeReranker,
  describeQueries,
  type QueryHarness,
} from "@kiwi/server/testing";
import {
  DurableCorpusCoordinator,
  DurableShardHost,
  JobIndex,
  R2BlobStore,
  WorkflowJobRunner,
  workerServer,
  type KiwiEnv,
} from "../src/index.js";
import { buildComponents, buildState } from "./worker.js";

/** The read tools on one shard: run on its ShardDO in one call, or round by round. */
const harness = (onShard: boolean) => async (): Promise<QueryHarness> => {
  buildState.onShard = onShard;
  buildState.corpus = uniqueName("corpus");
  buildState.github = new FakeGitHub();
  let embedder = new FakeEmbedder();
  buildState.embedder = embedder;
  buildState.reranker = new FakeReranker();
  const origin = "https://kiwi.example.com";
  const deployment = {
    ...env,
    KIWI_ORIGIN: origin,
    KIWI_CORPUS_NAME: buildState.corpus,
    KIWI_FORGE: "github-app",
    KIWI_GITHUB_APP_ID: "1",
    KIWI_GITHUB_CLIENT_ID: "client",
    KIWI_INSTALLATION_ID: "42",
    KIWI_REPOSITORY: buildState.github.repository,
    KIWI_CURSOR_SECRET: "a-test-secret-for-sealing-cursors-only",
  } as unknown as KiwiEnv;
  let built = buildComponents(env as KiwiEnv);
  const runner = new WorkflowJobRunner(
    env.KIWI_JOBS,
    new JobIndex(env.KIWI_JOB_INDEX),
    built.jobs.definitions,
  );
  return {
    corpus: buildState.corpus,
    github: buildState.github,
    get embedder() {
      return embedder;
    },
    reranker: buildState.reranker,
    get orchestration() {
      return built.orchestration;
    },
    get engine() {
      return built.engine;
    },
    blobs: new R2BlobStore(env.KIWI_BLOBS),
    coordinator: new DurableCorpusCoordinator(env.KIWI_CORPUS),
    shards: new DurableShardHost(env.KIWI_SHARD),
    origin,
    async redeploy(next: FakeEmbedder | null) {
      // Workflows and requests make their components from the build state as they start.
      buildState.embedder = next;
      embedder = next ?? embedder;
      built = buildComponents(env as KiwiEnv);
    },
    async fetch(request) {
      const ctx = createExecutionContext();
      const { server } = workerServer(buildComponents(deployment), deployment);
      const response = await server.fetch(request, ctx);
      // A streamed answer finishes its call (and registers its background work) as it is read.
      const body = await response.arrayBuffer();
      await waitOnExecutionContext(ctx);
      return new Response(response.status === 204 ? null : body, response);
    },
    async settle(id: string): Promise<JobStatus> {
      for (let i = 0; i < 1200; i += 1) {
        const status = await runner.status(id);
        if (status !== null && (status.state === "succeeded" || status.state === "failed")) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`job ${id} did not settle`);
    },
  };
};

describeQueries("Cloudflare, on the shard", harness(true));
describeQueries("Cloudflare, round by round", harness(false));
