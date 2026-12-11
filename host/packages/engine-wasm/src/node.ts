import { readFile } from "node:fs/promises";

interface WasmCompiler {
  compile(bytes: Uint8Array<ArrayBuffer>): Promise<WebAssembly.Module>;
}

async function load(name: "kiwi_build" | "kiwi_query"): Promise<WebAssembly.Module> {
  const url = new URL(`../wasm/${name}.wasm`, import.meta.url);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await readFile(url));
  } catch {
    throw new Error(
      `the ${name} module is missing at ${url.pathname}: run pnpm --filter @kiwi/engine-wasm build`,
    );
  }
  // Node's globals hold WebAssembly; a project typed for Node alone declares only its types.
  const runtime = (globalThis as unknown as { WebAssembly: WasmCompiler }).WebAssembly;
  return runtime.compile(bytes);
}

/**
 * The build module on Node: compiled from the package's `wasm/kiwi_build.wasm` (built by
 * `pnpm --filter @kiwi/engine-wasm build`). On Workers the module is imported as a
 * precompiled module instead (`import module from "@kiwi/engine-wasm/kiwi_build.wasm"`).
 */
export function loadBuildModule(): Promise<WebAssembly.Module> {
  return load("kiwi_build");
}

/** The query module on Node (`wasm/kiwi_query.wasm`): the one shards and queries load. */
export function loadQueryModule(): Promise<WebAssembly.Module> {
  return load("kiwi_query");
}
