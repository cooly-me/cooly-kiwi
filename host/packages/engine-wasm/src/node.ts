import { readFile } from "node:fs/promises";

/**
 * The build module on Node: compiled from the package's `wasm/kiwi_build.wasm` (built by
 * `pnpm --filter @kiwi/engine-wasm build`). On Workers the module is imported as a
 * precompiled module instead (`import module from "@kiwi/engine-wasm/kiwi_build.wasm"`).
 */
export async function loadBuildModule(): Promise<WebAssembly.Module> {
  const url = new URL("../wasm/kiwi_build.wasm", import.meta.url);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await readFile(url));
  } catch {
    throw new Error(
      `the build module is missing at ${url.pathname}: run pnpm --filter @kiwi/engine-wasm build`,
    );
  }
  return WebAssembly.compile(bytes);
}
