// Bundles the Node entry (`src/bin.ts`) into one ES module Node runs as is:
// `node dist/kiwi-node.mjs`, with the engine's wasm modules beside its directory
// (`wasm/kiwi_build.wasm`, `wasm/kiwi_query.wasm`), where the bundled engine loads them.
// `cloudflare:workers`, which the OAuth library imports, maps to the server's stand-in.
import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";

const WASM = fileURLToPath(new URL("../engine-wasm/wasm/", import.meta.url));
const MODULES = Object.freeze(["kiwi_build.wasm", "kiwi_query.wasm"]);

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

/**
 * Copies the engine's wasm modules to `wasm/` beside the bundle's directory, where the
 * bundled engine reads them (`new URL("../wasm/…", import.meta.url)`).
 */
export function copyWasm(outfile) {
  const target = join(dirname(outfile), "..", "wasm");
  mkdirSync(target, { recursive: true });
  for (const name of MODULES) {
    const source = join(WASM, name);
    if (!existsSync(source)) {
      throw new Error(
        `${source} is missing: run pnpm build (the released modules) or pnpm --filter @kiwi/engine-wasm build`,
      );
    }
    copyFileSync(source, join(target, name));
  }
}

export async function bundle(entry, outfile, options = {}) {
  await build({ ...BUNDLE_OPTIONS, ...options, entryPoints: [entry], outfile });
  copyWasm(outfile);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await bundle("src/bin.ts", "dist/kiwi-node.mjs");
}
