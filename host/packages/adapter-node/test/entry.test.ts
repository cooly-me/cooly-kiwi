import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { uniqueName } from "@kiwi/ports/testing";
import {
  SUITE_FILES,
  fakeCommit,
  fakeComponents,
  harnessSecrets,
  publishFakeSnapshot,
} from "@kiwi/server/testing";
import {
  KiwiNode,
  NotPublicError,
  PublicAddressPolicy,
  assertPublicEndpoint,
  useStrictlyPublicFetch,
} from "../src/index.js";
import { readSettings } from "@kiwi/server";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-entry-"));
const cleanup: (() => Promise<void>)[] = [];

afterAll(async () => {
  for (const close of cleanup.reverse()) {
    await close();
  }
  rmSync(root, { recursive: true, force: true });
});

/** Every outbound request a deployment made: with no destination configured, none. */
const outbound: string[] = [];

async function deployment(): Promise<KiwiNode> {
  const corpus = uniqueName("corpus");
  const node = await KiwiNode.create({
    env: {
      KIWI_ORIGIN: "http://localhost:8787",
      KIWI_CORPUS_NAME: corpus,
      KIWI_FORGE: "none",
      ...(await harnessSecrets()),
    },
    dataDir: mkdtempSync(join(root, "deployment-")),
    components: fakeComponents(corpus),
    fetch: async (input) => {
      outbound.push(input instanceof Request ? input.url : String(input));
      return new Response(null, { status: 404 });
    },
  });
  cleanup.push(() => node.stop());
  await publishFakeSnapshot({
    coordinator: node.host.coordinator,
    blobs: node.host.blobs,
    shards: node.host.shards,
    corpus,
    commit: fakeCommit("c1"),
    files: SUITE_FILES,
  });
  return node;
}

describe("the Node entry", () => {
  it("serves HTTP: health, and a challenge on /mcp without a token", async () => {
    const node = await deployment();
    const listening = await node.listen(0);
    cleanup.push(() => listening.close());
    const base = `http://127.0.0.1:${listening.port}`;
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true });
    const challenge = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toContain(
      "http://localhost:8787/.well-known/oauth-protected-resource/mcp",
    );
  });

  it("serves MCP over stdio for a named principal, audited, and calls nobody", async () => {
    const node = await deployment();
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (chunk: Buffer) =>
      lines.push(...chunk.toString("utf8").split("\n").filter(Boolean)),
    );
    const session = node.serveStdio("alice", "cli", { input, output });
    cleanup.push(() => session.close());
    const send = (message: object) => input.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "kiwi_search", arguments: { queries: ["budget"] } },
    });
    for (let i = 0; i < 200 && !lines.some((line) => line.includes('"id":2')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const answer = JSON.parse(lines.find((line) => line.includes('"id":2')) ?? "{}") as {
      result?: { content?: { text: string }[] };
    };
    const results = JSON.parse(answer.result?.content?.[0]?.text ?? "{}") as {
      results: { id: string }[];
    };
    // `cli` is not a listed client, so the default client's grant (public, internal) applies.
    expect(results.results.map((result) => result.id).sort()).toEqual([
      "runbooks/deploy",
      "vision",
    ]);
    await node.idle();
    await node.server.runtime.audit.flush(node.config.corpus, true);
    expect(outbound).toEqual([]);
    const batches = await node.host.shards
      .shard({ corpus: node.config.corpus, shard: 0 })
      .auditBatches(0, 10);
    expect(
      batches.length +
        (await node.host.blobs.list(`telemetry/${node.config.corpus}/0/`)).keys.length,
    ).toBeGreaterThan(0);
  });
});

describe("strictly public fetch", () => {
  it("knows public addresses from private, loopback and reserved ones", () => {
    const policy = new PublicAddressPolicy();
    for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(policy.isPublic(address), address).toBe(true);
    }
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::7f00:1",
      "64:ff9b::a00:1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::1",
      "2002:a00:1::1",
      "not an address",
    ]) {
      expect(policy.isPublic(address), address).toBe(false);
    }
  });

  it("refuses connections to private addresses, except hosts the operator allows", async () => {
    const server = createServer((_request, response) => response.end("internal"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const restore = useStrictlyPublicFetch([{ host: "localhost", port }]);
    try {
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
      expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe("internal");
      expect(
        (globalThis as { Cloudflare?: { compatibilityFlags?: object } }).Cloudflare
          ?.compatibilityFlags,
      ).toEqual({
        global_fetch_strictly_public: true,
      });
    } finally {
      restore();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("OTLP destinations named in governance", () => {
  it("are checked for public addresses before any exporter is built", async () => {
    await expect(assertPublicEndpoint("https://127.0.0.1:4318")).rejects.toThrow(NotPublicError);
    await expect(assertPublicEndpoint("https://[::1]:4318")).rejects.toThrow(NotPublicError);
    await expect(assertPublicEndpoint("http://localhost:4318")).rejects.toThrow(NotPublicError);
    await expect(assertPublicEndpoint("https://8.8.8.8")).resolves.toBeUndefined();
    const node = await deployment();
    const settings = readSettings('[telemetry.otlp]\nendpoint = "https://127.0.0.1:4318"\n');
    // Refused: the deployment keeps its own telemetry and builds no exporter to it.
    expect(await node.server.runtime.telemetryFor(settings)).toBe(node.host.telemetry);
  });
});
