import { CONNECT_HELP, connect } from "./connect.js";
import type { Io } from "./io.js";
import { SECRET_HELP, secret } from "./secret.js";
import { SERVE_HELP, serve, type NodeRunner } from "./serve.js";
import { TOKEN_HELP, token } from "./token.js";
import { RELEASE_TARBALL, UPGRADE_HELP, upgrade } from "./upgrade.js";

export const HELP = `kiwi: operate a Kiwi deployment

Run it as npx ${RELEASE_TARBALL} <command>
(pnpm kiwi <command> in a clone); kiwi below means that command.

  kiwi connect             register the deployment with Kiwi Connect (GitHub device flow)
  kiwi token create|list|revoke   agents' Kiwi tokens, as an admin
  kiwi secret set <NAME>   set a secret .kiwi/kiwi.toml names (KIWI_USER_…)
  kiwi serve               run the deployment on Node (HTTP, or --stdio)
  kiwi upgrade             merge a newer release into your copy of the repository

kiwi <command> --help explains one. Authoring (check, lint, build) is the native kiwi CLI
each release also attaches (crates/kiwi-cli).`;

const COMMANDS = Object.freeze({
  connect: CONNECT_HELP,
  token: TOKEN_HELP,
  secret: SECRET_HELP,
  serve: SERVE_HELP,
  upgrade: UPGRADE_HELP,
});

/** Exit codes: 0 done, 1 failed, 2 a usage error. */
export async function runCli(
  io: Io,
  argv: readonly string[],
  options: { readonly version: string; readonly runNode: NodeRunner },
): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    io.out(HELP);
    return command === undefined ? 2 : 0;
  }
  if (command === "--version" || command === "-v") {
    io.out(options.version);
    return 0;
  }
  if (!(command in COMMANDS)) {
    io.err(`kiwi: no command ${command}\n\n${HELP}`);
    return 2;
  }
  if (args.includes("--help") || args.includes("-h")) {
    io.out(COMMANDS[command as keyof typeof COMMANDS]);
    return 0;
  }
  try {
    switch (command as keyof typeof COMMANDS) {
      case "connect":
        return await connect(io, args);
      case "token":
        return await token(io, args);
      case "secret":
        return await secret(io, args);
      case "serve":
        return await serve(io, args, options.runNode);
      case "upgrade":
        return await upgrade(io, args);
    }
  } catch (error) {
    const usage = error instanceof Error && error.name === "UsageError";
    io.err(`kiwi ${command}: ${error instanceof Error ? error.message : String(error)}`);
    return usage ? 2 : 1;
  }
}
