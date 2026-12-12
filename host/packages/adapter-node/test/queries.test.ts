import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBuildModule, loadQueryModule } from "@kiwi/engine-wasm/node";
import type { JobStatus } from "@kiwi/ports";
import { uniqueName } from "@kiwi/ports/testing";
import {
  FAKE_GITHUB_API,
  FakeEmbedder,
  FakeGitHub,
  FakeReranker,
  describeQueries,
  type QueryHarness,
} from "@kiwi/server/testing";
import { afterAll } from "vitest";
import { KiwiNode } from "../src/index.js";
import { wasmNodeComponents } from "../src/main.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-queries-"));
const nodes = new Set<KiwiNode>();

afterAll(async () => {
  await Promise.all([...nodes].map((node) => node.stop()));
  rmSync(root, { recursive: true, force: true });
});

const [module, queryModule] = await Promise.all([loadBuildModule(), loadQueryModule()]);

/**
 * The read tools over two shards a corpus (round by round), and over one (each read run on
 * its shard in one call).
 */
const harness = (shards: "1" | "2") => async (): Promise<QueryHarness> => {
  const corpus = uniqueName("corpus");
  const github = new FakeGitHub();
  const reranker = new FakeReranker();
  const origin = "http://localhost:8787";
  const dataDir = join(root, corpus);
  /** One process of the deployment over `dataDir`, with `embedder` (`null`: none). */
  const deploy = async (embedder: FakeEmbedder | null) => {
    const components = wasmNodeComponents({
      module,
      queryModule,
      forge: async () => github.credentials(),
      fetch: github.fetch,
      githubApi: FAKE_GITHUB_API,
      embedder,
      reranker,
      archiveThreshold: 3,
      rewriteBatch: 1,
    });
    const node = await KiwiNode.create({
      env: {
        KIWI_ORIGIN: origin,
        KIWI_CORPUS_NAME: corpus,
        KIWI_FORGE: "github-app",
        KIWI_GITHUB_APP_ID: "1",
        KIWI_GITHUB_CLIENT_ID: "client",
        KIWI_INSTALLATION_ID: "42",
        KIWI_REPOSITORY: github.repository,
        // No cursor secret: cursors use the one the coordinator generates. Builds activate
        // and queries read by the one setting.
        KIWI_SHARDS: shards,
      },
      dataDir,
      components,
    });
    nodes.add(node);
    node.run();
    return { node, components };
  };
  let embedder = new FakeEmbedder();
  let current = await deploy(embedder);
  return {
    corpus,
    github,
    get embedder() {
      return embedder;
    },
    reranker,
    get orchestration() {
      return current.components.orchestration;
    },
    get engine() {
      return current.components.engine;
    },
    get blobs() {
      return current.node.host.blobs;
    },
    get coordinator() {
      return current.node.host.coordinator;
    },
    get shards() {
      return current.node.host.shards;
    },
    origin,
    async redeploy(next: FakeEmbedder | null) {
      // The process stops and starts again over the same data, as a configuration change does.
      await current.node.idle();
      await current.node.stop();
      nodes.delete(current.node);
      embedder = next ?? embedder;
      current = await deploy(next);
    },
    async fetch(request) {
      const response = await current.node.fetch(request);
      await current.node.idle();
      return response;
    },
    async settle(id: string): Promise<JobStatus> {
      for (let i = 0; i < 1200; i += 1) {
        const status = await current.node.host.jobs.status(id);
        if (status !== null && (status.state === "succeeded" || status.state === "failed")) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`job ${id} did not settle`);
    },
  };
};

describeQueries("Node, two shards", harness("2"));
describeQueries("Node, one shard", harness("1"));
