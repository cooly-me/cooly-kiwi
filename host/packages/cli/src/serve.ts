import { resolve } from "node:path";
import { UsageError } from "./deployment.js";
import { parseEnvFile } from "./envfile.js";
import type { Io } from "./io.js";

export const SERVE_HELP = `kiwi serve: run a Kiwi deployment on Node, in this process

  kiwi serve [--env-file <path>] [--port 8787] [--host 127.0.0.1]
  kiwi serve [--env-file <path>] --stdio --principal <id> [--client cli]
  kiwi serve --stdio --corpus <dir> --principal <id>

Serves HTTP behind your TLS proxy, or one person's MCP session over stdio. The deployment
is configured by the environment; --env-file adds the variables of a file (those already in
the environment win). docs/configuration.md lists every variable.

--corpus <dir> serves a local Git repository with no GitHub and no other configuration: its
checked-out commit is built on start and again whenever it changes, with its data in
<dir>/.kiwi/build/serve. Proposals, PR checks and GitHub sign-in are off.`;

/** What `kiwi serve` runs: the Node adapter's entry, given its arguments and environment. */
export type NodeRunner = (
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
) => Promise<{ readonly done: Promise<void> }>;

/** Splits `--env-file <path>` (or `--env-file=<path>`) from the server's own arguments. */
function envFileArg(args: readonly string[]): { envFile: string | null; rest: string[] } {
  const rest: string[] = [];
  let envFile: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--env-file") {
      const value = args[i + 1];
      if (value === undefined) throw new UsageError("--env-file needs a path");
      envFile = value;
      i += 1;
    } else if (arg.startsWith("--env-file=")) {
      envFile = arg.slice("--env-file=".length);
    } else {
      rest.push(arg);
    }
  }
  return { envFile, rest };
}

export async function serve(io: Io, args: readonly string[], run: NodeRunner): Promise<number> {
  const { envFile, rest } = envFileArg(args);
  let env = io.env;
  if (envFile !== null) {
    const path = resolve(io.cwd, envFile);
    const text = await io.readFile(path);
    if (text === null) throw new UsageError(`${path} does not exist`);
    env = { ...parseEnvFile(text), ...io.env };
  }
  const running = await run(rest, env);
  await running.done;
  return 0;
}
