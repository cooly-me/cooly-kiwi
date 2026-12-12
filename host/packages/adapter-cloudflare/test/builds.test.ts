import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import type { JobStatus } from "@kiwi/ports";
import { uniqueName } from "@kiwi/ports/testing";
import { describe, expect, it } from "vitest";
import {
  BUILD_DOCS,
  BUILD_GOVERNANCE,
  FakeEmbedder,
  FakeGitHub,
  describeBuilds,
  type BuildHarness,
} from "@kiwi/server/testing";
import {
  DurableCorpusCoordinator,
  DurableShardHost,
  JobIndex,
  R2BlobStore,
  WorkflowJobRunner,
  wasmWorkerComponents,
  type KiwiEnv,
} from "../src/index.js";
import main from "../src/main.js";
import { buildComponents, buildState, type KiwiIngest } from "./worker.js";

describeBuilds("Cloudflare", async (): Promise<BuildHarness> => {
  buildState.corpus = uniqueName("corpus");
  buildState.github = new FakeGitHub();
  const embedder = new FakeEmbedder();
  buildState.embedder = embedder;
  const built = buildComponents(env as KiwiEnv);
  const runner = new WorkflowJobRunner(
    env.KIWI_JOBS,
    new JobIndex(env.KIWI_JOB_INDEX),
    built.jobs.definitions,
  );
  return {
    corpus: buildState.corpus,
    github: buildState.github,
    embedder,
    orchestration: built.orchestration,
    engine: built.engine,
    blobs: new R2BlobStore(env.KIWI_BLOBS),
    coordinator: new DurableCorpusCoordinator(env.KIWI_CORPUS),
    shards: new DurableShardHost(env.KIWI_SHARD),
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
});

describe("record ingest over RPC", () => {
  it("takes records from a Service Binding that names a principal of the directory", async () => {
    buildState.corpus = uniqueName("corpus");
    buildState.github = new FakeGitHub();
    buildState.embedder = new FakeEmbedder();
    const built = buildComponents(env as KiwiEnv);
    const runner = new WorkflowJobRunner(
      env.KIWI_JOBS,
      new JobIndex(env.KIWI_JOB_INDEX),
      built.jobs.definitions,
    );
    const sha = buildState.github.commit("main", { ...BUILD_GOVERNANCE, ...BUILD_DOCS });
    const id = `${buildState.corpus}/${sha}`;
    await runner.start("build", id, { commit: sha });
    for (let i = 0; i < 1200; i += 1) {
      const status = await runner.status(id);
      if (status?.state === "succeeded") {
        break;
      }
      expect(status?.state).not.toBe("failed");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const binding = (env as unknown as { KIWI_SELF: KiwiIngest }).KIWI_SELF;
    const body = {
      op: "write",
      records: [{ path: "tickets/9.md", version: 1, content: "# T9\n\nOver RPC.\n" }],
    };
    expect(await binding.ingest("tickets", "ingest-bot", body)).toMatchObject({
      ok: true,
      applied: 1,
    });
    expect(await binding.ingest("tickets", "stranger", body)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await binding.ingest("nothing", "ingest-bot", body)).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});

describe("the deployment module", () => {
  it("serves over the wasm modules", async () => {
    const ctx = createExecutionContext();
    const health = await main.fetch(new Request("https://kiwi.example.com/healthz"), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(health.status).toBe(200);
    const components = wasmWorkerComponents(env as KiwiEnv, {
      module: (await import("@kiwi/engine-wasm/kiwi_build.wasm")).default,
      queryModule: (await import("@kiwi/engine-wasm/kiwi_query.wasm")).default,
    });
    expect(components.engine.revision).toMatch(/^compile-/);
    expect(components.orchestration.jobs.definitions.map((d) => d.kind)).toEqual([
      "build",
      "merge",
      "backfill",
      "check",
      "flush",
      "gc",
      "rewrite",
    ]);
  });
});
