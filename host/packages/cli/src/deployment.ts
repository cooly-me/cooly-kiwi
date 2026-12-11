import { join, resolve } from "node:path";
import { parseEnvFile, withEntries } from "./envfile.js";
import type { Io, RunResult } from "./io.js";
import { readVars, withVars } from "./jsonc.js";

/**
 * Where a deployment's configuration lives. On Cloudflare: the Worker's configuration file
 * in the person's copy of the repository (its `vars`), and the Worker's secrets through
 * wrangler. On Node: the environment file the process reads (`kiwi serve --env-file`, or
 * systemd's `EnvironmentFile=`), with the Connect key in the data directory.
 */
export type Target =
  | {
      readonly kind: "cloudflare";
      readonly config: string;
      readonly vars: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "node";
      readonly envFile: string;
      readonly vars: Readonly<Record<string, string>>;
    };

export interface TargetOptions {
  readonly platform?: string | undefined;
  readonly config?: string | undefined;
  readonly envFile?: string | undefined;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

const CONFIG_FILES = Object.freeze(["wrangler.jsonc", "wrangler.json"]);

/** The file, under the data directory, that holds a Node deployment's Connect key. */
export const NODE_KEY_FILE = "connect-key.jwk";

async function cloudflare(io: Io, config: string): Promise<Target> {
  const text = await io.readFile(config);
  if (text === null) {
    throw new UsageError(`${config} does not exist`);
  }
  return { kind: "cloudflare", config, vars: readVars(text) };
}

async function node(io: Io, envFile: string): Promise<Target> {
  const text = await io.readFile(envFile);
  return { kind: "node", envFile, vars: text === null ? {} : parseEnvFile(text) };
}

/**
 * The deployment the command acts on: `--platform cloudflare` (the configuration file named
 * by `--config`, or `wrangler.jsonc` here) or `--platform node` (`--env-file`). Without
 * `--platform`, an `--env-file` means Node and a Worker configuration here means Cloudflare.
 */
export async function resolveTarget(io: Io, options: TargetOptions): Promise<Target> {
  const platform = options.platform;
  if (platform !== undefined && platform !== "cloudflare" && platform !== "node") {
    throw new UsageError(`--platform is cloudflare or node, not ${platform}`);
  }
  if (platform === "node" || (platform === undefined && options.envFile !== undefined)) {
    if (options.envFile === undefined) {
      throw new UsageError("--platform node needs --env-file <path>");
    }
    return node(io, resolve(io.cwd, options.envFile));
  }
  if (options.config !== undefined) {
    return cloudflare(io, resolve(io.cwd, options.config));
  }
  for (const name of CONFIG_FILES) {
    const path = join(io.cwd, name);
    if ((await io.readFile(path)) !== null) {
      return cloudflare(io, path);
    }
  }
  throw new UsageError(
    platform === "cloudflare"
      ? "no wrangler.jsonc here: run in your copy of the repository, or pass --config <path>"
      : "run in your copy of the repository (it has wrangler.jsonc), or pass --env-file <path> for Node",
  );
}

/** Runs wrangler with the target's configuration; fails with wrangler's own message. */
export async function wrangler(
  io: Io,
  target: Extract<Target, { kind: "cloudflare" }>,
  args: readonly string[],
  input?: string,
): Promise<RunResult> {
  const result = await io.run("npx", ["wrangler", ...args, "--config", target.config], {
    cwd: io.cwd,
    ...(input === undefined ? {} : { input }),
  });
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-5).join("\n");
    throw new Error(`wrangler ${args.slice(0, 2).join(" ")} failed:\n${detail}`);
  }
  return result;
}

/** Sets the deployment's variables: the Worker's `vars`, or lines of the environment file. */
export async function setVars(
  io: Io,
  target: Target,
  vars: Readonly<Record<string, string>>,
): Promise<void> {
  if (target.kind === "cloudflare") {
    const text = (await io.readFile(target.config)) ?? "";
    await io.writeFile(target.config, withVars(text, vars));
    return;
  }
  const text = (await io.readFile(target.envFile)) ?? "";
  await io.writePrivateFile(target.envFile, withEntries(text, vars));
}

/** Sets one secret: on the Worker through wrangler, or in the environment file. */
export async function setSecret(
  io: Io,
  target: Target,
  name: string,
  value: string,
): Promise<void> {
  if (target.kind === "cloudflare") {
    await wrangler(io, target, ["secret", "put", name], value);
    return;
  }
  const text = (await io.readFile(target.envFile)) ?? "";
  await io.writePrivateFile(target.envFile, withEntries(text, { [name]: value }));
}

/** A Node deployment's data directory, from `--data-dir` or the environment file. */
export function dataDirOf(
  io: Io,
  target: Extract<Target, { kind: "node" }>,
  option: string | undefined,
): string {
  const dir = option ?? target.vars.KIWI_DATA_DIR;
  if (dir === undefined || dir === "") {
    throw new UsageError("name the data directory: --data-dir <dir>, or KIWI_DATA_DIR in the file");
  }
  return resolve(io.cwd, dir);
}
