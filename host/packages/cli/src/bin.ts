import { processIo } from "./io.js";
import { runCli } from "./main.js";

/** The version the bundle was built at (`build.mjs` defines it). */
declare const KIWI_CLI_VERSION: string;

/** `kiwi`: the operator CLI, the `cooly-kiwi` package each release attaches (`RELEASE_TARBALL`). */
runCli(processIo(), process.argv.slice(2), {
  version: KIWI_CLI_VERSION,
  runNode: async (argv, env) => {
    const { runKiwiNode } = await import("@kiwi/adapter-node/cli");
    return runKiwiNode(argv, env);
  },
}).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`kiwi: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
