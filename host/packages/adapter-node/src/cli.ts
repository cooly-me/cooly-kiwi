import { readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { OpenAICompatibleOptions, OpenAIEmbeddingOptions } from "@kiwi/ports";
import type { NodeHostConfig } from "./index.js";
import { readSecretFile, SecretFileError } from "./platform.js";
import {
  endpointFetch,
  parseAllowedHost,
  useStrictlyPublicFetch,
  type AllowedHost,
} from "./public-fetch.js";
import type { KiwiNodeOptions, NodeComponents } from "./serve.js";

/**
 * A self-hosted deployment in one process, as `kiwi-node.mjs` and `kiwi serve` run it:
 *
 *     kiwi-node [--port 8787] [--host 127.0.0.1] [--corpus <dir>]
 *     kiwi-node --stdio --principal <id> [--client cli] [--corpus <dir>]
 *
 * `--corpus <dir>` (or `KIWI_SOURCE`) serves a local Git repository instead of one on GitHub:
 * its checked-out commit is built on start and again whenever it changes, with no forge, so
 * no proposals, PR checks or GitHub sign-in. The data directory then defaults to
 * `<dir>/.kiwi/build/serve` and the origin to `http://localhost:<port>`.
 *
 * Its configuration is the environment (docs/configuration.md lists every variable):
 *
 * | Variable | Meaning |
 * | --- | --- |
 * | `KIWI_DATA_DIR` | where the SQLite files and (by default) the blobs live (required) |
 * | `KIWI_COMPONENTS` | a module whose default export is `(env) => components`; by default the engine's wasm modules next to the entry |
 * | `KIWI_CONNECT_KEY`, `KIWI_CONNECT_KEY_NEXT` | the Connect key, and the one being registered |
 * | `KIWI_S3_ENDPOINT`, `KIWI_S3_BUCKET`, `KIWI_S3_REGION`, `KIWI_S3_PREFIX`, `KIWI_S3_ACCESS_KEY_ID`, `KIWI_S3_SECRET_ACCESS_KEY` | an S3 bucket instead of the filesystem |
 * | `KIWI_EMBEDDER`, `KIWI_RERANKER` | `off` (default) or `openai`: whether the endpoints below serve queries and builds |
 * | `KIWI_EMBED_URL`, `KIWI_EMBED_MODEL`, `KIWI_EMBED_DIMENSIONS`, `KIWI_EMBED_API_KEY`, `KIWI_EMBED_QUERY_PREFIX`, `KIWI_EMBED_DOCUMENT_PREFIX` | an OpenAI-compatible embedding endpoint |
 * | `KIWI_RERANK_URL`, `KIWI_RERANK_MODEL`, `KIWI_RERANK_API_KEY` | a rerank endpoint (`/rerank`, the shape vLLM, TEI and Jina serve) |
 * | `KIWI_INTERNAL_HOSTS` | `host[:port]`s on the private network every outbound request may reach (comma-separated; no port: 80 and 443) |
 * | `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | the deployment's own OpenTelemetry collector |
 *
 * Plus the deployment's variables and secrets (`KIWI_ORIGIN`, `KIWI_CORPUS_NAME`, `KIWI_FORGE`, …).
 * A secret the environment lacks is read from `<KIWI_DATA_DIR>/secrets/<NAME>`, where
 * `kiwi secret set` and `kiwi connect` write them.
 */

export type NodeEnv = Readonly<Record<string, string | undefined>>;

/**
 * The exit code of a configuration the process cannot run with (`EX_CONFIG`): the systemd
 * unit stops restarting on it (`RestartPreventExitStatus=78`) instead of looping.
 */
export const EX_CONFIG = 78;

export class UsageError extends Error {
  override readonly name = "UsageError";
}

/** Secrets read once at start (by the S3 client and the AI endpoints), not through the port. */
const STARTUP_SECRETS = Object.freeze([
  "KIWI_S3_SECRET_ACCESS_KEY",
  "KIWI_EMBED_API_KEY",
  "KIWI_RERANK_API_KEY",
]);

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
  const endpoint = httpUrl(env, "KIWI_S3_ENDPOINT");
  return {
    kind: "s3",
    endpoint,
    fetch: endpointFetch(endpoint),
    bucket,
    region: optional(env, "KIWI_S3_REGION") ?? "auto",
    accessKeyId: required(env, "KIWI_S3_ACCESS_KEY_ID"),
    secretAccessKey: required(env, "KIWI_S3_SECRET_ACCESS_KEY"),
    ...(prefix === undefined ? {} : { prefix }),
  };
}

/**
 * Whether the plugin `name` (`KIWI_EMBEDDER`, `KIWI_RERANKER`) is served: `off` by default,
 * `openai` through the endpoint `url` names. Models are opt-in, and an endpoint configured
 * while its plugin is off is refused rather than ignored.
 */
function modelChosen(env: NodeEnv, name: string, url: string): boolean {
  const value = optional(env, name) ?? "off";
  if (value === "openai") {
    if (optional(env, url) === undefined) {
      throw new UsageError(`${name}=openai needs ${url}`);
    }
    return true;
  }
  if (value !== "off") {
    throw new UsageError(
      value === "workers-ai"
        ? `${name} workers-ai is Cloudflare's; on Node use openai or off`
        : `${name} is off or openai`,
    );
  }
  if (optional(env, url) !== undefined) {
    throw new UsageError(`${url} is set while ${name} is off: set ${name}=openai to use it`);
  }
  return false;
}

/** The OpenAI-compatible embedding endpoint, or `undefined` for lexical answers only. */
export function embedderOf(
  env: NodeEnv,
): (OpenAIEmbeddingOptions & { readonly dimensions: number }) | undefined {
  if (!modelChosen(env, "KIWI_EMBEDDER", "KIWI_EMBED_URL")) {
    return undefined;
  }
  const dimensions = Number(required(env, "KIWI_EMBED_DIMENSIONS"));
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0 || dimensions > 8192) {
    throw new UsageError("KIWI_EMBED_DIMENSIONS is the vector length, 1 to 8192");
  }
  const queryPrefix = optional(env, "KIWI_EMBED_QUERY_PREFIX");
  const documentPrefix = optional(env, "KIWI_EMBED_DOCUMENT_PREFIX");
  const baseUrl = httpUrl(env, "KIWI_EMBED_URL");
  return {
    baseUrl,
    fetch: endpointFetch(baseUrl),
    model: required(env, "KIWI_EMBED_MODEL"),
    apiKey: optional(env, "KIWI_EMBED_API_KEY") ?? null,
    dimensions,
    ...(queryPrefix === undefined ? {} : { queryPrefix }),
    ...(documentPrefix === undefined ? {} : { documentPrefix }),
  };
}

/** The rerank endpoint, or `undefined` for none. */
export function rerankerOf(env: NodeEnv): OpenAICompatibleOptions | undefined {
  if (!modelChosen(env, "KIWI_RERANKER", "KIWI_RERANK_URL")) {
    return undefined;
  }
  const baseUrl = httpUrl(env, "KIWI_RERANK_URL");
  return {
    baseUrl,
    fetch: endpointFetch(baseUrl),
    model: required(env, "KIWI_RERANK_MODEL"),
    apiKey: optional(env, "KIWI_RERANK_API_KEY") ?? null,
  };
}

/**
 * The `host[:port]`s on the private network every outbound request may reach
 * (`KIWI_INTERNAL_HOSTS`). The endpoints configured for one client (S3, the AI endpoints)
 * are not here: only that client's own fetch reaches them.
 */
export function internalHosts(env: NodeEnv): AllowedHost[] {
  return (env.KIWI_INTERNAL_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      try {
        return parseAllowedHost(entry);
      } catch (error) {
        throw new UsageError(`KIWI_INTERNAL_HOSTS: ${(error as Error).message}`);
      }
    });
}

/**
 * Checks that every secret file is readable, so a file another user owns stops the process
 * at start with a message rather than failing a request later.
 */
export function checkSecretFiles(directory: string): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code === "EACCES" || code === "EPERM") {
      throw new UsageError(
        `${directory} is not readable by this process (uid ${process.getuid?.() ?? "?"}): give it to the user Kiwi runs as`,
      );
    }
    throw error;
  }
  for (const name of names.filter((entry) => /^[A-Z][A-Z0-9_]{0,63}$/.test(entry))) {
    try {
      readSecretFile(directory, name);
    } catch (error) {
      throw error instanceof SecretFileError ? new UsageError(error.message) : error;
    }
  }
}

/** The environment with the secrets read at start filled in from the secrets directory. */
export function withSecretFiles(env: NodeEnv, directory: string): NodeEnv {
  const filled: Record<string, string | undefined> = { ...env };
  for (const name of STARTUP_SECRETS) {
    if (optional(env, name) === undefined) {
      const value = readSecretFile(directory, name);
      if (value !== null) filled[name] = value;
    }
  }
  return filled;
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

/** A `--port`: a whole number from 0 (any free port) to 65535, in decimal. */
export function parsePort(value: string): number {
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65_535) {
    throw new UsageError(`--port ${value} is not a port (0 to 65535)`);
  }
  return Number(value);
}

/**
 * The environment of a deployment serving a local repository (`--corpus`, or `KIWI_SOURCE`):
 * the repository's absolute path, and the data directory and origin it defaults to; `null`
 * when the deployment serves GitHub.
 */
export function localSource(
  env: NodeEnv,
  corpus: string | undefined,
  port: number,
): { readonly path: string; readonly env: NodeEnv } | null {
  const named = corpus ?? optional(env, "KIWI_SOURCE");
  if (named === undefined) {
    return null;
  }
  if (corpus !== undefined && optional(env, "KIWI_SOURCE") !== undefined) {
    throw new UsageError("--corpus and KIWI_SOURCE both name a local repository: keep one");
  }
  const path = resolve(named);
  return {
    path,
    env: {
      ...env,
      KIWI_SOURCE: path,
      KIWI_DATA_DIR: optional(env, "KIWI_DATA_DIR") ?? join(path, ".kiwi", "build", "serve"),
      KIWI_ORIGIN: optional(env, "KIWI_ORIGIN") ?? `http://localhost:${port === 0 ? 8787 : port}`,
    },
  };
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
export async function runKiwiNode(argv: readonly string[], env0: NodeEnv): Promise<RunningNode> {
  let baseEnv = env0;
  let values: {
    port?: string;
    host?: string;
    stdio?: boolean;
    principal?: string;
    client?: string;
    corpus?: string;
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
        corpus: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const port = parsePort(values.port ?? "8787");
  const local = localSource(baseEnv, values.corpus, port);
  if (local !== null) {
    baseEnv = local.env;
  }
  const dataDir = required(baseEnv, "KIWI_DATA_DIR");
  const secretsDir = join(dataDir, "secrets");
  checkSecretFiles(secretsDir);
  const env = withSecretFiles(baseEnv, secretsDir);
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
    secretsDir,
    blobs: blobsOf(env),
    components: await loadComponents(env),
    ...(embedder === undefined ? {} : { embedder }),
    ...(reranker === undefined ? {} : { reranker }),
  };
  const node = await KiwiNode.create(options);
  if (local !== null) {
    process.stderr.write(
      `kiwi serves the commit checked out in ${local.path}, rebuilt when it changes. ` +
        "Without GitHub, proposals, PR checks and GitHub sign-in are off.\n",
    );
  }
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
  const host = values.host ?? "127.0.0.1";
  const listening = await node.listen(port, host);
  process.stderr.write(`kiwi listening on ${host}:${listening.port} as ${node.config.origin}\n`);
  return { done };
}
