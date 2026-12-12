import { errorMessage } from "@kiwi/ports";
import { EX_CONFIG, runKiwiNode } from "./cli.js";

/**
 * `kiwi-node.mjs`: a self-hosted deployment in one process, configured by its environment
 * (src/cli.ts lists the variables).
 *
 *     KIWI_ORIGIN=https://kiwi.example.com KIWI_DATA_DIR=/var/lib/kiwi \
 *     node kiwi-node.mjs [--port 8787] [--host 0.0.0.0]
 *     node kiwi-node.mjs --stdio --principal alice [--client cli]
 *     node kiwi-node.mjs --stdio --principal alice --corpus ./my-kb   # a local repository
 */
runKiwiNode(process.argv.slice(2), process.env)
  .then((running) => running.done)
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    process.stderr.write(`kiwi-node: ${errorMessage(error)}\n`);
    // A configuration it cannot run with is not retried by systemd (RestartPreventExitStatus).
    const config =
      error instanceof Error && /^(UsageError|ConfigError|LocalSourceError)$/.test(error.name);
    process.exit(config ? EX_CONFIG : 1);
  });
