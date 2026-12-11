import { kiwiBuildBindings } from "../wasm/kiwi_build.js";
import { kiwiQueryBindings } from "../wasm/kiwi_query.js";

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

/** A decoded manifest of the query side (`Snapshot`). */
export interface RawSnapshot {
  readonly id: string;
  readonly commit: string;
  free(): void;
}

/** One shard's engine (`ShardEngine`). */
export interface RawShardEngine {
  query(op: string, request: Uint8Array): Uint8Array;
  setMemtable(rows: RawMemtableRow[]): void;
  applyMemtable(rows: RawMemtableRow[], removed: string[]): void;
  setDenseCap(cap: number): void;
  bytesRead(): number;
  free(): void;
}

/** A memtable row as `setMemtable` takes it. */
export interface RawMemtableRow {
  readonly path: string;
  readonly version: number;
  readonly deleted: boolean;
  readonly body?: Uint8Array;
  readonly vector?: Uint8Array;
}

/** A stepped query (`QueryRun`). */
export interface RawQueryRun {
  setSnapshot(index: number, snapshot: RawSnapshot): void;
  setPinned(snapshot: RawSnapshot): void;
  /** Each reply is the call's bytes, or a string saying why it failed. */
  reply(replies: (Uint8Array | string)[]): void;
  step(): string;
  free(): void;
}

/**
 * The query side's calls (`crates/kiwi-wasm`), which every module exports: the query module
 * holds only these, the build module these and the build calls.
 */
export interface RawQueryModule {
  revision(): string;
  view(manifest: Uint8Array, identity: string, governance?: Uint8Array): string;
  embedder_classes(manifest: Uint8Array, embedder: string, governance?: Uint8Array): string;
  manifest_summary(manifest: Uint8Array): string;
  Snapshot: new (manifest: Uint8Array) => RawSnapshot;
  ShardEngine: new (
    snapshot: RawSnapshot,
    segments: string[],
    readBlock: RawBlockReader,
  ) => RawShardEngine;
  QueryRun: new (input: string) => RawQueryRun;
  /** The instance's exports, once it is initialised: its memory among them. */
  initSync(): { readonly memory: { readonly buffer: ArrayBuffer } };
}

const QUERY_CALLS = Object.freeze([
  "revision",
  "view",
  "embedder_classes",
  "manifest_summary",
  "Snapshot",
  "ShardEngine",
  "QueryRun",
  "initSync",
] as const satisfies readonly (keyof RawQueryModule)[]);

/**
 * Instantiates the query side of a module: the query module, or the build module (which
 * exports the query calls too). Its own instance and memory, nothing shared.
 */
export function instantiateQueryModule(
  module: WebAssembly.Module,
  kind: "query" | "build" = "query",
): RawQueryModule {
  const bindings = kind === "query" ? kiwiQueryBindings(module) : kiwiBuildBindings(module);
  if ((typeof bindings !== "object" && typeof bindings !== "function") || bindings === null) {
    throw new ModuleMismatchError(`the ${kind} module's bindings are not an object`);
  }
  const record = bindings as Record<string, unknown>;
  const missing = QUERY_CALLS.filter((call) => typeof record[call] !== "function");
  if (missing.length > 0) {
    throw new ModuleMismatchError(
      `the ${kind} module lacks ${missing.join(", ")}: rebuild it (pnpm --filter @kiwi/engine-wasm build)`,
    );
  }
  return bindings as RawQueryModule;
}
