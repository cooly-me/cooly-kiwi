import {
  SELF,
  createExecutionContext,
  env,
  fetchMock,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { uniqueName } from "@kiwi/ports/testing";
import {
  FakeConnect,
  connectSession,
  describeKiwiServer,
  harnessSecrets,
  publishFakeSnapshot,
  type ServerHarness,
  type WebhookPost,
} from "@kiwi/server/testing";
import {
  DurableCorpusCoordinator,
  DurableShardHost,
  R2BlobStore,
  handleQueue,
  workerServer,
  type KiwiEnv,
} from "../src/index.js";
import { ManualQueue } from "./manual-queue.js";
import { components } from "./worker.js";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

describeKiwiServer("Cloudflare", async (): Promise<ServerHarness> => {
  const corpus = uniqueName("corpus");
  const origin = "https://kiwi.example.com";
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
  // max_retries as in the repository root's wrangler.jsonc.
  const queue = new ManualQueue({ maxRetries: 15 });
  const deployment = (originOf: string): KiwiEnv =>
    ({
      ...env,
      KIWI_ORIGIN: originOf,
      KIWI_CORPUS_NAME: corpus,
      KIWI_FORGE: "connect",
      KIWI_CONNECT_URL: connect.origin,
      KIWI_INSTALLATION_ID: "42",
      ...secrets,
    }) as KiwiEnv;
  const secrets = await harnessSecrets();
  const serve = async (originOf: string, request: Request): Promise<Response> => {
    const ctx = createExecutionContext();
    const { server } = workerServer(components(deployment(originOf)), deployment(originOf), {
      fetch: outbound,
      queue,
    });
    const response = await server.fetch(request, ctx);
    // A streamed answer finishes its call (and registers its background work) as it is read.
    const body = await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    return new Response(response.status === 204 || response.status === 304 ? null : body, response);
  };
  const blobs = new R2BlobStore(env.KIWI_BLOBS);
  const coordinator = new DurableCorpusCoordinator(env.KIWI_CORPUS);
  return {
    origin,
    corpus,
    connect,
    blobs,
    coordinator: coordinator.corpus(corpus),
    fetch: (request) => serve(origin, request),
    peer: (other) => (request) => serve(other, request),
    async publish(commit, files) {
      await publishFakeSnapshot({
        coordinator,
        blobs,
        shards: new DurableShardHost(env.KIWI_SHARD),
        corpus,
        commit,
        files,
      });
    },
    async serveCimd(url, document) {
      const parsed = new URL(url);
      fetchMock
        .get(parsed.origin)
        .intercept({ path: parsed.pathname })
        .reply(200, JSON.stringify(document), {
          headers: { "content-type": "application/json", "cache-control": "max-age=60" },
        })
        .persist();
    },
    webhooks,
    async deliver() {
      const { server } = workerServer(components(deployment(origin)), deployment(origin), {
        fetch: outbound,
        queue,
      });
      await server.runtime.audit.flush(corpus, true);
      await queue.drain(async (batch) => {
        const ctx = createExecutionContext();
        await handleQueue(components(deployment(origin)), batch, deployment(origin), ctx, {
          fetch: outbound,
          queue,
        });
        await waitOnExecutionContext(ctx);
      });
    },
    async attempt() {
      const { server } = workerServer(components(deployment(origin)), deployment(origin), {
        fetch: outbound,
        queue,
      });
      await server.runtime.audit.flush(corpus, true);
      const handle = async (batch: Parameters<Parameters<ManualQueue["step"]>[0]>[0]) => {
        const ctx = createExecutionContext();
        await handleQueue(components(deployment(origin)), batch, deployment(origin), ctx, {
          fetch: outbound,
          queue,
        });
        await waitOnExecutionContext(ctx);
      };
      // The fan-out, then one attempt of each destination's delivery.
      await queue.step(handle);
      await queue.step(handle);
    },
    async session(principal, client = "cli") {
      const { server } = workerServer(components(deployment(origin)), deployment(origin), {
        fetch: outbound,
        queue,
      });
      return connectSession(await server.stdio(principal, client, () => undefined));
    },
    async tick(task) {
      const { server } = workerServer(components(deployment(origin)), deployment(origin), {
        fetch: outbound,
        queue,
      });
      const found = server.tasks().find((candidate) => candidate.name === task);
      await found?.run({ task, scheduledTime: Date.now() });
    },
    advance: null,
  };
});

describe("the Worker entry", () => {
  it("answers health and challenges /mcp without a token", async () => {
    const health = await SELF.fetch("https://kiwi.example.com/healthz");
    expect(await health.json()).toEqual({ ok: true });
    const challenge = await SELF.fetch("https://kiwi.example.com/mcp", { method: "POST" });
    expect(challenge.status).toBe(401);
  });
});
