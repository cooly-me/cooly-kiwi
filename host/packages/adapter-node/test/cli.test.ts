import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- the build script is plain JavaScript.
import { bundle } from "../build.mjs";
import {
  CONNECT_KEY_FILE,
  UsageError,
  blobsOf,
  embedderOf,
  internalHosts,
  rerankerOf,
  withConnectKey,
} from "../src/cli.js";
import { otlpHeaders } from "../src/serve.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the Node deployment's environment", () => {
  it("reads an OpenAI-compatible embedder and reranker, or none", () => {
    expect(embedderOf({})).toBeUndefined();
    expect(rerankerOf({ KIWI_RERANK_URL: "" })).toBeUndefined();
    expect(
      embedderOf({
        KIWI_EMBED_URL: "https://ai.internal/v1",
        KIWI_EMBED_MODEL: "intfloat/multilingual-e5-small",
        KIWI_EMBED_DIMENSIONS: "384",
        KIWI_EMBED_API_KEY: "sk-1",
        KIWI_EMBED_QUERY_PREFIX: "query: ",
        KIWI_EMBED_DOCUMENT_PREFIX: "passage: ",
      }),
    ).toEqual({
      baseUrl: "https://ai.internal/v1",
      model: "intfloat/multilingual-e5-small",
      apiKey: "sk-1",
      dimensions: 384,
      queryPrefix: "query: ",
      documentPrefix: "passage: ",
    });
    expect(
      rerankerOf({ KIWI_RERANK_URL: "http://tei:8080", KIWI_RERANK_MODEL: "bge-reranker" }),
    ).toEqual({ baseUrl: "http://tei:8080", model: "bge-reranker", apiKey: null });
    expect(() => embedderOf({ KIWI_EMBED_URL: "https://ai/v1", KIWI_EMBED_MODEL: "m" })).toThrow(
      UsageError,
    );
    expect(() =>
      embedderOf({ KIWI_EMBED_URL: "ftp://ai", KIWI_EMBED_MODEL: "m", KIWI_EMBED_DIMENSIONS: "8" }),
    ).toThrow(/http\(s\)/);
  });

  it("lets outbound requests reach the endpoints the operator configured", () => {
    expect(
      internalHosts({
        KIWI_INTERNAL_HOSTS: "sso.internal, ",
        KIWI_S3_ENDPOINT: "https://minio.internal:9000",
        KIWI_EMBED_URL: "http://tei.internal/v1",
        KIWI_RERANK_URL: "",
      }),
    ).toEqual(["sso.internal", "minio.internal", "tei.internal"]);
    expect(blobsOf({ KIWI_S3_BUCKET: "" })).toEqual({ kind: "fs" });
  });

  it("reads the Connect key kiwi connect wrote when the environment holds none", () => {
    const dataDir = join(root, "data");
    expect(withConnectKey({ A: "1" }, dataDir)).toEqual({ A: "1" });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, CONNECT_KEY_FILE), '{"kty":"EC"}\n');
    expect(withConnectKey({ A: "1" }, dataDir)).toEqual({
      A: "1",
      KIWI_CONNECT_KEY: '{"kty":"EC"}',
    });
    expect(withConnectKey({ KIWI_CONNECT_KEY: "set" }, dataDir).KIWI_CONNECT_KEY).toBe("set");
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
