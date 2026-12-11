// Bundles the Node entry (`src/bin.ts`) into one ES module Node runs as is:
// `node dist/kiwi-node.mjs`. `cloudflare:workers`, which the OAuth library imports, maps to
// the server's stand-in.
import { build } from "esbuild";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const BUNDLE_OPTIONS = Object.freeze({
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  alias: Object.freeze({ "cloudflare:workers": "@kiwi/server/workers-shim" }),
  banner: Object.freeze({
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  }),
  logLevel: "warning",
});

export function bundle(entry, outfile) {
  return build({ ...BUNDLE_OPTIONS, entryPoints: [entry], outfile });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await bundle("src/bin.ts", "dist/kiwi-node.mjs");
}
