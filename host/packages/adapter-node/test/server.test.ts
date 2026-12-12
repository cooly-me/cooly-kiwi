import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";
import { ManualClock, uniqueName } from "@kiwi/ports/testing";
import { KiwiServer } from "@kiwi/server";
import {
  FakeConnect,
  connectSession,
  describeKiwiServer,
  fakeComponents,
  harnessSecrets,
  publishFakeSnapshot,
  type ServerHarness,
  type WebhookPost,
} from "@kiwi/server/testing";
import { KiwiNode } from "../src/index.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-server-"));
const nodes: KiwiNode[] = [];
const documents = new Map<string, Readonly<Record<string, unknown>>>();
const realFetch = globalThis.fetch;

// The OAuth library fetches Client ID Metadata Documents with the global fetch.
vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const document = documents.get(url);
  if (document !== undefined) {
    return Response.json(document, { headers: { "cache-control": "max-age=60" } });
  }
  return realFetch(input, init);
});

// The OAuth library keeps its lifetimes by `Date.now()` and the OAuth KV by the deployment's
// clock: `advance` moves both, so a grant or a token expires as one clock says.
vi.useFakeTimers({ toFake: ["Date"] });

afterAll(async () => {
  vi.useRealTimers();
  await Promise.all(nodes.map((node) => node.stop()));
  rmSync(root, { recursive: true, force: true });
});

describeKiwiServer("Node", async (): Promise<ServerHarness> => {
  const corpus = uniqueName("corpus");
  const origin = "https://kiwi.example.com";
  const clock = new ManualClock(Date.now());
  const connect = await FakeConnect.create({
    origin: "https://connect.example",
    installationId: 42,
    deployment: origin,
  });
  const webhooks: { posts: WebhookPost[]; status: number } = { posts: [], status: 200 };
  const outbound = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const answer = await connect.handle(request);
    if (answer !== null) {
      return answer;
    }
    if (request.url.startsWith("https://siem.example/")) {
      webhooks.posts.push({
        url: request.url,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      });
      return new Response(null, { status: webhooks.status });
    }
    return new Response(null, { status: 404 });
  };
  const node = await KiwiNode.create({
    env: {
      KIWI_ORIGIN: origin,
      KIWI_CORPUS_NAME: corpus,
      KIWI_FORGE: "connect",
      KIWI_CONNECT_URL: connect.origin,
      KIWI_INSTALLATION_ID: "42",
      ...(await harnessSecrets()),
    },
    dataDir: mkdtempSync(join(root, "deployment-")),
    components: fakeComponents(corpus),
    clock,
    fetch: outbound,
  });
  nodes.push(node);
  const serve = async (server: KiwiServer, request: Request): Promise<Response> => {
    const response = await server.fetch(request, { waitUntil: () => undefined });
    await node.idle();
    return response;
  };
  return {
    origin,
    corpus,
    connect,
    blobs: node.host.blobs,
    coordinator: node.host.coordinator.corpus(corpus),
    async fetch(request) {
      const response = await node.fetch(request);
      await node.idle();
      return response;
    },
    peer(other) {
      const server = new KiwiServer({
        ...node.server.runtime.deps,
        config: { ...node.config, origin: other },
      });
      return (request) => serve(server, request);
    },
    async publish(commit, files) {
      await publishFakeSnapshot({
        coordinator: node.host.coordinator,
        blobs: node.host.blobs,
        shards: node.host.shards,
        corpus,
        commit,
        files,
      });
      await node.refreshConsumers();
    },
    async serveCimd(url, document) {
      documents.set(url, document);
    },
    webhooks,
    async deliver() {
      await node.idle();
      for (let round = 0; round < 50; round++) {
        await node.server.runtime.audit.flush(corpus, true);
        await node.host.events.deliverDue();
        const due = node.host.events.nextDue();
        if (due === null) {
          return;
        }
        // Waits out a retry's backoff.
        clock.advance(Math.max(0, due - clock.now()));
      }
      throw new Error("telemetry did not drain");
    },
    async attempt() {
      await node.idle();
      await node.server.runtime.audit.flush(corpus, true);
      await node.host.events.deliverDue();
    },
    async session(principal, client = "cli") {
      return connectSession(await node.server.stdio(principal, client, () => undefined));
    },
    async tick(task) {
      const found = node.server.tasks().find((candidate) => candidate.name === task);
      await found?.run({ task, scheduledTime: clock.now() });
    },
    async advance(ms) {
      clock.advance(ms);
      vi.setSystemTime(clock.now());
    },
  };
});
