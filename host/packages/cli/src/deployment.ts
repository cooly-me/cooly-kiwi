import { join, resolve } from "node:path";
import { parseEnvFile, withEntries } from "./envfile.js";
import type { Io, Owner, RunResult } from "./io.js";
import { readVars, withVars } from "./jsonc.js";

/**
 * Where a deployment's configuration lives. On Cloudflare: the Worker's configuration file
 * in the person's copy of the repository (its `vars`), and the Worker's secrets through
 * wrangler. On Node: the environment file the process reads (`kiwi serve --env-file`,
 * systemd's `EnvironmentFile=` or `docker run --env-file`) for variables, and one file per
 * secret under `<data dir>/secrets/`, owned by the user that owns the data directory.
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

/** The directory, under a Node deployment's data directory, of its secret files. */
export const SECRETS_DIR = "secrets";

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

/**
 * Who the secret files of a Node deployment must belong to: the owner of its data directory,
 * the user Kiwi runs as. `undefined` when this process is that user; as root, that owner; as
 * anyone else, a usage error, since Kiwi could not read what this process writes.
 */
export async function secretsOwner(io: Io, dataDir: string): Promise<Owner | undefined> {
  const owner = await io.ownerOf(dataDir);
  if (owner === null) {
    throw new UsageError(
      `${dataDir} does not exist yet: start Kiwi once so it creates its data directory, or create it owned by the user Kiwi runs as`,
    );
  }
  const uid = io.uid();
  if (uid === null || uid === owner.uid) {
    return undefined;
  }
  if (uid === 0) {
    return owner;
  }
  throw new UsageError(
    `${dataDir} belongs to uid ${owner.uid}: run this as that user, or with sudo, so Kiwi can read what it writes`,
  );
}

/** The path of a Node deployment's secret file. */
export function secretPath(dataDir: string, name: string): string {
  return join(dataDir, SECRETS_DIR, name);
}

/**
 * Sets one secret: on the Worker through wrangler, or as a file under the Node deployment's
 * data directory (verbatim, mode 600, owned by the user Kiwi runs as).
 */
export async function setSecret(
  io: Io,
  target: Target,
  name: string,
  value: string,
  dataDir: string | null,
): Promise<void> {
  if (target.kind === "cloudflare") {
    await wrangler(io, target, ["secret", "put", name], value);
    return;
  }
  if (dataDir === null) {
    throw new UsageError("name the data directory: --data-dir <dir>, or KIWI_DATA_DIR in the file");
  }
  await io.writePrivateFile(secretPath(dataDir, name), value, await secretsOwner(io, dataDir));
}

/** A Node deployment's data directory, from `--data-dir` or the environment file. */
export function dataDirOrNull(io: Io, target: Target, option: string | undefined): string | null {
  if (target.kind !== "node") return null;
  const dir = option ?? target.vars.KIWI_DATA_DIR;
  return dir === undefined || dir === "" ? null : resolve(io.cwd, dir);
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
