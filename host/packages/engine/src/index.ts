import type { JsonValue } from "@kiwi/ports";

/**
 * The Kiwi engine as the server sees it: the calls of the Rust engine (compiled to wasm)
 * that run outside a shard, with byte and JSON boundaries. Calls that read segments run in
 * the shard actor through the ports' `ShardEngine`; everything here is pure and synchronous,
 * and never does I/O. A binding to the wasm build implements this interface; the deterministic
 * fake in `@kiwi/engine/testing` implements it for tests.
 *
 * The server holds one engine per request (Cloudflare) or per process (Node); an engine keeps
 * no state between calls that a caller could observe.
 */
export interface KiwiEngine {
  /** The engine's compile revision; snapshots built by another revision are rebuilt. */
  readonly revision: string;
  /** What the server needs of a manifest without reading its segments. */
  manifestSummary(manifest: Uint8Array): ManifestSummary;
  /**
   * Parses and checks a snapshot's governance files (`.kiwi/kiwi.toml`,
   * `.kiwi/principals.yaml`, `.kiwi/policy.cedar`, `KIWIOWNERS`), by path. Fails with an
   * {@link EngineError} when a file is invalid; a snapshot is only published with valid ones.
   */
  governance(files: Readonly<Record<string, string>>): Governance;
  /**
   * The view of one identity under a governance: the classes it may read, as opaque bytes
   * the query calls take, with the labels they amount to. The view is the intersection of
   * the principal's rights (the Cedar policy), the client's grant (`principals.yaml`) and the
   * credential's label scopes.
   */
  view(governance: Governance, identity: EngineIdentity): View;
  readonly query: EngineQuery;
  readonly build: EngineBuild;
}

/** A failure the engine reports for bad input (an invalid file, a malformed request). */
export class EngineError extends Error {
  override readonly name = "EngineError";
}

// ---------------------------------------------------------------------------------------
// Manifests and governance.
// ---------------------------------------------------------------------------------------

export type SnapshotSource = "git" | "dir" | "records";

export interface ManifestSummary {
  /** The manifest's content id (hex). */
  readonly id: string;
  readonly source: SnapshotSource;
  /** The commit (or flush) the snapshot was built from. */
  readonly commit: string;
  readonly parent: string | null;
  /** Segment ids, in manifest order: what a shard hydrates before activating it. */
  readonly segments: readonly string[];
  /** The governance files' text by path. */
  readonly governanceFiles: Readonly<Record<string, string>>;
  /** Lint findings by severity. */
  readonly lint: { readonly errors: number; readonly warnings: number };
}

export type PrincipalKind = "person" | "agent";

/** One entry of `principals.yaml`. */
export interface DirectoryPrincipal {
  readonly id: string;
  readonly kind: PrincipalKind;
  readonly name: string | null;
  readonly groups: readonly string[];
  /** People only: whether the person may sign in. */
  readonly sso: boolean;
  /** People only: GitHub's numeric user id. */
  readonly github: number | null;
  /** People only: verified e-mail addresses, lower case. */
  readonly emails: readonly string[];
  /** Agents only: the person answerable for the agent. */
  readonly owner: string | null;
}

/** A client of the allow-list: a pre-registered id or a CIMD URL. */
export interface ClientGrant {
  readonly id: string;
  /** The most the client reads for anyone; `null`: no limit beyond the principal's. */
  readonly labels: readonly string[] | null;
}

export interface Directory {
  readonly principals: readonly DirectoryPrincipal[];
  readonly clients: readonly ClientGrant[];
  /** The grant of a client not listed, and of a credential that names none. */
  readonly defaultClient: { readonly labels: readonly string[] };
  /** The grant of dynamically registered clients. */
  readonly dynamic: { readonly labels: readonly string[] };
  /** People who administer the deployment. */
  readonly admins: readonly string[];
}

/** The client id of a credential that names no client. */
export const UNIDENTIFIED_CLIENT = "(unidentified)";
/** The client id dynamically registered clients are governed under. */
export const DYNAMIC_CLIENT = "(dynamic)";

/** A snapshot's parsed governance. */
export interface Governance {
  /** A content id of the governance files: equal files, equal id. */
  readonly id: string;
  /** The corpus namespace (`[corpus] namespace` in kiwi.toml). */
  readonly namespace: string;
  readonly directory: Directory;
  /** Every access label the governance names (`KIWIOWNERS`, the policy), sorted. */
  readonly labels: readonly string[];
  /**
   * The text of `.kiwi/kiwi.toml`. The engine reads `[corpus]` and `[atoms]`; the server
   * reads and validates its own tables (`[retrieval]`, `[signin]`, `[telemetry]`,
   * `[records]`) from it.
   */
  readonly kiwiToml: string;
}

/** How a credential reached the server; Cedar sees it as the context's `channel`. */
export type Channel = "oauth" | "token" | "stdio" | "service";

export interface EngineIdentity {
  /** A principal id from the directory. */
  readonly principal: string;
  /** The client: a listed id or CIMD URL, {@link DYNAMIC_CLIENT} or {@link UNIDENTIFIED_CLIENT}. */
  readonly client: string;
  readonly channel: Channel;
  /** The credential's label scopes (`kiwi:label:<l>`); `null` when it carries none. */
  readonly labels: readonly string[] | null;
}

export interface View {
  /** Opaque: the allowed classes, as the query calls and shards take them. */
  readonly bytes: Uint8Array;
  readonly governance: string;
  readonly principal: string;
  readonly client: string;
  /** The labels the view may read, sorted. */
  readonly labels: readonly string[];
}

// ---------------------------------------------------------------------------------------
// Queries: the server-side half of a two-phase scatter. A shard runs the other half
// (`stats`, `search`, `read`, `map`, `trace`, `literal`) through the ports' ShardEngine.
// ---------------------------------------------------------------------------------------

export type QueryOp = "map" | "search" | "literal" | "read" | "trace" | "resource";

export interface EngineQuery {
  /** Phase 1: the `stats` request a shard answers with its live statistics for the view. */
  statsRequest(view: View, op: QueryOp, args: JsonValue): Uint8Array;
  /** The global statistics from every shard's phase-1 answer, summed in a fixed order. */
  mergeStats(parts: readonly Uint8Array[]): Uint8Array;
  /** Phase 2: the request a shard answers with candidates (`stats` from phase 1, or none). */
  shardRequest(view: View, op: QueryOp, args: JsonValue, stats: Uint8Array | null): Uint8Array;
  /** Fuses the shards' candidates and cuts them to the budget. */
  fuse(view: View, op: QueryOp, args: JsonValue, parts: readonly Uint8Array[]): FusedAnswer;
}

export interface FusedAnswer {
  /** The tool's answer, as the MCP client receives it. */
  readonly answer: JsonValue;
  readonly facts: AnswerFacts;
}

/** What the audit records of an answer. */
export interface AnswerFacts {
  /** Stable ids of the visible atoms returned, distinct, in answer order. */
  readonly ids: readonly string[];
  /** The distinct document paths of `ids`. */
  readonly docs: readonly string[];
  /** Items returned. */
  readonly results: number;
  /** Matches the view withheld. */
  readonly blocked: number;
  /** A retrieval tier was unavailable (`degraded` in the answer). */
  readonly degraded: boolean;
  /** The token budget applied, when the tool has one. */
  readonly budget: number | null;
  /** Tokens of the answer, with the budget's tokenizer. */
  readonly tokens: number;
}

// ---------------------------------------------------------------------------------------
// Builds: the calls of `kiwi-wasm`'s build side.
// ---------------------------------------------------------------------------------------

/** A synchronous reader of segment bytes (the shard's hydrated blocks or the blob store). */
export type BlockReader = (segment: string, offset: number, length: number) => Uint8Array;

export interface KiwiOwnersDefaults {
  readonly label: string;
  readonly groups: readonly string[];
  readonly owner: string | null;
}

export interface PlanInput {
  /** Every file of the commit's tree: `[path, blob id]`. */
  readonly tree: readonly (readonly [string, string])[];
  readonly governance: Readonly<Record<string, string>>;
}

export interface PlannedCompile {
  readonly path: string;
  readonly blob: string;
  readonly key: string;
  readonly defaults: KiwiOwnersDefaults;
}

export interface BuildPlan {
  /** Every document recompiles (a configuration change). */
  readonly full: boolean;
  readonly compile: readonly PlannedCompile[];
  /** Documents that keep their place. */
  readonly reuse: number;
  readonly removed: readonly string[];
  /** Governance and other files the manifest records: `[path, blob id]`. */
  readonly files: readonly (readonly [string, string])[];
}

export interface CompileKeyInput {
  readonly path: string;
  readonly bytesHash: string;
  readonly defaults: KiwiOwnersDefaults;
  readonly kiwiToml: string | null;
}

export interface Passage {
  readonly atom: string;
  /** BLAKE3 of the text, hex: the key its vector is supplied under. */
  readonly hash: string;
  readonly text: string;
}

export interface AssembleRequest {
  readonly source: SnapshotSource;
  readonly commit: string;
  readonly asOf: string;
  readonly full: boolean;
  readonly governance: Readonly<Record<string, string>>;
  readonly files: readonly (readonly [string, string])[];
  /** One per compiled document, in the order of the documents' bytes. */
  readonly docs: readonly { readonly blob: string; readonly key: string }[];
  readonly removed: readonly string[];
  readonly recordPrefixes: readonly string[] | null;
}

export interface AssembleOutput {
  readonly segment: Uint8Array | null;
  readonly manifest: Uint8Array | null;
  readonly segmentId: string | null;
  readonly manifestId: string | null;
  /** Keys claimed by more than one atom; a non-empty list fails the build. */
  readonly keyConflicts: readonly string[];
  readonly mergeDue: boolean;
}

export interface EngineBuild {
  plan(previous: Uint8Array | null, input: PlanInput): BuildPlan;
  compileKey(input: CompileKeyInput): string;
  compile(
    path: string,
    bytes: Uint8Array,
    defaults: KiwiOwnersDefaults,
    kiwiToml: string | null,
  ): Uint8Array;
  passages(doc: Uint8Array): readonly Passage[];
  assemble(
    request: AssembleRequest,
    previous: Uint8Array | null,
    docs: readonly Uint8Array[],
    vectors: Uint8Array,
    blocks: BlockReader,
  ): AssembleOutput;
  merge(manifest: Uint8Array, blocks: BlockReader): AssembleOutput;
}
