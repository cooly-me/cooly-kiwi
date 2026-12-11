import { errorMessage } from "@kiwi/ports";
import { runKiwiNode } from "./cli.js";

/**
 * `kiwi-node.mjs`: a self-hosted deployment in one process, configured by its environment
 * (src/cli.ts lists the variables).
 *
 *     KIWI_ORIGIN=https://kiwi.example.com KIWI_DATA_DIR=/var/lib/kiwi \
 *     node kiwi-node.mjs [--port 8787] [--host 0.0.0.0]
 *     node kiwi-node.mjs --stdio --principal alice [--client cli]
 */
runKiwiNode(process.argv.slice(2), process.env)
  .then((running) => running.done)
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    process.stderr.write(`kiwi-node: ${errorMessage(error)}\n`);
    process.exit(1);
  });
