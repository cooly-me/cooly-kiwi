import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uniqueName } from "@kiwi/ports/testing";
import { afterAll, describe, expect, it } from "vitest";
import { KiwiNode } from "../src/index.js";
import nodeComponents from "../src/main.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-main-"));
const nodes: KiwiNode[] = [];

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.stop()));
  rmSync(root, { recursive: true, force: true });
});

describe("the Node composition over the wasm build module", () => {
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
