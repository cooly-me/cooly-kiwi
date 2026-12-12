import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- the build script is plain JavaScript.
import { bundle } from "../build.mjs";
import {
  EX_CONFIG,
  UsageError,
  blobsOf,
  checkSecretFiles,
  embedderOf,
  internalHosts,
  parsePort,
  rerankerOf,
  runKiwiNode,
  withSecretFiles,
} from "../src/cli.js";
import { EnvSecrets } from "../src/platform.js";
import { endpointFetch, endpointHost, isAllowed, parseAllowedHost } from "../src/public-fetch.js";
import { otlpHeaders } from "../src/serve.js";

/** Whether this process ignores file permissions (root), so unreadable files cannot be made. */
const privileged = process.getuid?.() === 0;

const root = mkdtempSync(join(tmpdir(), "kiwi-node-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the Node deployment's environment", () => {
  it("reads an OpenAI-compatible embedder and reranker, or none", () => {
    expect(embedderOf({})).toBeUndefined();
    expect(embedderOf({ KIWI_EMBEDDER: "off" })).toBeUndefined();
    expect(rerankerOf({ KIWI_RERANK_URL: "" })).toBeUndefined();
    expect(
      embedderOf({
        KIWI_EMBEDDER: "openai",
        KIWI_EMBED_URL: "https://ai.internal/v1",
        KIWI_EMBED_MODEL: "intfloat/multilingual-e5-small",
        KIWI_EMBED_DIMENSIONS: "384",
        KIWI_EMBED_API_KEY: "sk-1",
        KIWI_EMBED_QUERY_PREFIX: "query: ",
        KIWI_EMBED_DOCUMENT_PREFIX: "passage: ",
      }),
    ).toEqual({
      baseUrl: "https://ai.internal/v1",
      fetch: expect.any(Function),
      model: "intfloat/multilingual-e5-small",
      apiKey: "sk-1",
      dimensions: 384,
      queryPrefix: "query: ",
      documentPrefix: "passage: ",
    });
    expect(
      rerankerOf({
        KIWI_RERANKER: "openai",
        KIWI_RERANK_URL: "http://tei:8080",
        KIWI_RERANK_MODEL: "bge-reranker",
      }),
    ).toEqual({
      baseUrl: "http://tei:8080",
      fetch: expect.any(Function),
      model: "bge-reranker",
      apiKey: null,
    });
    const openai = { KIWI_EMBEDDER: "openai" };
    expect(() =>
      embedderOf({ ...openai, KIWI_EMBED_URL: "https://ai/v1", KIWI_EMBED_MODEL: "m" }),
    ).toThrow(UsageError);
    expect(() =>
      embedderOf({
        ...openai,
        KIWI_EMBED_URL: "ftp://ai",
        KIWI_EMBED_MODEL: "m",
        KIWI_EMBED_DIMENSIONS: "8",
      }),
    ).toThrow(/http\(s\)/);
  });

  it("serves a model only when the deployment chooses one", () => {
    const endpoint = {
      KIWI_EMBED_URL: "https://ai/v1",
      KIWI_EMBED_MODEL: "m",
      KIWI_EMBED_DIMENSIONS: "8",
    };
    // An endpoint without the choice is refused, not ignored.
    expect(() => embedderOf(endpoint)).toThrow(/KIWI_EMBEDDER=openai/);
    expect(() => rerankerOf({ KIWI_RERANK_URL: "http://tei", KIWI_RERANK_MODEL: "r" })).toThrow(
      /KIWI_RERANKER=openai/,
    );
    expect(() => embedderOf({ KIWI_EMBEDDER: "openai" })).toThrow(/needs KIWI_EMBED_URL/);
    expect(() => embedderOf({ ...endpoint, KIWI_EMBEDDER: "workers-ai" })).toThrow(/Cloudflare/);
    expect(embedderOf({ ...endpoint, KIWI_EMBEDDER: "openai" })?.model).toBe("m");
  });

  it("lets every request reach only the internal hosts and ports the operator lists", () => {
    const allowed = internalHosts({
      KIWI_INTERNAL_HOSTS: "sso.internal, minio.internal:9000, [fd00::1]:8443, ",
      KIWI_S3_ENDPOINT: "https://s3.internal:9000",
      KIWI_EMBED_URL: "http://tei.internal/v1",
    });
    expect(allowed).toEqual([
      { host: "sso.internal", port: null },
      { host: "minio.internal", port: 9000 },
      { host: "fd00::1", port: 8443 },
    ]);
    expect(isAllowed(allowed, "SSO.internal", 443)).toBe(true);
    expect(isAllowed(allowed, "sso.internal", 8080)).toBe(false);
    expect(isAllowed(allowed, "minio.internal", 9001)).toBe(false);
    expect(isAllowed(allowed, "[fd00::1]", 8443)).toBe(true);
    expect(isAllowed(allowed, "fd00::1", 8443)).toBe(true);
    // The configured endpoints are reached by their own client only.
    expect(isAllowed(allowed, "s3.internal", 9000)).toBe(false);
    expect(isAllowed(allowed, "tei.internal", 80)).toBe(false);
    expect(endpointHost("http://[::1]:8080/v1")).toEqual({ host: "::1", port: 8080 });
    expect(endpointHost("https://ai.internal/v1")).toEqual({ host: "ai.internal", port: 443 });
    expect(parseAllowedHost("[::1]")).toEqual({ host: "::1", port: null });
    expect(() => parseAllowedHost("::1")).toThrow();
    expect(() => parseAllowedHost("host:99999")).toThrow();
    expect(() => internalHosts({ KIWI_INTERNAL_HOSTS: "a:b:c" })).toThrow(UsageError);
    expect(blobsOf({ KIWI_S3_BUCKET: "" })).toEqual({ kind: "fs" });
  });

  it("refuses a --port that is not a port, before anything starts", async () => {
    expect(parsePort("8787")).toBe(8787);
    expect(parsePort("0")).toBe(0);
    for (const port of ["", "abc", "80.5", "-1", "65536", "1e3", " 80"]) {
      expect(() => parsePort(port)).toThrow(UsageError);
    }
    // Refused before the data directory is even read.
    await expect(runKiwiNode(["--port", "http"], {})).rejects.toThrow("--port http is not a port");
  });

  it("gives each configured client a fetch that reaches its own endpoint only", async () => {
    const servers = await Promise.all(
      [0, 1].map(
        () =>
          new Promise<Server>((resolve) => {
            const server = createServer((_request, response) => response.end("internal"));
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
    );
    const ports = servers.map((server) => (server.address() as AddressInfo).port);
    try {
      const fetchS3 = endpointFetch(`http://127.0.0.1:${ports[0]}`);
      expect(await (await fetchS3(`http://127.0.0.1:${ports[0]}/bucket`)).text()).toBe("internal");
      await expect(fetchS3(`http://127.0.0.1:${ports[1]}/`)).rejects.toThrow();
    } finally {
      await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
    }
  });

  it("reads secrets the environment lacks from the secrets directory, at each use", async () => {
    const directory = join(root, "secrets");
    mkdirSync(directory, { recursive: true });
    const secrets = new EnvSecrets({ KIWI_USER_A: "from-env" }, "", directory);
    expect(await secrets.get("KIWI_CONNECT_KEY")).toBeNull();
    writeFileSync(join(directory, "KIWI_CONNECT_KEY"), '{"kty":"EC"}', { mode: 0o600 });
    expect(await secrets.get("KIWI_CONNECT_KEY")).toBe('{"kty":"EC"}');
    writeFileSync(join(directory, "KIWI_USER_A"), "from-file");
    expect(await secrets.get("KIWI_USER_A")).toBe("from-env");
    writeFileSync(join(directory, "KIWI_EMBED_API_KEY"), "sk-file");
    expect(withSecretFiles({ KIWI_RERANK_API_KEY: "sk-env" }, directory)).toEqual({
      KIWI_RERANK_API_KEY: "sk-env",
      KIWI_EMBED_API_KEY: "sk-file",
    });
    expect(() => checkSecretFiles(directory)).not.toThrow();
    expect(() => checkSecretFiles(join(root, "none"))).not.toThrow();
  });

  it.skipIf(privileged)("stops at start on a secret file it may not read", () => {
    const directory = join(root, "locked");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "KIWI_CONNECT_KEY"), "{}");
    chmodSync(join(directory, "KIWI_CONNECT_KEY"), 0o000);
    expect(() => checkSecretFiles(directory)).toThrow(/is not readable by this process/);
  });

  it("reads OTLP headers in the OpenTelemetry format", () => {
    expect(otlpHeaders("authorization=Bearer%20x, x-team=kiwi,broken")).toEqual({
      authorization: "Bearer x",
      "x-team": "kiwi",
    });
    expect(otlpHeaders(undefined)).toEqual({});
  });
});

describe("the bundled Node entry without KIWI_COMPONENTS", () => {
  it.skipIf(privileged)(
    "exits with EX_CONFIG, not a crash loop, on an unreadable secret",
    async () => {
      const entry = join(root, "config", "dist", "kiwi-node.mjs");
      await (bundle as (entry: string, outfile: string) => Promise<unknown>)(
        fileURLToPath(new URL("../src/bin.ts", import.meta.url)),
        entry,
      );
      const dataDir = join(root, "config", "data");
      mkdirSync(join(dataDir, "secrets"), { recursive: true });
      writeFileSync(join(dataDir, "secrets", "KIWI_CONNECT_KEY"), "{}");
      chmodSync(join(dataDir, "secrets", "KIWI_CONNECT_KEY"), 0o000);
      const run = spawnSync(process.execPath, [entry, "--port", "0"], {
        env: {
          PATH: process.env.PATH,
          KIWI_ORIGIN: "http://localhost:8787",
          KIWI_DATA_DIR: dataDir,
        },
        encoding: "utf8",
      });
      expect(run.status).toBe(EX_CONFIG);
      expect(run.stderr).toContain("is not readable by this process");
    },
    60_000,
  );

  it("binds the engine's wasm modules beside it and serves", async () => {
    const entry = join(root, "dist", "kiwi-node.mjs");
    await (bundle as (entry: string, outfile: string) => Promise<unknown>)(
      fileURLToPath(new URL("../src/bin.ts", import.meta.url)),
      entry,
    );
    const child = spawn(process.execPath, [entry, "--port", "0"], {
      env: {
        PATH: process.env.PATH,
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_FORGE: "none",
        KIWI_DATA_DIR: join(root, "served"),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const match = /listening on [^:]+:(\d+)/.exec(stderr);
          if (match?.[1] !== undefined) resolve(Number(match[1]));
        });
        child.once("exit", (code) => reject(new Error(`exited ${code}: ${stderr}`)));
      });
      expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({ ok: true });
    } finally {
      child.kill("SIGTERM");
    }
  }, 60_000);
});
