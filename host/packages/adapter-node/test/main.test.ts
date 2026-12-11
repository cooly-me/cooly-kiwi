import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBuildModule, loadQueryModule } from "@kiwi/engine-wasm/node";
import { CryptoRandom, mintToken } from "@kiwi/ports";
import { uniqueName } from "@kiwi/ports/testing";
import {
  BUILD_DOCS,
  BUILD_GOVERNANCE,
  FAKE_GITHUB_API,
  FakeEmbedder,
  FakeGitHub,
} from "@kiwi/server/testing";
import { afterAll, describe, expect, it } from "vitest";
import { KiwiNode } from "../src/index.js";
import nodeComponents, { wasmNodeComponents } from "../src/main.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-main-"));
const nodes: KiwiNode[] = [];

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.stop()));
  rmSync(root, { recursive: true, force: true });
});

describe("the Node composition over the wasm modules", () => {
  it("binds the build orchestration to the deployment's ports", async () => {
    const corpus = uniqueName("corpus");
    const components = await nodeComponents();
    const node = await KiwiNode.create({
      env: {
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_CORPUS_NAME: corpus,
        KIWI_FORGE: "none",
      },
      dataDir: join(root, corpus),
      components,
    });
    nodes.push(node);
    expect(node.server.tasks().map((task) => task.name)).toEqual(
      expect.arrayContaining(["kiwi.builds.reconcile", "kiwi.builds.gc"]),
    );
    expect(components.engine.revision).toMatch(/^compile-/);
    // Attached: ingest reads the corpus's (empty) coordinator, and refuses an unknown corpus.
    expect(
      await components.ingest
        ?.handle({
          corpus: "tickets",
          principal: "bot",
          credential: "token:x",
          request: new Request("http://localhost:8787/ingest/tickets", {
            method: "POST",
            body: JSON.stringify({ op: "begin" }),
          }),
        })
        .then((response) => response.status),
    ).toBe(404);
    const health = await node.fetch(new Request("http://localhost:8787/healthz"));
    expect(health.status).toBe(200);
  });
});

describe("record ingest over HTTP", () => {
  it("takes records with a Kiwi token holding the corpus's ingest scope", async () => {
    const corpus = uniqueName("corpus");
    const github = new FakeGitHub();
    const components = wasmNodeComponents({
      module: await loadBuildModule(),
      queryModule: await loadQueryModule(),
      forge: async () => github.credentials(),
      fetch: github.fetch,
      githubApi: FAKE_GITHUB_API,
      embedder: new FakeEmbedder(),
    });
    const node = await KiwiNode.create({
      env: {
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_CORPUS_NAME: corpus,
        KIWI_FORGE: "none",
        KIWI_REPOSITORY: github.repository,
      },
      dataDir: join(root, corpus),
      components,
    });
    nodes.push(node);
    node.run();
    const sha = github.commit("main", { ...BUILD_GOVERNANCE, ...BUILD_DOCS });
    await node.host.jobs.start("build", `${corpus}/${sha}`, { commit: sha });
    for (let i = 0; i < 400; i += 1) {
      if ((await node.host.coordinator.corpus(corpus).head())?.commit === sha) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const issue = async (scopes: string[]): Promise<string> => {
      const minted = mintToken(new CryptoRandom());
      await node.host.coordinator.corpus(corpus).putToken({
        id: minted.id,
        secretHash: minted.secretHash,
        owner: "ingest-bot",
        kind: "agent",
        scopes,
        expiresAt: Date.now() + 3_600_000,
      });
      return minted.token;
    };
    const post = (token: string | null): Promise<Response> =>
      node.fetch(
        new Request("http://localhost:8787/ingest/tickets", {
          method: "POST",
          headers: token === null ? {} : { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            op: "write",
            records: [{ path: "tickets/1.md", version: 1, content: "# T1\n\nOver HTTP.\n" }],
          }),
        }),
      );
    const accepted = await post(await issue(["kiwi:ingest:tickets"]));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ applied: 1, rejected: [] });
    expect((await post(await issue(["kiwi:read"]))).status).toBe(403);
    expect((await post(null)).status).toBe(401);
  });
});
