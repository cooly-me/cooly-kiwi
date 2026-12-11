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

/** A client of the allow-list: a pre-registered id or a CIMD URL. Only these sign in. */
export interface ClientGrant {
  readonly id: string;
  /** The most the client reads for anyone; `null`: no limit beyond the principal's. */
  readonly labels: readonly string[] | null;
  /** Whether the client may carry `kiwi:admin` for an admin (`admin: true`; never by default). */
  readonly admin: boolean;
}

export interface Directory {
  readonly principals: readonly DirectoryPrincipal[];
  readonly clients: readonly ClientGrant[];
  /** The grant of a credential that names no listed client. */
  readonly defaultClient: { readonly labels: readonly string[] };
  /** People who administer the deployment. */
  readonly admins: readonly string[];
}

/** The client id of a credential that names no listed client. */
export const UNIDENTIFIED_CLIENT = "(unidentified)";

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
  /** The client: a listed id or CIMD URL, or {@link UNIDENTIFIED_CLIENT}. */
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

/**
 * A synchronous reader of segment bytes by segment id (lower-case hex), exactly `length`
 * bytes at `offset`. A host that reads segments from the network serves this from blocks it
 * fetched before the call, and runs the call again with the blocks a miss asked for.
 */
export type BlockReader = (segment: string, offset: number, length: number) => Uint8Array;

export interface KiwiOwnersDefaults {
  readonly label: string;
  readonly groups: readonly string[];
  readonly owner: string | null;
}

/** The corpus's embedder, as the build sees it: it is the principal `plugin:<name>`. */
export interface EmbedderSpec {
  readonly name: string;
  readonly model: string;
  readonly dims: number;
  /** Whether it sends text off the machine (the policy sees the `network` channel). */
  readonly network: boolean;
}

export interface PlanInput {
  /** Every file of the commit's tree: `[path, blob id]`. */
  readonly tree: readonly (readonly [string, string])[];
  readonly governance: Readonly<Record<string, string>>;
  readonly embedder?: EmbedderSpec | null;
}

export interface PlannedCompile {
  /** The file, with `.md`. */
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
  /** Documents gone, as the engine names them (assemble takes them back). */
  readonly removed: readonly string[];
  /** Governance and other files the manifest records: `[path, blob id]`. */
  readonly files: readonly (readonly [string, string])[];
  /** Kept documents whose vectors are written again by a backfill (never compiled). */
  readonly refresh: readonly string[];
}

export interface CompileKeyInput {
  readonly path: string;
  readonly bytesHash: string;
  readonly defaults: KiwiOwnersDefaults;
  readonly kiwiToml: string | null;
}

export interface Passage {
  readonly atom: string;
  /** The key its vector is supplied under (hex), which covers the embedder's model. */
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
  readonly embedder?: EmbedderSpec | null;
  /** Deltas before a merge is due (default 8). */
  readonly maxDeltas?: number;
}

export interface AssembleOutput {
  readonly segment: Uint8Array | null;
  readonly manifest: Uint8Array | null;
  readonly segmentId: string | null;
  readonly manifestId: string | null;
  /** Keys claimed by more than one atom, described; a non-empty list fails the build. */
  readonly keyConflicts: readonly string[];
  /** The files (with `.md`) whose atoms claim those keys. */
  readonly conflictFiles: readonly string[];
  readonly mergeDue: boolean;
  /** Lint findings the assembly added. */
  readonly lintAdded: readonly LintFinding[];
  /** Atoms that want a vector and have none (a backfill is due). */
  readonly vectorsMissing: number;
}

export type LintSeverity = "error" | "warning";

export interface LintFinding {
  readonly severity: LintSeverity;
  readonly rule: string;
  /** The atom the finding is about. */
  readonly id: string;
  readonly message: string;
  /** The path (without `.md`) of the document it is about. */
  readonly subject: string;
}

/** What the orchestration needs of a manifest. */
export interface ManifestInfo {
  readonly id: string;
  readonly source: SnapshotSource;
  readonly commit: string;
  readonly parent: string | null;
  readonly asOf: string;
  readonly segments: readonly {
    readonly id: string;
    readonly bytes: number;
    readonly tier: "base" | "delta";
  }[];
  readonly governanceFiles: Readonly<Record<string, string>>;
  /** Every document: `[path without .md, blob id, compile key]`. */
  readonly docs: readonly (readonly [string, string, string])[];
  /** Other tracked files: `[path, blob id]`. */
  readonly files: readonly (readonly [string, string])[];
  readonly lint: {
    readonly errors: number;
    readonly warnings: number;
    readonly findings: readonly LintFinding[];
  };
  readonly vectorsMissing: number;
  readonly embedder: EmbedderSpec | null;
}

/** What a compiled document says about itself. */
export interface DocFacts {
  /** Without `.md`. */
  readonly path: string;
  readonly docId: string | null;
  readonly title: string;
  readonly owner: string | null;
  /** Its frontmatter declares `access:` (a record corpus refuses it). */
  readonly declaresAccess: boolean;
  readonly atoms: number;
}

/** One case of `policy.tests.yaml`, run. */
export interface PolicyCaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly actual: string;
  readonly expected: string;
}

/** One change of a proposal, as `kiwi_propose` takes it. */
export interface ProposedChange {
  readonly section?: string | undefined;
  readonly path?: string | undefined;
  readonly content?: string | undefined;
  readonly set?: Readonly<Record<string, unknown>> | undefined;
}

export interface ProposeRequest {
  readonly identity: EngineIdentity;
  readonly changes: readonly ProposedChange[];
  /** The text at the base of every target (for `propose`), by file. */
  readonly files?: Readonly<Record<string, string>>;
}

/** A file a proposal reads at its base. */
export interface ProposeTarget {
  readonly file: string;
  readonly blob: string;
}

export type ProposeOutcome =
  | {
      readonly status: "planned";
      /** Whole files to commit; `content: null` deletes. */
      readonly changes: readonly { readonly path: string; readonly content: string | null }[];
      readonly merge: "direct" | "review";
      readonly lint: readonly LintFinding[];
      /** The change conflicts with content its author cannot see. */
      readonly ownerReview: boolean;
      readonly reviewOwners: readonly string[];
      /** The conflicts, for the audit log only. */
      readonly notes: readonly string[];
      readonly compiled: number;
    }
  /** Refused; the message is for the author. */
  | { readonly status: "refused"; readonly message: string }
  /** Failed for a reason that may concern hidden content: the message is for the audit log. */
  | { readonly status: "failed"; readonly message: string };

export interface EngineBuild {
  plan(previous: Uint8Array | null, input: PlanInput): BuildPlan;
  compileKey(input: CompileKeyInput): string;
  compile(
    path: string,
    bytes: Uint8Array,
    defaults: KiwiOwnersDefaults,
    kiwiToml: string | null,
  ): Uint8Array;
  /** The passages of a compiled document its embedder may read: embed these and no other. */
  passages(
    doc: Uint8Array,
    governance: Readonly<Record<string, string>>,
    embedder: EmbedderSpec,
  ): readonly Passage[];
  /** The same for kept documents (a plan's `refresh`), read from the manifest's segments. */
  keptPassages(
    manifest: Uint8Array,
    paths: readonly string[],
    embedder: EmbedderSpec,
    blocks: BlockReader,
  ): readonly Passage[];
  assemble(
    request: AssembleRequest,
    previous: Uint8Array | null,
    docs: readonly Uint8Array[],
    vectors: Uint8Array,
    blocks: BlockReader,
  ): AssembleOutput;
  /** Writes again the vectors of kept documents that need them, with no compile. */
  backfill(
    manifest: Uint8Array,
    embedder: EmbedderSpec | null,
    vectors: Uint8Array,
    blocks: BlockReader,
  ): AssembleOutput;
  merge(manifest: Uint8Array, blocks: BlockReader): AssembleOutput;
  manifestInfo(manifest: Uint8Array): ManifestInfo;
  docFacts(doc: Uint8Array): DocFacts;
  /** `kiwi policy test`; fails with an {@link EngineError} on invalid governance. */
  policyTests(files: Readonly<Record<string, string>>): readonly PolicyCaseResult[];
  proposeTargets(
    manifest: Uint8Array,
    request: ProposeRequest,
    blocks: BlockReader,
  ): readonly ProposeTarget[];
  propose(manifest: Uint8Array, request: ProposeRequest, blocks: BlockReader): ProposeOutcome;
  /**
   * The ids documents written over a snapshot (`manifest`, or none) would share with
   * another live document or an earlier document of the batch: the claiming documents, by
   * index, which a record corpus refuses.
   */
  claims(
    manifest: Uint8Array | null,
    docs: readonly Uint8Array[],
    blocks: BlockReader,
  ): readonly IdClaim[];
  /** The source line of each atom id a manifest holds (absent ids are left out). */
  atomLines(
    manifest: Uint8Array,
    ids: readonly string[],
    blocks: BlockReader,
  ): Readonly<Record<string, number>>;
}

/** An id a document of a batch would share with another. */
export interface IdClaim {
  /** The claiming document's index in the batch. */
  readonly doc: number;
  readonly key: string;
  /** The atom that holds the id. */
  readonly holder: string;
}

/**
 * Vectors as the engine takes them: one record per passage, `[passage hash: 32 bytes]
 * [dims: u32 LE][dims × f32 LE]`.
 */
export function encodeVectors(
  vectors: readonly { readonly hash: string; readonly vector: ArrayLike<number> }[],
): Uint8Array {
  const size = vectors.reduce((sum, v) => sum + 36 + 4 * v.vector.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let at = 0;
  for (const { hash, vector } of vectors) {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new EngineError(`a passage hash is 64 hex digits: ${hash}`);
    }
    for (let i = 0; i < 32; i += 1) {
      out[at + i] = Number.parseInt(hash.slice(2 * i, 2 * i + 2), 16);
    }
    view.setUint32(at + 32, vector.length, true);
    at += 36;
    for (let i = 0; i < vector.length; i += 1) {
      view.setFloat32(at, vector[i] ?? 0, true);
      at += 4;
    }
  }
  return out;
}

/** Concatenates vector records (each made by {@link encodeVectors}). */
export function concatVectors(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
