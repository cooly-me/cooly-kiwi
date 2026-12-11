import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { OpenAICompatibleOptions, OpenAIEmbeddingOptions } from "@kiwi/ports";
import type { NodeHostConfig } from "./index.js";
import { useStrictlyPublicFetch } from "./public-fetch.js";
import type { KiwiNodeOptions, NodeComponents } from "./serve.js";

/**
 * A self-hosted deployment in one process, as `kiwi-node.mjs` and `kiwi serve` run it:
 *
 *     kiwi-node [--port 8787] [--host 127.0.0.1]
 *     kiwi-node --stdio --principal <id> [--client cli]
 *
 * Its configuration is the environment (docs/configuration.md lists every variable):
 *
 * | Variable | Meaning |
 * | --- | --- |
 * | `KIWI_DATA_DIR` | where the SQLite files and (by default) the blobs live (required) |
 * | `KIWI_COMPONENTS` | a module whose default export is `(env) => components`; by default the engine's wasm modules next to the entry |
 * | `KIWI_CONNECT_KEY` | the Connect key; by default read from `<KIWI_DATA_DIR>/connect-key.jwk`, where `kiwi connect` writes it |
 * | `KIWI_S3_ENDPOINT`, `KIWI_S3_BUCKET`, `KIWI_S3_REGION`, `KIWI_S3_PREFIX`, `KIWI_S3_ACCESS_KEY_ID`, `KIWI_S3_SECRET_ACCESS_KEY` | an S3 bucket instead of the filesystem |
 * | `KIWI_EMBED_URL`, `KIWI_EMBED_MODEL`, `KIWI_EMBED_DIMENSIONS`, `KIWI_EMBED_API_KEY`, `KIWI_EMBED_QUERY_PREFIX`, `KIWI_EMBED_DOCUMENT_PREFIX` | an OpenAI-compatible embedding endpoint |
 * | `KIWI_RERANK_URL`, `KIWI_RERANK_MODEL`, `KIWI_RERANK_API_KEY` | a rerank endpoint (`/rerank`, the shape vLLM, TEI and Jina serve) |
 * | `KIWI_INTERNAL_HOSTS` | hosts on the private network outbound requests may reach (comma-separated) |
 * | `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | the deployment's own OpenTelemetry collector |
 *
 * Plus the deployment's variables and secrets (`KIWI_ORIGIN`, `KIWI_CORPUS_NAME`, `KIWI_FORGE`, …).
 */

export type NodeEnv = Readonly<Record<string, string | undefined>>;

/** The file under the data directory that holds the Connect key `kiwi connect` writes. */
export const CONNECT_KEY_FILE = "connect-key.jwk";

export class UsageError extends Error {
  override readonly name = "UsageError";
}

function optional(env: NodeEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

function required(env: NodeEnv, name: string): string {
  const value = optional(env, name);
  if (value === undefined) {
    throw new UsageError(`${name} is required`);
  }
  return value;
}

function httpUrl(env: NodeEnv, name: string): string {
  const value = required(env, name);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`${name} is not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UsageError(`${name} is an http(s) URL`);
  }
  return value;
}

export function blobsOf(env: NodeEnv): NodeHostConfig["blobs"] {
  const bucket = optional(env, "KIWI_S3_BUCKET");
  if (bucket === undefined) {
    return { kind: "fs" };
  }
  const prefix = optional(env, "KIWI_S3_PREFIX");
  return {
    kind: "s3",
    endpoint: httpUrl(env, "KIWI_S3_ENDPOINT"),
    bucket,
    region: optional(env, "KIWI_S3_REGION") ?? "auto",
    accessKeyId: required(env, "KIWI_S3_ACCESS_KEY_ID"),
    secretAccessKey: required(env, "KIWI_S3_SECRET_ACCESS_KEY"),
    ...(prefix === undefined ? {} : { prefix }),
  };
}

/** The OpenAI-compatible embedding endpoint, or `undefined` for lexical answers only. */
export function embedderOf(
  env: NodeEnv,
): (OpenAIEmbeddingOptions & { readonly dimensions: number }) | undefined {
  if (optional(env, "KIWI_EMBED_URL") === undefined) {
    return undefined;
  }
  const dimensions = Number(required(env, "KIWI_EMBED_DIMENSIONS"));
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0 || dimensions > 8192) {
    throw new UsageError("KIWI_EMBED_DIMENSIONS is the vector length, 1 to 8192");
  }
  const queryPrefix = optional(env, "KIWI_EMBED_QUERY_PREFIX");
  const documentPrefix = optional(env, "KIWI_EMBED_DOCUMENT_PREFIX");
  return {
    baseUrl: httpUrl(env, "KIWI_EMBED_URL"),
    model: required(env, "KIWI_EMBED_MODEL"),
    apiKey: optional(env, "KIWI_EMBED_API_KEY") ?? null,
    dimensions,
    ...(queryPrefix === undefined ? {} : { queryPrefix }),
    ...(documentPrefix === undefined ? {} : { documentPrefix }),
  };
}

/** The rerank endpoint, or `undefined` for none. */
export function rerankerOf(env: NodeEnv): OpenAICompatibleOptions | undefined {
  if (optional(env, "KIWI_RERANK_URL") === undefined) {
    return undefined;
  }
  return {
    baseUrl: httpUrl(env, "KIWI_RERANK_URL"),
    model: required(env, "KIWI_RERANK_MODEL"),
    apiKey: optional(env, "KIWI_RERANK_API_KEY") ?? null,
  };
}

/**
 * Hosts outbound requests may reach although they are not public: the ones the operator
 * lists, and the endpoints the operator configured (S3, the collector, the AI endpoints).
 */
export function internalHosts(env: NodeEnv): string[] {
  const hosts = (env.KIWI_INTERNAL_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
  for (const name of [
    "KIWI_S3_ENDPOINT",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "KIWI_EMBED_URL",
    "KIWI_RERANK_URL",
  ]) {
    const url = optional(env, name);
    if (url !== undefined) {
      hosts.push(new URL(url).hostname);
    }
  }
  return hosts;
}

/** The environment with the Connect key read from the data directory when it is not set. */
export function withConnectKey(env: NodeEnv, dataDir: string): NodeEnv {
  if (optional(env, "KIWI_CONNECT_KEY") !== undefined) {
    return env;
  }
  let key: string;
  try {
    key = readFileSync(join(dataDir, CONNECT_KEY_FILE), "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return env;
    }
    throw error;
  }
  return key === "" ? env : { ...env, KIWI_CONNECT_KEY: key };
}

async function loadComponents(env: NodeEnv): Promise<NodeComponents> {
  const specifier = optional(env, "KIWI_COMPONENTS");
  if (specifier === undefined) {
    const { default: components } = await import("./main.js");
    return components();
  }
  const target =
    specifier.startsWith(".") || isAbsolute(specifier)
      ? pathToFileURL(resolve(specifier)).href
      : specifier;
  const module = (await import(target)) as { default?: unknown };
  if (typeof module.default !== "function") {
    throw new UsageError(`${specifier} has no default export (env) => components`);
  }
  return (module.default as (env: NodeEnv) => NodeComponents | Promise<NodeComponents>)(env);
}

export interface RunningNode {
  /** Resolves when the process should exit (stdin closed, or a signal). */
  readonly done: Promise<void>;
}

/**
 * Runs a deployment from command-line arguments and an environment: serves HTTP (or one
 * stdio session) until SIGTERM, SIGINT or the end of stdin, then stops cleanly. Progress goes
 * to standard error.
 */
export async function runKiwiNode(argv: readonly string[], baseEnv: NodeEnv): Promise<RunningNode> {
  let values: {
    port?: string;
    host?: string;
    stdio?: boolean;
    principal?: string;
    client?: string;
  };
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        port: { type: "string", default: "8787" },
        host: { type: "string", default: "127.0.0.1" },
        stdio: { type: "boolean", default: false },
        principal: { type: "string" },
        client: { type: "string", default: "cli" },
      },
      strict: true,
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const dataDir = required(baseEnv, "KIWI_DATA_DIR");
  const env = withConnectKey(baseEnv, dataDir);
  if (values.stdio === true && values.principal === undefined) {
    throw new UsageError("--stdio needs --principal <id>");
  }
  useStrictlyPublicFetch(internalHosts(env));
  // The server (and the OAuth library in it) loads once outbound fetch is strictly public.
  const { KiwiNode } = await import("./serve.js");
  const embedder = embedderOf(env);
  const reranker = rerankerOf(env);
  const options: KiwiNodeOptions = {
    env,
    dataDir,
    blobs: blobsOf(env),
    components: await loadComponents(env),
    ...(embedder === undefined ? {} : { embedder }),
    ...(reranker === undefined ? {} : { reranker }),
  };
  const node = await KiwiNode.create(options);
  node.run();
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolveDone) => {
    finish = resolveDone;
  });
  const stop = async (): Promise<void> => {
    await node.stop();
    finish();
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  if (values.stdio === true && values.principal !== undefined) {
    node.serveStdio(values.principal, values.client ?? "cli");
    process.stdin.once("end", () => void stop());
    return { done };
  }
  const port = Number(values.port);
  const host = values.host ?? "127.0.0.1";
  const listening = await node.listen(Number.isInteger(port) ? port : 8787, host);
  process.stderr.write(`kiwi listening on ${host}:${listening.port} as ${node.config.origin}\n`);
  return { done };
}
