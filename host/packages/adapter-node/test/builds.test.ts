import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeShardEngineFactory } from "@kiwi/engine/testing";
import { WasmEngine } from "@kiwi/engine-wasm";
import { loadBuildModule } from "@kiwi/engine-wasm/node";
import { CryptoRandom, NoopTelemetry, SystemClock, type JobStatus } from "@kiwi/ports";
import { uniqueName } from "@kiwi/ports/testing";
import { BuildOrchestration, readConfig, type BuildDeps } from "@kiwi/server";
import {
  FAKE_GITHUB_API,
  FakeEmbedder,
  FakeGitHub,
  describeBuilds,
  type BuildHarness,
} from "@kiwi/server/testing";
import { afterAll } from "vitest";
import { createNodeHost, type NodeHost } from "../src/index.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-builds-"));
const hosts: NodeHost[] = [];

afterAll(async () => {
  await Promise.all(hosts.map((host) => host.stop()));
  rmSync(root, { recursive: true, force: true });
});

const module = await loadBuildModule();

describeBuilds("Node", async (): Promise<BuildHarness> => {
  const corpus = uniqueName("corpus");
  const github = new FakeGitHub();
  const embedder = new FakeEmbedder();
  const engine = new WasmEngine(module);
  const config = readConfig({
    KIWI_ORIGIN: "http://localhost:8787",
    KIWI_CORPUS_NAME: corpus,
    KIWI_FORGE: "github-app",
    KIWI_GITHUB_APP_ID: "1",
    KIWI_GITHUB_CLIENT_ID: "client",
    KIWI_INSTALLATION_ID: "42",
    KIWI_REPOSITORY: github.repository,
  });
  let deps: BuildDeps | null = null;
  const orchestration = new BuildOrchestration(() => {
    if (deps === null) {
      throw new Error("the ports are not bound");
    }
    return deps;
  });
  const clock = new SystemClock();
  const host = createNodeHost({
    dataDir: join(root, corpus),
    blobs: { kind: "fs" },
    engines: new FakeShardEngineFactory(),
    jobs: orchestration.jobs.definitions,
    consumers: [],
    tasks: [],
    env: {},
    clock,
  });
  hosts.push(host);
  deps = {
    config,
    engine,
    clock,
    random: new CryptoRandom(),
    blobs: host.blobs,
    coordinator: host.coordinator,
    shards: host.shards,
    jobs: host.jobs,
    events: host.events,
    telemetry: new NoopTelemetry(),
    forge: async () => github.credentials(),
    fetch: github.fetch,
    embedder: { port: embedder, name: "embed", network: true },
    githubApi: FAKE_GITHUB_API,
    archiveThreshold: 3,
  };
  host.run();
  return {
    corpus,
    github,
    embedder,
    orchestration,
    engine,
    blobs: host.blobs,
    coordinator: host.coordinator,
    shards: host.shards,
    async settle(id: string): Promise<JobStatus> {
      for (let i = 0; i < 1200; i += 1) {
        const status = await host.jobs.status(id);
        if (status !== null && (status.state === "succeeded" || status.state === "failed")) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`job ${id} did not settle`);
    },
  };
});
