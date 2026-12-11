import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { errorMessage } from "@kiwi/ports";
import type { NodeHostConfig } from "./index.js";
import { useStrictlyPublicFetch } from "./public-fetch.js";
import type { KiwiNodeOptions, NodeComponents } from "./serve.js";

/**
 * `kiwi-node`: a self-hosted deployment in one process.
 *
 *     KIWI_ORIGIN=https://kiwi.example.com KIWI_DATA_DIR=/var/lib/kiwi \
 *     KIWI_COMPONENTS=@kiwi/adapter-node/main node kiwi-node.mjs [--port 8787] [--host 0.0.0.0]
 *     node kiwi-node.mjs --stdio --principal alice [--client cli]
 *
 * | Variable | Meaning |
 * | --- | --- |
 * | `KIWI_DATA_DIR` | where the SQLite files and (by default) the blobs live |
 * | `KIWI_COMPONENTS` | the module whose default export is `(env) => components`: `@kiwi/adapter-node/main` binds the engine's wasm build module |
 * | `KIWI_S3_ENDPOINT`, `KIWI_S3_BUCKET`, `KIWI_S3_REGION`, `KIWI_S3_PREFIX` | an S3 bucket instead of the filesystem |
 * | `KIWI_S3_ACCESS_KEY_ID`, `KIWI_S3_SECRET_ACCESS_KEY` | its credentials |
 * | `KIWI_INTERNAL_HOSTS` | hosts on the private network outbound requests may reach (comma-separated) |
 * | `OTEL_EXPORTER_OTLP_ENDPOINT` | the deployment's own OpenTelemetry collector |
 *
 * Plus the deployment's variables and secrets (`KIWI_ORIGIN`, `KIWI_CORPUS_NAME`, `KIWI_FORGE`, …).
 */

type Env = Readonly<Record<string, string | undefined>>;

class UsageError extends Error {
  override readonly name = "UsageError";
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new UsageError(`${name} is required`);
  }
  return value;
}

function blobsOf(env: Env): NodeHostConfig["blobs"] {
  if (env.KIWI_S3_BUCKET === undefined) {
    return { kind: "fs" };
  }
  return {
    kind: "s3",
    endpoint: required(env, "KIWI_S3_ENDPOINT"),
    bucket: env.KIWI_S3_BUCKET,
    region: env.KIWI_S3_REGION ?? "auto",
    accessKeyId: required(env, "KIWI_S3_ACCESS_KEY_ID"),
    secretAccessKey: required(env, "KIWI_S3_SECRET_ACCESS_KEY"),
    ...(env.KIWI_S3_PREFIX === undefined ? {} : { prefix: env.KIWI_S3_PREFIX }),
  };
}

/** Hosts outbound requests may reach although they are not public: the operator's services. */
function internalHosts(env: Env): string[] {
  const hosts = (env.KIWI_INTERNAL_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
  for (const url of [env.KIWI_S3_ENDPOINT, env.OTEL_EXPORTER_OTLP_ENDPOINT]) {
    if (url !== undefined && url !== "") {
      hosts.push(new URL(url).hostname);
    }
  }
  return hosts;
}

async function loadComponents(env: Env): Promise<NodeComponents> {
  const specifier = required(env, "KIWI_COMPONENTS");
  const target =
    specifier.startsWith(".") || isAbsolute(specifier)
      ? pathToFileURL(resolve(specifier)).href
      : specifier;
  const module = (await import(target)) as { default?: unknown };
  if (typeof module.default !== "function") {
    throw new UsageError(`${specifier} has no default export (env) => components`);
  }
  return (module.default as (env: Env) => NodeComponents | Promise<NodeComponents>)(env);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "8787" },
      host: { type: "string", default: "127.0.0.1" },
      stdio: { type: "boolean", default: false },
      principal: { type: "string" },
      client: { type: "string", default: "cli" },
    },
  });
  const env: Env = process.env;
  useStrictlyPublicFetch(internalHosts(env));
  // The server (and the OAuth library in it) loads once outbound fetch is strictly public.
  const { KiwiNode } = await import("./serve.js");
  const options: KiwiNodeOptions = {
    env,
    dataDir: required(env, "KIWI_DATA_DIR"),
    blobs: blobsOf(env),
    components: await loadComponents(env),
  };
  const node = await KiwiNode.create(options);
  node.run();
  const stop = async (): Promise<void> => {
    await node.stop();
    process.exit(0);
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  if (values.stdio) {
    if (values.principal === undefined) {
      throw new UsageError("--stdio needs --principal <id>");
    }
    node.serveStdio(values.principal, values.client);
    process.stdin.once("end", () => void stop());
    return;
  }
  const port = Number(values.port);
  const listening = await node.listen(Number.isInteger(port) ? port : 8787, values.host);
  process.stderr.write(
    `kiwi listening on ${values.host}:${listening.port} as ${node.config.origin}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`kiwi-node: ${errorMessage(error)}\n`);
  process.exit(1);
});
