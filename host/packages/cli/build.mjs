// Bundles the operator CLI (`src/bin.ts`) into one executable ES module, `dist/kiwi.mjs`,
// with everything it runs inside (Kiwi Connect's client, the Node server for `kiwi serve`)
// and the engine's wasm modules beside it in `wasm/`, so the published package has no
// dependencies. The Node adapter's bundle options apply (`cloudflare:workers` maps to the
// server's stand-in).
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { BUNDLE_OPTIONS, bundle } from "../adapter-node/build.mjs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export function bundleCli(outfile) {
  return bundle(fileURLToPath(new URL("./src/bin.ts", import.meta.url)), outfile, {
    banner: { js: `#!/usr/bin/env node\n${BUNDLE_OPTIONS.banner.js}` },
    define: { KIWI_CLI_VERSION: JSON.stringify(version) },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await bundleCli(fileURLToPath(new URL("./dist/kiwi.mjs", import.meta.url)));
}
