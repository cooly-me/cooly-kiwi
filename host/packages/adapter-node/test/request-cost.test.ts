import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBuildModule, loadQueryModule } from "@kiwi/engine-wasm/node";
import {
  CryptoRandom,
  PortError,
  mintToken,
  type CorpusClient,
  type CorpusCoordinator,
  type JobStatus,
  type ShardClient,
  type ShardHost,
} from "@kiwi/ports";
import { uniqueName } from "@kiwi/ports/testing";
import {
  BUILD_DOCS,
  FAKE_GITHUB_API,
  FakeEmbedder,
  FakeGitHub,
  FakeReranker,
  governanceOf,
  push,
  rpc,
  type BuildHarness,
} from "@kiwi/server/testing";
import { SCOPES, clientStamp } from "@kiwi/server";
import { afterAll, describe, expect, it } from "vitest";
import { KiwiNode } from "../src/index.js";
import { wasmNodeComponents } from "../src/main.js";

/**
 * What one tool call costs the deployment's actors, the guard on the server's latency: the
 * coordinator is asked once (`session`: the pointer, the token and the deny-list together),
 * a corpus on one shard once (its read runs there, `run`), the audit shard once to keep the
 * call's record (its anchoring follows in the background), and nothing content-addressed
 * (governance, manifests, views) is read or computed again once a call has. A read on the
 * shard answers exactly what the same read round by round answers.
 */

const root = mkdtempSync(join(tmpdir(), "kiwi-node-cost-"));
const nodes: KiwiNode[] = [];

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.stop()));
  rmSync(root, { recursive: true, force: true });
});

const [module, queryModule] = await Promise.all([loadBuildModule(), loadQueryModule()]);

/** Operations of the audit chain, which a call's background anchoring and flush make. */
const BACKGROUND = new Set(["anchorAudit", "anchors", "auditBatches", "trimAudit"]);

/**
 * Counts every operation made through the clients `host` hands out, by `<corpus> <op>`; the
 * operations in `unknown` are refused as an object of the previous release refuses them.
 */
function counting<C extends object>(
  client: C,
  name: string,
  ops: string[],
  unknown: ReadonlySet<string>,
): C {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string") {
        return value;
      }
      return (...args: unknown[]) => {
        ops.push(`${name} ${property}`);
        if (unknown.has(property)) {
          const kind = name.includes("/") ? "shard" : "coordinator";
          return Promise.reject(new PortError("invalid_argument", `unknown ${kind} operation`));
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

interface Harness extends BuildHarness {
  readonly node: KiwiNode;
  readonly origin: string;
  /** Operations made on the coordinators and shards since the last {@link take}. */
  take(): string[];
}

async function harness(
  env: Record<string, string>,
  options: {
    github?: FakeGitHub;
    corpus?: string;
    onShard?: boolean;
    /** Operations the actors refuse as unknown, as objects of the previous release do. */
    unknown?: readonly string[];
  } = {},
): Promise<Harness> {
  const corpus = options.corpus ?? uniqueName("corpus");
  const github = options.github ?? new FakeGitHub();
  const embedder = new FakeEmbedder();
  const components = wasmNodeComponents({
    module,
    queryModule,
    forge: async () => github.credentials(),
    fetch: github.fetch,
    githubApi: FAKE_GITHUB_API,
    embedder,
    reranker: new FakeReranker(),
    archiveThreshold: 3,
    ...(options.onShard === undefined ? {} : { onShard: options.onShard }),
  });
  const origin = "http://localhost:8787";
  const node = await KiwiNode.create({
    env: {
      KIWI_ORIGIN: origin,
      KIWI_CORPUS_NAME: corpus,
      KIWI_FORGE: "github-app",
      KIWI_GITHUB_APP_ID: "1",
      KIWI_GITHUB_CLIENT_ID: "client",
      KIWI_INSTALLATION_ID: "42",
      KIWI_REPOSITORY: github.repository,
      ...env,
    },
    dataDir: join(root, `${corpus}-${options.onShard === false ? "rounds" : "shard"}`),
    components,
  });
  nodes.push(node);
  node.run();
  let ops: string[] = [];
  const coordinator: CorpusCoordinator = node.host.coordinator;
  const shards: ShardHost = node.host.shards;
  const corpusOf = coordinator.corpus.bind(coordinator);
  const shardOf = shards.shard.bind(shards);
  const unknown = new Set(options.unknown ?? []);
  coordinator.corpus = (name: string): CorpusClient => counting(corpusOf(name), name, ops, unknown);
  shards.shard = (ref): ShardClient =>
    counting(shardOf(ref), `${ref.corpus}/${ref.shard}`, ops, unknown);
  return {
    corpus,
    github,
    embedder,
    orchestration: components.orchestration,
    engine: components.engine,
    blobs: node.host.blobs,
    coordinator,
    shards,
    node,
    origin,
    take() {
      const taken = ops;
      ops = [];
      return taken;
    },
    async settle(id: string): Promise<JobStatus> {
      for (let i = 0; i < 1200; i += 1) {
        const status = await node.host.jobs.status(id);
        if (status !== null && (status.state === "succeeded" || status.state === "failed")) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`job ${id} did not settle`);
    },
  };
}

async function token(h: Harness): Promise<string> {
  const minted = mintToken(new CryptoRandom());
  await h.coordinator.corpus(h.corpus).putToken({
    id: minted.id,
    secretHash: minted.secretHash,
    owner: "alice",
    kind: "personal",
    scopes: [SCOPES.read, SCOPES.client(clientStamp("cli"))].sort(),
    expiresAt: Date.now() + 3_600_000,
  });
  return minted.token;
}

/** One tool call over MCP: its answer's text, `Server-Timing`, and what it asked the actors. */
async function call(
  h: Harness,
  bearer: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; timing: string | null; foreground: string[] }> {
  let timing: string | null = null;
  h.take();
  const answer = await rpc(
    async (request) => {
      const response = await h.node.fetch(request);
      timing = response.headers.get("server-timing");
      return response;
    },
    h.origin,
    bearer,
    "tools/call",
    { name, arguments: args },
  );
  // What the call asked before it answered; its background anchoring and flush excepted.
  const foreground = h.take().filter((op) => !BACKGROUND.has(op.split(" ")[1] ?? ""));
  await h.node.idle();
  h.take();
  const result = answer.result as { content?: { text?: string }[] } | undefined;
  return { text: result?.content?.[0]?.text ?? "", timing, foreground };
}

/** The cache's misses so far, from the `kiwi.cache` entry of a `Server-Timing` header. */
function misses(timing: string | null): number {
  const match = /kiwi\.cache;desc="hits \d+ misses (\d+)/.exec(timing ?? "");
  expect(match).not.toBeNull();
  return Number(match?.[1]);
}

describe("request cost", () => {
  it("asks the coordinator once a call and reads nothing content-addressed twice", async () => {
    const h = await harness({ KIWI_SERVER_TIMING: "on", KIWI_SHARDS: "1" });
    const sha = h.github.commit("main", { ...governanceOf(h), ...BUILD_DOCS });
    expect((await push(h, sha)).state).toBe("succeeded");
    const bearer = await token(h);
    const records = `${governanceOf(h)[".kiwi/kiwi.toml"]}`.match(/\[records\.([^\]]+)\]/)?.[1];

    const search = { queries: ["visible text", "guide"] };
    const first = await call(h, bearer, "kiwi_search", search);
    expect(first.text).toContain("guide/a");
    const embedded = h.embedder.calls;
    const second = await call(h, bearer, "kiwi_search", search);
    expect(second.text).toBe(first.text);
    // One round trip to the coordinator, the record corpus's pointer, the read on the shard
    // and the call's record: nothing else before the answer.
    expect(second.foreground.sort()).toEqual(
      [
        `${h.corpus} session`,
        `${h.corpus}/0 run`,
        `${h.corpus}/0 appendAudit`,
        `${records} head`,
      ].sort(),
    );
    // The query's embedding was kept from the first call: the embedder is not asked again.
    expect(h.embedder.calls - embedded).toBe(0);

    const read = { ids: ["A-1"] };
    const before = await call(h, bearer, "kiwi_read", read);
    expect(before.text).toContain("Visible text for staff");
    const again = await call(h, bearer, "kiwi_read", read);
    expect(again.text).toBe(before.text);
    expect(again.foreground.filter((op) => op.startsWith(`${h.corpus} `))).toEqual([
      `${h.corpus} session`,
    ]);
    // Governance, the manifest and the caller's view were kept from the first calls.
    expect(misses(again.timing)).toBe(misses(before.timing));
    expect(again.timing).toMatch(/kiwi\.session;dur=/);
    expect(again.timing).not.toMatch(/kiwi\.(pointer|token);/);
  });

  it("answers on the shard exactly as round by round", async () => {
    const github = new FakeGitHub();
    const corpus = uniqueName("corpus");
    const onShard = await harness({ KIWI_SHARDS: "1" }, { github, corpus });
    const rounds = await harness({ KIWI_SHARDS: "1" }, { github, corpus, onShard: false });
    const sha = github.commit("main", { ...governanceOf(onShard), ...BUILD_DOCS });
    for (const h of [onShard, rounds]) {
      expect((await push(h, sha)).state).toBe("succeeded");
    }
    const [a, b] = await Promise.all([token(onShard), token(rounds)]);
    const calls: [string, Record<string, unknown>][] = [
      ["kiwi_search", { queries: ["visible text", "guide", "A-1"] }],
      ["kiwi_search", { literal: "text", ignore_case: true }],
      ["kiwi_read", { ids: ["A-1", "guide/b"] }],
      ["kiwi_map", {}],
      ["kiwi_trace", { id: "B-1", relation: "any" }],
    ];
    for (const [tool, args] of calls) {
      const here = await call(onShard, a, tool, args);
      const there = await call(rounds, b, tool, args);
      expect(
        here.foreground.some((op) => op.endsWith(" run")),
        tool,
      ).toBe(true);
      expect(
        there.foreground.some((op) => op.endsWith(" run")),
        tool,
      ).toBe(false);
      expect(here.text, tool).toBe(there.text);
    }
  });

  it("answers through objects of the previous release, which know no session or run", async () => {
    const github = new FakeGitHub();
    const corpus = uniqueName("corpus");
    const current = await harness({ KIWI_SHARDS: "1" }, { github, corpus });
    const previous = await harness(
      { KIWI_SHARDS: "1" },
      { github, corpus, onShard: true, unknown: ["session", "run", "notePublished"] },
    );
    const sha = github.commit("main", { ...governanceOf(current), ...BUILD_DOCS });
    expect((await push(current, sha)).state).toBe("succeeded");
    // A build's own publish of the primary corpus asks nothing new of the coordinator.
    expect((await push(previous, sha)).state).toBe("succeeded");
    const [a, b] = await Promise.all([token(current), token(previous)]);
    for (const [tool, args] of [
      ["kiwi_search", { queries: ["visible text", "guide"] }],
      ["kiwi_read", { ids: ["A-1"] }],
    ] as const) {
      const here = await call(current, a, tool, args);
      const there = await call(previous, b, tool, args);
      expect(there.text, tool).toBe(here.text);
      expect(there.foreground, tool).toContain(`${corpus} head`);
      expect(there.foreground, tool).toContain(`${corpus} verifyToken`);
    }
  });

  it("reads no record corpus's pointer before one has published", async () => {
    const h = await harness({ KIWI_SHARDS: "1" });
    const sha = h.github.commit("main", { ...governanceOf(h), ...BUILD_DOCS });
    expect((await push(h, sha)).state).toBe("succeeded");
    const bearer = await token(h);
    const records = `${governanceOf(h)[".kiwi/kiwi.toml"]}`.match(/\[records\.([^\]]+)\]/)?.[1];
    // Until the reconcile tick has recorded which record corpora have published, every
    // declared one's pointer is read; after it, none that has not published.
    expect((await call(h, bearer, "kiwi_map", {})).foreground).toContain(`${records} head`);
    await h.orchestration.reconcile();
    await h.node.idle();
    const after = await call(h, bearer, "kiwi_map", {});
    expect(after.foreground.filter((op) => op.startsWith(`${records} `))).toEqual([]);
  });

  it("names no phase unless the deployment asks for server timing", async () => {
    const h = await harness({});
    const sha = h.github.commit("main", { ...governanceOf(h), ...BUILD_DOCS });
    expect((await push(h, sha)).state).toBe("succeeded");
    const answer = await call(h, await token(h), "kiwi_map", {});
    expect(answer.text).toContain("guide");
    expect(answer.timing).toBeNull();
  });
});
