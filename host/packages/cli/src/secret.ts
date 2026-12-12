import { GOVERNANCE_SECRET_PATTERN, GOVERNANCE_SECRET_PREFIX, SECRET_NAME_MAX } from "@kiwi/ports";
import { parse } from "./args.js";
import { UsageError, dataDirOrNull, resolveTarget, secretPath, setSecret } from "./deployment.js";
import type { Io } from "./io.js";

/**
 * The deployment's own secrets this command may set besides governance's: an own GitHub
 * App's, and, on Node, the S3 bucket's and the AI endpoints' keys. `KIWI_CONNECT_KEY` is
 * `kiwi connect`'s alone, since it must match the key Connect registers.
 */
export const DEPLOYMENT_SECRETS = Object.freeze({
  both: Object.freeze([
    "KIWI_GITHUB_APP_KEY",
    "KIWI_GITHUB_CLIENT_SECRET",
    "KIWI_GITHUB_WEBHOOK_SECRET",
  ]),
  node: Object.freeze(["KIWI_S3_SECRET_ACCESS_KEY", "KIWI_EMBED_API_KEY", "KIWI_RERANK_API_KEY"]),
});

export const SECRET_HELP = `kiwi secret set <NAME>: set one of the deployment's secrets

Reads the value from standard input when it is piped, otherwise asks for it without echo,
and never prints it. On Cloudflare it becomes a Worker secret (through wrangler); on Node it
is written verbatim to <data dir>/secrets/<NAME>, mode 600, owned by the user that owns the
data directory (the user Kiwi runs as; run as that user or with sudo).

NAME is a secret .kiwi/kiwi.toml names (${GOVERNANCE_SECRET_PREFIX}…, at most ${SECRET_NAME_MAX}
characters), or one of your own GitHub App's (KIWI_GITHUB_APP_KEY, KIWI_GITHUB_CLIENT_SECRET,
KIWI_GITHUB_WEBHOOK_SECRET), and on Node KIWI_S3_SECRET_ACCESS_KEY, KIWI_EMBED_API_KEY or
KIWI_RERANK_API_KEY.

Options:
  --platform <name>   cloudflare or node (default: from --env-file or wrangler.jsonc)
  --config <path>     the Worker's configuration (default: wrangler.jsonc here)
  --env-file <path>   Node: the environment file the process reads
  --data-dir <dir>    Node: the data directory (default: KIWI_DATA_DIR in the file)`;

function allowed(name: string, platform: "cloudflare" | "node"): boolean {
  return (
    GOVERNANCE_SECRET_PATTERN.test(name) ||
    DEPLOYMENT_SECRETS.both.includes(name) ||
    (platform === "node" && DEPLOYMENT_SECRETS.node.includes(name))
  );
}

export async function secret(io: Io, args: readonly string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    platform: { type: "string" },
    config: { type: "string" },
    "env-file": { type: "string" },
    "data-dir": { type: "string" },
  });
  const [action, name, ...rest] = positionals;
  if (action !== "set" || name === undefined || rest.length > 0) {
    throw new UsageError("usage: kiwi secret set <NAME>");
  }
  const target = await resolveTarget(io, {
    platform: values.platform,
    config: values.config,
    envFile: values["env-file"],
  });
  if (name === "KIWI_CONNECT_KEY") {
    throw new UsageError("KIWI_CONNECT_KEY is set by kiwi connect, which registers it");
  }
  if (!allowed(name, target.kind)) {
    throw new UsageError(
      `${name} is not a secret this command sets: governance secrets are ${GOVERNANCE_SECRET_PREFIX} then A-Z, 0-9 or _, at most ${SECRET_NAME_MAX} characters`,
    );
  }
  const raw = io.interactive ? await io.askSecret(`${name}: `) : await io.readStdin();
  const value = raw.replace(/\r?\n$/, "");
  if (value === "") {
    throw new UsageError(`the value of ${name} is empty`);
  }
  const dataDir = dataDirOrNull(io, target, values["data-dir"]);
  await setSecret(io, target, name, value, dataDir);
  io.err(
    target.kind === "cloudflare" || dataDir === null
      ? `Set the Worker secret ${name}.`
      : `Wrote ${secretPath(dataDir, name)}; restart Kiwi to read it.`,
  );
  return 0;
}
