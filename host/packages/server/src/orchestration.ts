import type { ForgeSignal } from "@kiwi/connect-client";
import type { AnswerFacts, EngineIdentity, Governance } from "@kiwi/engine";
import type {
  BlobStore,
  CorpusCoordinator,
  JobDefinition,
  JsonValue,
  Pointer,
  ScheduledTask,
  ShardHost,
  TelemetryScope,
} from "@kiwi/ports";
import type { CursorSeal } from "./query/cursors.js";
import type { MapArgs, ReadArgs, SearchArgs, TraceArgs, ProposeArgs } from "./mcp/schemas.js";

/**
 * What the server hands the parts other components own: query orchestration (two-phase
 * scatter across a corpus's shards, fusion, rerank, cursors), build and proposal
 * orchestration, and record ingest. The server authenticates, resolves the caller's view,
 * audits and observes; these interfaces do the rest. A deployment composes one
 * implementation of each (`KiwiComponents`); tests compose the fakes in `@kiwi/server/testing`.
 */

/** One corpus as a call sees it: its served pointer and governance. */
export interface CorpusSnapshot {
  readonly corpus: string;
  readonly pointer: Pointer;
  readonly governance: Governance;
  /** The manifest's bytes (read from the blob store on first use). */
  manifest(): Promise<Uint8Array>;
}

/** A corpus a call may read. */
export interface ScopeCorpus {
  /** The corpus's name (its coordinator and shards). */
  readonly name: string;
  readonly snapshot: CorpusSnapshot;
  /**
   * The namespace its ids take in a federated answer when not its governance's: a record
   * corpus shares its repository's governance, so it is named by its corpus.
   */
  readonly namespace: string | null;
  /** For a record corpus: the shard holding its memtable. */
  readonly memtable: number | null;
  /**
   * The corpus of the call (by index) whose current governance judges this one, when not
   * its own: a record corpus is governed by its repository's policy as it stands now, not
   * as it stood at the record corpus's last flush.
   */
  readonly judgedBy: number | null;
  /** `[retrieval]` of its `kiwi.toml`, as written, or `null`. */
  readonly retrieval: JsonValue | null;
}

/** The ports a query reaches. */
export interface QueryPorts {
  readonly shards: ShardHost;
  /** Shards a corpus spreads its segments over: the deployment's one setting. */
  readonly shardCount: number;
  readonly blobs: BlobStore;
  readonly coordinator: CorpusCoordinator;
}

/** What every orchestrated call carries. */
export interface CallScope {
  /** The call's id: the same on every audit record of the call. */
  readonly call: string;
  /** The primary corpus's served snapshot. */
  readonly snapshot: CorpusSnapshot;
  /** The caller as the policy sees them. */
  readonly identity: EngineIdentity;
  /**
   * Every corpus the call may read, the primary first, then the record corpora its
   * governance declares that have a snapshot. Each call resolves the served snapshots again,
   * so a call run again after a publish reads what is served now.
   */
  corpora(): Promise<readonly ScopeCorpus[]>;
  readonly ports: QueryPorts;
  /** Seals the cursors of answers and opens those callers pass back. */
  readonly cursors: CursorSeal;
  readonly telemetry: TelemetryScope;
}

/** A tool's answer and what the audit records of it. */
export interface ToolAnswer {
  readonly answer: JsonValue;
  readonly facts: AnswerFacts;
  /**
   * For the audit log only (a conflict with content the caller cannot see): the corpus
   * coordinator keeps it, the call's record carries its MAC, and nothing returns or exports
   * it.
   */
  readonly note?: string;
}

export interface ResourceArgs {
  readonly id: string;
  /** A snapshot (commit), in full or by at least seven hex digits. */
  readonly rev: string;
}

/**
 * The query orchestration: answers the read tools over the shards of every corpus a call
 * may read. Implementations name the manifest they query in every shard call, so an answer
 * never mixes snapshots.
 */
export interface QueryOrchestrator {
  map(scope: CallScope, args: MapArgs): Promise<ToolAnswer>;
  /** Ranked search, or with `literal` every matching line, page by page. */
  search(scope: CallScope, args: SearchArgs): Promise<ToolAnswer>;
  read(scope: CallScope, args: ReadArgs): Promise<ToolAnswer>;
  trace(scope: CallScope, args: TraceArgs): Promise<ToolAnswer>;
  /** `kiwi://atom/{id}@{rev}`: the atom at a pinned snapshot, refused when not visible. */
  resource(scope: CallScope, args: ResourceArgs): Promise<ToolAnswer>;
  /**
   * The caller's view: every class it may read in the corpora the call reads, each judged
   * as a query judges it, sorted.
   */
  viewClasses(scope: CallScope): Promise<readonly string[]>;
}

/** Who proposes, as the forge sees them. */
export interface Proposer {
  readonly principal: string;
  readonly name: string | null;
  /** The caller as the policy sees it: proposals are decided on what it may read. */
  readonly identity: EngineIdentity;
}

/** `kiwi_propose`: compile into the shared cache, lint on the caller's view, open a PR. */
export interface ProposalService {
  propose(scope: CallScope, proposer: Proposer, args: ProposeArgs): Promise<ToolAnswer>;
}

/** A job a forge signal starts. */
export interface JobStart {
  readonly kind: string;
  readonly id: string;
  readonly input: JsonValue;
}

/**
 * The build orchestration's side of signals: which durable jobs a verified forge signal
 * starts (a build of `<corpus>/<commit>`, a PR check), and the job definitions the
 * deployment's job runner registers. `/connect/signal` starts every job `route` names.
 */
export interface SignalRouter {
  route(signal: ForgeSignal): readonly JobStart[];
}

/** The job kinds a deployment runs: build, check, flush, backfill, GC, and the server's own. */
export interface JobCatalog {
  readonly definitions: readonly JobDefinition[];
  /** Periodic tasks the components need (the reconcile tick, garbage collection). */
  readonly tasks?: readonly ScheduledTask[];
}

/** An ingest request of a record corpus, authenticated with `kiwi:ingest:<corpus>`. */
export interface IngestRequest {
  readonly corpus: string;
  /** The token's owner (an agent or a person). */
  readonly principal: string;
  readonly credential: string;
  readonly request: Request;
}

/** Record ingest (`POST /ingest/<corpus>`): upserts, deletes and reconcile sessions. */
export interface IngestService {
  handle(ingest: IngestRequest): Promise<Response>;
}
