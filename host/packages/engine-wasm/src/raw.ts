import { kiwiBuildBindings } from "../wasm/kiwi_build.js";

/** The block reader the module calls synchronously: segment id (hex), offset, length. */
export type RawBlockReader = (segment: string, offset: number, length: number) => Uint8Array;

/** What `assemble`, `backfill` and `merge` return. */
export interface RawOutput {
  readonly segment: Uint8Array | null;
  readonly manifest: Uint8Array | null;
  readonly json: string;
}

/**
 * The build module's calls as wasm-bindgen exports them (`crates/kiwi-wasm`): bytes are
 * `Uint8Array`s, structured inputs and outputs JSON strings. A call that fails throws an
 * `Error` with the engine's message.
 */
export interface RawBuildModule {
  revision(): string;
  manifest_summary(manifest: Uint8Array): string;
  embedder_classes(manifest: Uint8Array, embedder: string): string;
  compile_key(input: string): string;
  plan(previous: Uint8Array | null, input: string): string;
  compile(path: string, bytes: Uint8Array, defaults: string, kiwiToml: string | null): Uint8Array;
  passages(doc: Uint8Array, governance: string, embedder: string): string;
  kept_passages(
    manifest: Uint8Array,
    paths: string,
    embedder: string,
    readBlock: RawBlockReader,
  ): string;
  assemble(
    request: string,
    previous: Uint8Array | null,
    docs: Uint8Array[],
    vectors: Uint8Array,
    readBlock: RawBlockReader,
  ): RawOutput;
  backfill(
    manifest: Uint8Array,
    embedder: string,
    vectors: Uint8Array,
    readBlock: RawBlockReader,
  ): RawOutput;
  merge(manifest: Uint8Array, readBlock: RawBlockReader): RawOutput;
  governance_info(files: string): string;
  governance_view(files: string, identity: string): string;
  manifest_info(manifest: Uint8Array): string;
  doc_facts(doc: Uint8Array): string;
  policy_tests(files: string): string;
  propose_targets(manifest: Uint8Array, request: string, readBlock: RawBlockReader): string;
  propose(manifest: Uint8Array, request: string, readBlock: RawBlockReader): string;
  claims(manifest: Uint8Array | null, docs: Uint8Array[], readBlock: RawBlockReader): string;
  atom_lines(manifest: Uint8Array, ids: string, readBlock: RawBlockReader): string;
}

const CALLS = Object.freeze([
  "revision",
  "manifest_summary",
  "embedder_classes",
  "compile_key",
  "plan",
  "compile",
  "passages",
  "kept_passages",
  "assemble",
  "backfill",
  "merge",
  "governance_info",
  "governance_view",
  "manifest_info",
  "doc_facts",
  "policy_tests",
  "propose_targets",
  "propose",
  "claims",
  "atom_lines",
] as const satisfies readonly (keyof RawBuildModule)[]);

/** The module's calls were not what this binding expects (a stale build of the module). */
export class ModuleMismatchError extends Error {
  override readonly name = "ModuleMismatchError";
}

/**
 * Instantiates the build module: its own instance and memory, nothing shared with any other
 * instance. Checks that it exports every call this binding makes.
 */
export function instantiateBuildModule(module: WebAssembly.Module): RawBuildModule {
  const bindings = kiwiBuildBindings(module);
  // wasm-bindgen's no-modules bindings are its init function with the calls attached.
  if ((typeof bindings !== "object" && typeof bindings !== "function") || bindings === null) {
    throw new ModuleMismatchError("the build module's bindings are not an object");
  }
  const record = bindings as Record<string, unknown>;
  const missing = CALLS.filter((call) => typeof record[call] !== "function");
  if (missing.length > 0) {
    throw new ModuleMismatchError(
      `the build module lacks ${missing.join(", ")}: rebuild it (pnpm --filter @kiwi/engine-wasm build)`,
    );
  }
  return bindings as RawBuildModule;
}
