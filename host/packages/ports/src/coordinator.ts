import { GENESIS_CHAIN, receiptIsConsistent, type AuditReceipt } from "./audit.js";
import { assertBlobKey } from "./blob-store.js";
import { timingSafeEqual, toHex } from "./bytes.js";
import type { Clock } from "./clock.js";
import { PortError, check } from "./errors.js";
import { parseJson, type JsonValue } from "./json.js";
import {
  RPC_VERSION,
  assertRpcVersion,
  rpcResult,
  unwrapRpc,
  type RpcRequest,
  type RpcResult,
} from "./rpc.js";
import { assertCorpusName } from "./shard.js";
import {
  asNumber,
  asOptionalNumber,
  asOptionalString,
  asString,
  migrate,
  type Migration,
  type SqlRow,
  type SqlStore,
} from "./sql.js";

/**
 * One coordinator per corpus: the single source of truth for who may write, which snapshot
 * is served, and the corpus's credentials and audit anchors. Created on first use.
 */
export interface CorpusCoordinator {
  corpus(name: string): CorpusClient;
}

export interface CorpusClient {
  // --- The write lease: one writer per corpus at a time. ---

  /**
   * Takes the lease for `ttlMs` (100 ms to 1 h) when it is free, expired, or already held by
   * `holder`. Every acquire mints a larger fencing token, so of two callers sharing a holder
   * name only the last one holds the lease. Resolves `null` while another holder's lease is
   * live.
   */
  acquireLease(holder: string, ttlMs: number): Promise<Lease | null>;
  /** Extends a live lease this holder still owns; `null` once it was lost. */
  renewLease(lease: Lease, ttlMs: number): Promise<Lease | null>;
  /** Gives the lease up when `lease` still owns it. */
  releaseLease(lease: Lease): Promise<boolean>;

  // --- The pointer: the served snapshot. ---

  head(): Promise<Pointer | null>;
  /**
   * Moves the pointer forward, compare-and-set on `from` (the commit the writer built on),
   * only to a descendant: `lineage` lists the commits from the new commit's parent back to
   * `from`, so its last element is `from`. Publishing the served commit again (a rebuilt
   * manifest) takes an empty lineage. The first publish has `from = null`. A commit
   * published before (other than the served one) is never a descendant: going back takes
   * {@link reroot}. Requires the live lease.
   */
  publish(request: PublishRequest): Promise<PublishResult>;
  /** Moves the pointer to any commit (a force-push), explicitly. Requires the live lease. */
  reroot(request: RerootRequest): Promise<PublishResult>;
  /** The newest manifest published for `commit` (for `@rev` citations), or `null`. */
  manifestOf(commit: string): Promise<string | null>;
  /** Published pointers, newest first, with generation below `before` (for GC). */
  history(before: number | null, limit: number): Promise<readonly Pointer[]>;
  /**
   * The newest snapshot published for the one commit `rev` names (in full or by 7 to 64
   * lowercase hex digits) along the served lineage: since the last reroot, never a commit
   * of a branch a force-push left. `null` when no such commit, or several, match.
   */
  resolveRev(rev: string): Promise<RevSnapshot | null>;

  // --- Deployment secrets, generated here once. ---

  /**
   * A secret the deployment keeps here (`cursor`: the key material cursors are sealed
   * with): 32 random bytes as hex, generated on first use, with the one it replaced while
   * that one may still open what it sealed. Never logged nor exported.
   */
  secret(name: SecretName): Promise<KeptSecret>;
  /** Replaces a secret, keeping the previous one for `keepMs` (0 to 30 days). */
  rotateSecret(name: SecretName, keepMs: number): Promise<KeptSecret>;

  // --- Audit notes: what an audit record may not carry. ---

  /**
   * Keeps a note (a conflict with content its caller cannot see) under `key`, a call id,
   * beside the nonce its record's `note_mac` was computed with. The note never leaves the
   * coordinator but through {@link note}. Resolves `false` when the key has a note.
   */
  putNote(key: string, note: string, nonce: string): Promise<boolean>;
  note(key: string): Promise<AuditNote | null>;

  // --- Lint state per manifest. ---

  putLintState(manifest: string, stateKey: string): Promise<void>;
  lintState(manifest: string): Promise<string | null>;

  // --- Feedback. ---

  /** Records feedback once per id; resolves `false` when the id was already recorded. */
  addFeedback(entry: FeedbackInput): Promise<boolean>;
  /** Feedback in recording order, after the entry with id `after`. */
  listFeedback(after: string | null, limit: number): Promise<readonly Feedback[]>;

  // --- Knowledge gaps: queries nothing answered, or answered poorly. ---

  /**
   * Counts each occurrence once per id, into the gap of its `key` (one per query), whose
   * classes become the union of every asker's view; resolves how many were new.
   */
  addGaps(entries: readonly GapInput[]): Promise<number>;
  /** Gaps in the order first seen, after the gap numbered `after` (0 for the first). */
  listGaps(after: number, limit: number): Promise<readonly Gap[]>;

  // --- What a request reads, in one round trip. ---

  /**
   * What a request needs of the coordinator before it can answer, in one round trip: the
   * served pointer ({@link head}), the presented Kiwi token's record ({@link verifyToken},
   * recording the use; `null` when no token is presented or it is refused), and every
   * caller subject (`principal:`, `client:`, `credential:`, `token:`) denied now, so the
   * request checks its caller's subjects without asking again. `denied` is `null` when more
   * than {@link SESSION_DENIED_LIMIT} are, and the request asks {@link denied} instead.
   */
  session(token: { readonly id: string; readonly secretHash: string } | null): Promise<Session>;
  /**
   * Records that the record corpora `names` (of this primary corpus) have published a
   * snapshot, so a session lists them ({@link Session.published}); with `complete`, that
   * every record corpus that has published is now recorded. Idempotent.
   */
  notePublished(names: readonly string[], complete: boolean): Promise<void>;

  // --- Kiwi token hashes. ---

  /** Stores a token's hash; resolves `false` when the id exists. */
  putToken(token: TokenInput): Promise<boolean>;
  /**
   * The token's record when `secretHash` matches and it is neither expired, revoked nor on
   * the deny-list; records the use. `null` otherwise, without saying which.
   */
  verifyToken(id: string, secretHash: string): Promise<TokenRecord | null>;
  /**
   * Revokes at once and puts `token:<id>` on the deny-list; `false` when unknown. An agent's
   * token is revoked with its whole family: every token rotated from the same first one. Every
   * agent token issued through it (`issued_via` `token:<id>`) is revoked too, with its family,
   * in the same transaction, so the revocation outlasts the deny entry.
   */
  revokeToken(id: string): Promise<boolean>;
  listTokens(owner: string | null): Promise<readonly TokenRecord[]>;
  /**
   * Rotates a live agent token into `successor`, atomically: the successor keeps the token's
   * owner, scopes, issuer, issuing credential and family; the presented token stops
   * `overlapMs` later and can never rotate again. A token already rotated, presented to rotate
   * again (before or after it stopped), answers `reused` and revokes the family once a later
   * token of its chain has been used; while none has and its overlap lasts, its answer was
   * lost, and the unused successor is superseded by this one. A token that a rotation made
   * rotates again `intervalMs` after it was made at the earliest (`too_soon`).
   */
  rotateToken(rotation: TokenRotationInput): Promise<TokenRotation>;

  // --- The deny-list, checked on every request. ---

  /**
   * Denies a subject (`token:<id>`, `principal:<id>`, `client:<id>`, `credential:<id>`, or
   * `destination:<name>` for a paused telemetry destination) until `until`.
   */
  deny(subject: string, until: number, reason: string): Promise<void>;
  allow(subject: string): Promise<boolean>;
  /** The subjects among `subjects` that are denied now. */
  denied(subjects: readonly string[]): Promise<readonly string[]>;

  // --- Single-use ids (replay guards). ---

  /**
   * Records `key` as used until `until` (ms since the epoch). Resolves `true` the first time
   * a key is claimed while unexpired and `false` after, atomically, so a signal or assertion
   * id is accepted once across every isolate and process. Keys are 1 to 256 characters.
   */
  claim(key: string, until: number): Promise<boolean>;

  // --- Audit anchors. ---

  /**
   * Anchors a shard's audit batch receipt. The receipt must follow the shard's last anchor
   * (next `seq`, `prevChain` equal to its chain) and be internally consistent. Anchoring the
   * same receipt again is a no-op.
   */
  anchorAudit(shard: number, receipt: AuditReceipt): Promise<AnchorResult>;
  anchors(shard: number, afterSeq: number, limit: number): Promise<readonly AuditReceipt[]>;
}

/** See {@link CorpusClient.session}. */
export interface Session {
  readonly pointer: Pointer | null;
  readonly token: TokenRecord | null;
  /**
   * When the presented token was rotated and has stopped (its overlap over, or superseded):
   * it is refused like an expired token, and this says so, for a notice. Absent from an actor
   * that predates rotation.
   */
  readonly retired?: TokenRetired | null;
  /**
   * When the presented token is one a repeated rotation superseded: its holder never
   * received it, so this is a theft, and its family was revoked now. Absent from an actor
   * that predates rotation.
   */
  readonly superseded?: TokenReuse | null;
  readonly denied: readonly string[] | null;
  /**
   * The record corpora of this primary corpus known to have published a snapshot, so a
   * call reads only their pointers; `null` until every one that has is recorded (the
   * reconcile tick), and the call then reads every declared record corpus's pointer.
   */
  readonly published: readonly string[] | null;
}

/** The most denied caller subjects a {@link Session} lists before it lists none. */
export const SESSION_DENIED_LIMIT = 256;

/** The deny-list subjects a session lists: a caller's, not paused destinations. */
const CALLER_SUBJECT_PREFIXES = Object.freeze(["principal:", "client:", "credential:", "token:"]);

export interface Lease {
  readonly holder: string;
  readonly token: number;
  readonly expiresAt: number;
}

export interface Pointer {
  readonly commit: string;
  readonly manifest: string;
  readonly generation: number;
  readonly publishedAt: number;
  /**
   * The SHA-256 of the served governance files' JSON, the key it is kept under in the blob
   * store; a reader checks the files against it. `null` when the publisher named none.
   */
  readonly governance: string | null;
}

export interface PublishRequest {
  readonly lease: Lease;
  readonly from: string | null;
  readonly commit: string;
  readonly manifest: string;
  readonly lineage: readonly string[];
  /** See {@link Pointer.governance}. */
  readonly governance?: string | null;
}

export interface RerootRequest {
  readonly lease: Lease;
  readonly from: string | null;
  readonly commit: string;
  readonly manifest: string;
  readonly reason: string;
  readonly governance?: string | null;
}

/** A published snapshot a `rev` names. */
export interface RevSnapshot {
  readonly commit: string;
  readonly manifest: string;
}

/** The secrets a coordinator keeps. */
export type SecretName = "cursor";

export interface KeptSecret {
  /** 64 hex digits. */
  readonly current: string;
  /** The secret it replaced, while it may still open; `null` otherwise. */
  readonly previous: string | null;
}

export interface AuditNote {
  readonly note: string;
  readonly nonce: string;
  readonly at: number;
}

export type PublishResult =
  | { readonly ok: true; readonly pointer: Pointer }
  | {
      readonly ok: false;
      /** `lease`: not the live lease; `conflict`: `from` is not the served commit;
       *  `not_descendant`: the lineage does not reach the served commit. */
      readonly reason: "lease" | "conflict" | "not_descendant";
      readonly head: Pointer | null;
    };

export interface FeedbackInput {
  readonly id: string;
  readonly principal: string;
  readonly data: JsonValue;
}

export interface Feedback extends FeedbackInput {
  readonly at: number;
}

/** How a query fell short: a `missing` or `wrong` verdict, or a search with no result. */
export type GapKind = "missing" | "wrong" | "no_results";

export const GAP_KINDS: readonly GapKind[] = Object.freeze(["missing", "wrong", "no_results"]);

export interface GapInput {
  /** The occurrence's id (a call's, with the query's index): counted once. */
  readonly id: string;
  /** The query folded as {@link gapKey} folds it. */
  readonly key: string;
  /** The query as asked. */
  readonly query: string;
  readonly kind: GapKind;
  /** The asker's view: the classes it could read when it asked. */
  readonly classes: readonly string[];
  /** The commit the asker read. */
  readonly snapshot: string;
}

export interface Gap {
  /** Its number: the order it was first seen, and a page's cursor. */
  readonly seq: number;
  readonly key: string;
  /** The query as last asked. */
  readonly query: string;
  readonly counts: Readonly<Record<GapKind, number>>;
  /** Every asker's view, united: a reader sees the gap only when it may read all of them. */
  readonly classes: readonly string[];
  readonly firstAt: number;
  readonly lastAt: number;
  readonly snapshot: string;
}

/** The longest gap key, in characters. */
export const GAP_KEY_CHARS = 512;

/** A query as gaps group it: NFC, lower case, single spaces, at most 512 characters. */
export function gapKey(query: string): string {
  return [...query.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim()]
    .slice(0, GAP_KEY_CHARS)
    .join("")
    .trimEnd();
}

export type TokenKind = "personal" | "agent";

export interface TokenInput {
  readonly id: string;
  readonly secretHash: string;
  readonly owner: string;
  readonly kind: TokenKind;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
  /** An agent token's issuer: the admin principal answerable for it. */
  readonly issuer?: string | null;
  /** The credential the issuer issued it through, as the audit names it (`grant:<id>`, `token:<id>`, `stdio`). */
  readonly issuedVia?: string | null;
}

/**
 * A stored token. The rotation fields are optional on the wire: an actor that predates them
 * answers without them, and a reader takes their absence as `null`.
 */
export interface TokenRecord {
  readonly id: string;
  readonly owner: string;
  readonly kind: TokenKind;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  /** The admin who issued an agent token; `null` for a personal token or one issued before issuers were recorded. */
  readonly issuer?: string | null;
  /** The credential it was issued through (`grant:<id>`, `token:<id>`, `stdio`), or `null`. */
  readonly issuedVia?: string | null;
  /** The first token of its rotation chain (its own id until rotated), `null` for a personal token. */
  readonly family?: string | null;
  /** When it was rotated (it then stops at `expiresAt`), or `null`. */
  readonly rotatedAt?: number | null;
  /** The token it was rotated into, or `null`. */
  readonly successor?: string | null;
  /**
   * When a repeated rotation (a lost answer) replaced it before anyone used it, or `null`.
   * Its holder never received it, so presenting it at all is a reuse.
   */
  readonly supersededAt?: number | null;
}

/** See {@link CorpusClient.rotateToken}. */
export interface TokenRotationInput {
  /** The presented token, verified by the request. */
  readonly id: string;
  readonly successor: {
    readonly id: string;
    readonly secretHash: string;
    readonly expiresAt: number;
  };
  /**
   * The issuer to record on the successor when the presented token records none (a token
   * issued before issuers were recorded); `null` refuses such a token (`no_issuer`).
   */
  readonly issuer: string | null;
  /** How long the presented token keeps working once rotated. */
  readonly overlapMs: number;
  /** How long after a rotation made it a token may rotate again. */
  readonly intervalMs: number;
}

export type TokenRotation =
  | {
      readonly outcome: "rotated";
      readonly token: TokenRecord;
      /** The presented token, as it stands now: it stops at its `expiresAt`. */
      readonly replaced: TokenRecord;
      /** The unused successor this rotation superseded (a lost answer repeated), or `null`. */
      readonly superseded: string | null;
    }
  | { readonly outcome: "reused"; readonly reuse: TokenReuse }
  | { readonly outcome: "too_soon"; readonly rotatesAt: number }
  | { readonly outcome: "refused"; readonly reason: "not_rotatable" | "no_issuer" };

/** A rotated token presented after it stopped: refused, and worth a notice (a stale holder). */
export interface TokenRetired {
  readonly token: string;
  readonly owner: string;
  readonly family: string;
  readonly rotatedAt: number;
  /** The token that replaced it. */
  readonly successor: string | null;
  /**
   * Whether a later token of its chain has been used: then whoever presents this one is not
   * the holder the chain went on with.
   */
  readonly successorUsed: boolean;
}

/** A rotated token presented to rotate again once its successor was used: its family, revoked as a suspected theft. */
export interface TokenReuse {
  /** The presented token. */
  readonly token: string;
  readonly owner: string;
  readonly family: string;
  /** The family's tokens this revoked (those still live). */
  readonly revoked: readonly string[];
}

export type AnchorResult =
  | { readonly ok: true; readonly duplicate: boolean }
  | {
      readonly ok: false;
      /** `gap`: not the next seq; `fork`: another receipt holds that seq, or `prevChain`
       *  differs from the last anchor; `inconsistent`: the chain does not follow. */
      readonly reason: "gap" | "fork" | "inconsistent";
      readonly expectedSeq: number;
    };

// ---------------------------------------------------------------------------------------
// Wire protocol.
// ---------------------------------------------------------------------------------------

export interface CoordinatorOps {
  acquireLease: { args: { holder: string; ttlMs: number }; result: Lease | null };
  renewLease: { args: { lease: Lease; ttlMs: number }; result: Lease | null };
  releaseLease: { args: { lease: Lease }; result: boolean };
  head: { args: Record<never, never>; result: Pointer | null };
  publish: { args: { request: PublishRequest }; result: PublishResult };
  reroot: { args: { request: RerootRequest }; result: PublishResult };
  manifestOf: { args: { commit: string }; result: string | null };
  history: { args: { before: number | null; limit: number }; result: readonly Pointer[] };
  resolveRev: { args: { rev: string }; result: RevSnapshot | null };
  secret: { args: { name: SecretName }; result: KeptSecret };
  rotateSecret: { args: { name: SecretName; keepMs: number }; result: KeptSecret };
  putNote: { args: { key: string; note: string; nonce: string }; result: boolean };
  note: { args: { key: string }; result: AuditNote | null };
  putLintState: { args: { manifest: string; stateKey: string }; result: null };
  lintState: { args: { manifest: string }; result: string | null };
  addFeedback: { args: { entry: FeedbackInput }; result: boolean };
  listFeedback: { args: { after: string | null; limit: number }; result: readonly Feedback[] };
  addGaps: { args: { entries: readonly GapInput[] }; result: number };
  listGaps: { args: { after: number; limit: number }; result: readonly Gap[] };
  putToken: { args: { token: TokenInput }; result: boolean };
  verifyToken: { args: { id: string; secretHash: string }; result: TokenRecord | null };
  session: {
    args: { token: { readonly id: string; readonly secretHash: string } | null };
    result: Session;
  };
  notePublished: { args: { names: readonly string[]; complete: boolean }; result: null };
  revokeToken: { args: { id: string }; result: boolean };
  listTokens: { args: { owner: string | null }; result: readonly TokenRecord[] };
  rotateToken: { args: { rotation: TokenRotationInput }; result: TokenRotation };
  deny: { args: { subject: string; until: number; reason: string }; result: null };
  allow: { args: { subject: string }; result: boolean };
  denied: { args: { subjects: readonly string[] }; result: readonly string[] };
  claim: { args: { key: string; until: number }; result: boolean };
  anchorAudit: { args: { shard: number; receipt: AuditReceipt }; result: AnchorResult };
  anchors: {
    args: { shard: number; afterSeq: number; limit: number };
    result: readonly AuditReceipt[];
  };
}

export type CoordinatorOp = keyof CoordinatorOps;

export type CoordinatorRequest = {
  [K in CoordinatorOp]: RpcRequest & {
    readonly corpus: string;
    readonly op: K;
  } & CoordinatorOps[K]["args"];
}[CoordinatorOp];

export type CoordinatorTransport = (request: CoordinatorRequest) => Promise<RpcResult<unknown>>;

export class RpcCorpusClient implements CorpusClient {
  constructor(
    readonly corpus: string,
    readonly transport: CoordinatorTransport,
  ) {
    assertCorpusName(corpus);
  }

  async #call<K extends CoordinatorOp>(
    op: K,
    args: CoordinatorOps[K]["args"],
  ): Promise<CoordinatorOps[K]["result"]> {
    const request = { v: RPC_VERSION, corpus: this.corpus, op, ...args } as CoordinatorRequest;
    return unwrapRpc(await this.transport(request)) as CoordinatorOps[K]["result"];
  }

  acquireLease(holder: string, ttlMs: number): Promise<Lease | null> {
    return this.#call("acquireLease", { holder, ttlMs });
  }
  renewLease(lease: Lease, ttlMs: number): Promise<Lease | null> {
    return this.#call("renewLease", { lease, ttlMs });
  }
  releaseLease(lease: Lease): Promise<boolean> {
    return this.#call("releaseLease", { lease });
  }
  head(): Promise<Pointer | null> {
    return this.#call("head", {});
  }
  publish(request: PublishRequest): Promise<PublishResult> {
    return this.#call("publish", { request });
  }
  reroot(request: RerootRequest): Promise<PublishResult> {
    return this.#call("reroot", { request });
  }
  manifestOf(commit: string): Promise<string | null> {
    return this.#call("manifestOf", { commit });
  }
  history(before: number | null, limit: number): Promise<readonly Pointer[]> {
    return this.#call("history", { before, limit });
  }
  resolveRev(rev: string): Promise<RevSnapshot | null> {
    return this.#call("resolveRev", { rev });
  }
  secret(name: SecretName): Promise<KeptSecret> {
    return this.#call("secret", { name });
  }
  rotateSecret(name: SecretName, keepMs: number): Promise<KeptSecret> {
    return this.#call("rotateSecret", { name, keepMs });
  }
  putNote(key: string, note: string, nonce: string): Promise<boolean> {
    return this.#call("putNote", { key, note, nonce });
  }
  note(key: string): Promise<AuditNote | null> {
    return this.#call("note", { key });
  }
  async putLintState(manifest: string, stateKey: string): Promise<void> {
    await this.#call("putLintState", { manifest, stateKey });
  }
  lintState(manifest: string): Promise<string | null> {
    return this.#call("lintState", { manifest });
  }
  addFeedback(entry: FeedbackInput): Promise<boolean> {
    return this.#call("addFeedback", { entry });
  }
  listFeedback(after: string | null, limit: number): Promise<readonly Feedback[]> {
    return this.#call("listFeedback", { after, limit });
  }
  addGaps(entries: readonly GapInput[]): Promise<number> {
    return this.#call("addGaps", { entries });
  }
  listGaps(after: number, limit: number): Promise<readonly Gap[]> {
    return this.#call("listGaps", { after, limit });
  }
  putToken(token: TokenInput): Promise<boolean> {
    return this.#call("putToken", { token });
  }
  verifyToken(id: string, secretHash: string): Promise<TokenRecord | null> {
    return this.#call("verifyToken", { id, secretHash });
  }
  session(token: { readonly id: string; readonly secretHash: string } | null): Promise<Session> {
    return this.#call("session", { token });
  }
  async notePublished(names: readonly string[], complete: boolean): Promise<void> {
    await this.#call("notePublished", { names, complete });
  }
  revokeToken(id: string): Promise<boolean> {
    return this.#call("revokeToken", { id });
  }
  listTokens(owner: string | null): Promise<readonly TokenRecord[]> {
    return this.#call("listTokens", { owner });
  }
  rotateToken(rotation: TokenRotationInput): Promise<TokenRotation> {
    return this.#call("rotateToken", { rotation });
  }
  async deny(subject: string, until: number, reason: string): Promise<void> {
    await this.#call("deny", { subject, until, reason });
  }
  allow(subject: string): Promise<boolean> {
    return this.#call("allow", { subject });
  }
  denied(subjects: readonly string[]): Promise<readonly string[]> {
    return this.#call("denied", { subjects });
  }
  claim(key: string, until: number): Promise<boolean> {
    return this.#call("claim", { key, until });
  }
  anchorAudit(shard: number, receipt: AuditReceipt): Promise<AnchorResult> {
    return this.#call("anchorAudit", { shard, receipt });
  }
  anchors(shard: number, afterSeq: number, limit: number): Promise<readonly AuditReceipt[]> {
    return this.#call("anchors", { shard, afterSeq, limit });
  }
}

// ---------------------------------------------------------------------------------------
// The actor core.
// ---------------------------------------------------------------------------------------

const COORDINATOR_SCHEMA: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    statements: Object.freeze([
      "CREATE TABLE corpus_identity (id INTEGER PRIMARY KEY CHECK (id = 1), corpus TEXT NOT NULL)",
      "CREATE TABLE lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, token INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
      "CREATE TABLE lease_counter (id INTEGER PRIMARY KEY CHECK (id = 1), last INTEGER NOT NULL)",
      "CREATE TABLE pointers (generation INTEGER PRIMARY KEY, commit_id TEXT NOT NULL, manifest TEXT NOT NULL, published_at INTEGER NOT NULL, reroot_reason TEXT)",
      "CREATE INDEX pointers_commit ON pointers (commit_id, generation)",
      "CREATE TABLE lint_state (manifest TEXT PRIMARY KEY, state_key TEXT NOT NULL) WITHOUT ROWID",
      "CREATE TABLE feedback (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, principal TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL)",
      "CREATE TABLE tokens (id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, scopes TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER) WITHOUT ROWID",
      "CREATE INDEX tokens_owner ON tokens (owner)",
      "CREATE TABLE deny_list (subject TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT NOT NULL) WITHOUT ROWID",
      "CREATE TABLE anchors (shard INTEGER NOT NULL, seq INTEGER NOT NULL, count INTEGER NOT NULL, root TEXT NOT NULL, prev_chain TEXT NOT NULL, chain TEXT NOT NULL, anchored_at INTEGER NOT NULL, PRIMARY KEY (shard, seq)) WITHOUT ROWID",
    ]),
  }),
  Object.freeze({
    version: 2,
    statements: Object.freeze([
      "CREATE TABLE claims (key TEXT PRIMARY KEY, until INTEGER NOT NULL) WITHOUT ROWID",
      "CREATE INDEX claims_until ON claims (until)",
    ]),
  }),
  Object.freeze({
    version: 3,
    statements: Object.freeze([
      "ALTER TABLE pointers ADD COLUMN governance TEXT",
      "CREATE TABLE notes (key TEXT PRIMARY KEY, note TEXT NOT NULL, nonce TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID",
    ]),
  }),
  Object.freeze({
    version: 4,
    statements: Object.freeze([
      "CREATE TABLE secrets (name TEXT PRIMARY KEY, current TEXT NOT NULL, previous TEXT, previous_until INTEGER) WITHOUT ROWID",
    ]),
  }),
  Object.freeze({
    version: 5,
    statements: Object.freeze([
      "CREATE TABLE gap_occurrences (id TEXT PRIMARY KEY) WITHOUT ROWID",
      "CREATE TABLE gaps (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, query TEXT NOT NULL, classes TEXT NOT NULL, missing INTEGER NOT NULL, wrong INTEGER NOT NULL, no_results INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, snapshot TEXT NOT NULL)",
    ]),
  }),
  Object.freeze({
    version: 6,
    statements: Object.freeze([
      "CREATE TABLE published_records (name TEXT PRIMARY KEY) WITHOUT ROWID",
      "CREATE TABLE published_records_known (id INTEGER PRIMARY KEY CHECK (id = 1))",
    ]),
  }),
  Object.freeze({
    version: 7,
    statements: Object.freeze([
      "ALTER TABLE tokens ADD COLUMN issuer TEXT",
      "ALTER TABLE tokens ADD COLUMN issued_via TEXT",
      "ALTER TABLE tokens ADD COLUMN family TEXT",
      "ALTER TABLE tokens ADD COLUMN rotated_at INTEGER",
      "ALTER TABLE tokens ADD COLUMN successor TEXT",
      "ALTER TABLE tokens ADD COLUMN superseded_at INTEGER",
      "CREATE INDEX tokens_family ON tokens (family)",
    ]),
  }),
]);

/** What an actor answers an operation it does not know: an older actor, called by a newer caller. */
export const UNKNOWN_COORDINATOR_OPERATION = "unknown coordinator operation";

/** Whether `error` is a coordinator actor's refusal of an operation it does not know yet. */
export function isUnknownCoordinatorOperation(error: unknown): boolean {
  return (
    error instanceof PortError &&
    error.code === "invalid_argument" &&
    error.message === UNKNOWN_COORDINATOR_OPERATION
  );
}

const SECRET_NAMES: readonly SecretName[] = Object.freeze(["cursor"]);
const MAX_SECRET_KEEP_MS = 30 * 86_400_000;

const LEASE_MIN_MS = 100;
const LEASE_MAX_MS = 3_600_000;
const COMMIT_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SUBJECT_PATTERN = /^(token|principal|client|credential|destination):[^\s]{1,256}$/;
const CLAIMS_SWEPT_PER_CLAIM = 16;
const HEX64 = /^[0-9a-f]{64}$/;
const SCOPE_PATTERN = /^kiwi:[a-z]+(:[A-Za-z0-9._-]+)?$/;
const TOKEN_ID = /^[0-9a-f]{24}$/;
const ISSUED_VIA = /^((grant|token):[^\s]{1,256}|stdio)$/;
const TOKEN_COLUMNS =
  "id, owner, kind, scopes, created_at, expires_at, last_used_at, revoked_at, issuer, issued_via, family, rotated_at, successor, superseded_at";
/** The most tokens a rotation chain is followed through (a family rotates at most daily). */
const CHAIN_MAX = 4096;
const TOKEN_MAX_MS = 365 * 86_400_000;
const ROTATION_OVERLAP_MAX_MS = 7 * 86_400_000;
const ROTATION_INTERVAL_MAX_MS = 30 * 86_400_000;

/**
 * All corpus coordination over one SQLite. Every method runs synchronously, so each is
 * atomic on a single-threaded actor without further locking.
 */
export class CoordinatorCore {
  readonly #sql: SqlStore;
  readonly #clock: Clock;

  constructor(sql: SqlStore, clock: Clock) {
    this.#sql = sql;
    this.#clock = clock;
    migrate(sql, "kiwi_coordinator", COORDINATOR_SCHEMA);
  }

  dispatch(request: CoordinatorRequest): Promise<RpcResult<unknown>> {
    return rpcResult<unknown>(() => {
      assertRpcVersion(request);
      assertCorpusName(request.corpus);
      this.#bind(request.corpus);
      switch (request.op) {
        case "acquireLease":
          return this.acquireLease(request.holder, request.ttlMs);
        case "renewLease":
          return this.renewLease(request.lease, request.ttlMs);
        case "releaseLease":
          return this.releaseLease(request.lease);
        case "head":
          return this.head();
        case "publish":
          return this.publish(request.request);
        case "reroot":
          return this.reroot(request.request);
        case "manifestOf":
          return this.manifestOf(request.commit);
        case "history":
          return this.history(request.before, request.limit);
        case "resolveRev":
          return this.resolveRev(request.rev);
        case "secret":
          return this.secret(request.name);
        case "rotateSecret":
          return this.rotateSecret(request.name, request.keepMs);
        case "putNote":
          return this.putNote(request.key, request.note, request.nonce);
        case "note":
          return this.note(request.key);
        case "putLintState":
          this.putLintState(request.manifest, request.stateKey);
          return null;
        case "lintState":
          return this.lintState(request.manifest);
        case "addFeedback":
          return this.addFeedback(request.entry);
        case "listFeedback":
          return this.listFeedback(request.after, request.limit);
        case "addGaps":
          return this.addGaps(request.entries);
        case "listGaps":
          return this.listGaps(request.after, request.limit);
        case "putToken":
          return this.putToken(request.token);
        case "verifyToken":
          return this.verifyToken(request.id, request.secretHash);
        case "session":
          return this.session(request.token);
        case "notePublished":
          return this.notePublished(request.names, request.complete);
        case "revokeToken":
          return this.revokeToken(request.id);
        case "listTokens":
          return this.listTokens(request.owner);
        case "rotateToken":
          return this.rotateToken(request.rotation);
        case "deny":
          this.deny(request.subject, request.until, request.reason);
          return null;
        case "allow":
          return this.allow(request.subject);
        case "denied":
          return this.denied(request.subjects);
        case "claim":
          return this.claim(request.key, request.until);
        case "anchorAudit":
          return this.anchorAudit(request.shard, request.receipt);
        case "anchors":
          return this.anchors(request.shard, request.afterSeq, request.limit);
        default:
          throw new PortError("invalid_argument", UNKNOWN_COORDINATOR_OPERATION);
      }
    });
  }

  #bind(corpus: string): void {
    const row = this.#sql.exec("SELECT corpus FROM corpus_identity")[0];
    if (row === undefined) {
      this.#sql.exec("INSERT INTO corpus_identity (id, corpus) VALUES (1, ?)", corpus);
    } else if (row.corpus !== corpus) {
      throw new PortError("misrouted", `this coordinator is ${String(row.corpus)}`);
    }
  }

  // --- Lease. ---

  acquireLease(holder: string, ttlMs: number): Lease | null {
    checkHolder(holder);
    checkTtl(ttlMs);
    return this.#sql.transaction(() => {
      const now = this.#clock.now();
      const current = this.#lease();
      if (current !== null && current.expiresAt > now && current.holder !== holder) {
        return null;
      }
      const lease = { holder, token: this.#nextLeaseToken(), expiresAt: now + ttlMs };
      this.#writeLease(lease);
      return lease;
    });
  }

  renewLease(lease: Lease, ttlMs: number): Lease | null {
    checkTtl(ttlMs);
    return this.#sql.transaction(() => {
      if (!this.#isLive(lease)) {
        return null;
      }
      const renewed = {
        holder: lease.holder,
        token: lease.token,
        expiresAt: this.#clock.now() + ttlMs,
      };
      this.#writeLease(renewed);
      return renewed;
    });
  }

  releaseLease(lease: Lease): boolean {
    return (
      this.#sql.exec(
        "DELETE FROM lease WHERE token = ? AND holder = ? RETURNING token",
        lease.token,
        lease.holder,
      ).length > 0
    );
  }

  #lease(): Lease | null {
    const row = this.#sql.exec("SELECT holder, token, expires_at FROM lease")[0];
    return row === undefined
      ? null
      : {
          holder: asString(row.holder),
          token: asNumber(row.token),
          expiresAt: asNumber(row.expires_at),
        };
  }

  #isLive(lease: Lease): boolean {
    const current = this.#lease();
    return (
      current !== null &&
      current.token === lease.token &&
      current.holder === lease.holder &&
      current.expiresAt > this.#clock.now()
    );
  }

  #nextLeaseToken(): number {
    const row = this.#sql.exec(
      "INSERT INTO lease_counter (id, last) VALUES (1, 1) " +
        "ON CONFLICT (id) DO UPDATE SET last = last + 1 RETURNING last",
    )[0];
    return asNumber(row?.last);
  }

  #writeLease(lease: Lease): void {
    this.#sql.exec(
      "INSERT INTO lease (id, holder, token, expires_at) VALUES (1, ?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, token = excluded.token, expires_at = excluded.expires_at",
      lease.holder,
      lease.token,
      lease.expiresAt,
    );
  }

  // --- Pointer. ---

  head(): Pointer | null {
    const row = this.#sql.exec(
      "SELECT generation, commit_id, manifest, published_at, governance FROM pointers ORDER BY generation DESC LIMIT 1",
    )[0];
    return row === undefined ? null : pointer(row);
  }

  publish(request: PublishRequest): PublishResult {
    checkCommit(request.commit);
    assertBlobKey(request.manifest);
    checkGovernance(request.governance);
    if (request.from !== null) {
      checkCommit(request.from);
    }
    for (const commit of request.lineage) {
      checkCommit(commit);
    }
    check(request.lineage.length <= 100_000, "a lineage lists at most 100000 commits");
    return this.#sql.transaction(() => {
      const head = this.head();
      if (!this.#isLive(request.lease)) {
        return { ok: false, reason: "lease", head };
      }
      if ((head?.commit ?? null) !== request.from) {
        return { ok: false, reason: "conflict", head };
      }
      if (head !== null && !descends(request.commit, request.lineage, head.commit)) {
        return { ok: false, reason: "not_descendant", head };
      }
      if (request.commit !== head?.commit && this.manifestOf(request.commit) !== null) {
        return { ok: false, reason: "not_descendant", head };
      }
      return {
        ok: true,
        pointer: this.#advance(request.commit, request.manifest, null, request.governance ?? null),
      };
    });
  }

  reroot(request: RerootRequest): PublishResult {
    checkCommit(request.commit);
    assertBlobKey(request.manifest);
    checkGovernance(request.governance);
    check(request.reason.length > 0 && request.reason.length <= 1000, "a reroot states a reason");
    return this.#sql.transaction(() => {
      const head = this.head();
      if (!this.#isLive(request.lease)) {
        return { ok: false, reason: "lease", head };
      }
      if ((head?.commit ?? null) !== request.from) {
        return { ok: false, reason: "conflict", head };
      }
      return {
        ok: true,
        pointer: this.#advance(
          request.commit,
          request.manifest,
          request.reason,
          request.governance ?? null,
        ),
      };
    });
  }

  #advance(
    commit: string,
    manifest: string,
    rerootReason: string | null,
    governance: string | null,
  ): Pointer {
    const row = this.#sql.exec(
      "INSERT INTO pointers (generation, commit_id, manifest, published_at, reroot_reason, governance) " +
        "VALUES ((SELECT coalesce(max(generation), 0) + 1 FROM pointers), ?, ?, ?, ?, ?) " +
        "RETURNING generation, commit_id, manifest, published_at, governance",
      commit,
      manifest,
      this.#clock.now(),
      rerootReason,
      governance,
    )[0];
    if (row === undefined) {
      throw new Error("pointer insert returned nothing");
    }
    return pointer(row);
  }

  resolveRev(rev: string): RevSnapshot | null {
    check(/^[0-9a-f]{7,64}$/.test(rev), "a rev is 7 to 64 lowercase hex digits");
    // The served lineage starts at the last reroot (a force-push); before it, another branch.
    const floor = asNumber(
      this.#sql.exec(
        "SELECT coalesce(max(generation), 0) AS g FROM pointers WHERE reroot_reason IS NOT NULL",
      )[0]?.g,
    );
    // Hex digits sort below `g`, so the range holds exactly the commits `rev` begins. Two
    // distinct commits are enough to know `rev` is ambiguous, however often each was
    // published; the (commit_id, generation) index walks them in commit order.
    const commits = this.#sql.exec(
      "SELECT DISTINCT commit_id FROM pointers WHERE commit_id >= ? AND commit_id < ? " +
        "AND generation >= ? ORDER BY commit_id LIMIT 2",
      rev,
      `${rev}g`,
      floor,
    );
    const only = commits.length === 1 ? commits[0] : undefined;
    if (only === undefined) {
      return null;
    }
    const commit = asString(only.commit_id);
    const newest = this.#sql.exec(
      "SELECT manifest FROM pointers WHERE commit_id = ? AND generation >= ? " +
        "ORDER BY generation DESC LIMIT 1",
      commit,
      floor,
    )[0];
    return newest === undefined ? null : { commit, manifest: asString(newest.manifest) };
  }

  secret(name: SecretName): KeptSecret {
    check(SECRET_NAMES.includes(name), `unknown secret ${String(name)}`);
    return this.#sql.transaction(() => {
      const row = this.#sql.exec(
        "SELECT current, previous, previous_until FROM secrets WHERE name = ?",
        name,
      )[0];
      if (row === undefined) {
        const current = toHex(crypto.getRandomValues(new Uint8Array(32)));
        this.#sql.exec("INSERT INTO secrets (name, current) VALUES (?, ?)", name, current);
        return { current, previous: null };
      }
      const until = row.previous_until === null ? 0 : asNumber(row.previous_until);
      return {
        current: asString(row.current),
        previous:
          row.previous === null || until <= this.#clock.now() ? null : asString(row.previous),
      };
    });
  }

  rotateSecret(name: SecretName, keepMs: number): KeptSecret {
    check(SECRET_NAMES.includes(name), `unknown secret ${String(name)}`);
    check(
      Number.isSafeInteger(keepMs) && keepMs >= 0 && keepMs <= MAX_SECRET_KEEP_MS,
      "a secret is kept 0 to 30 days after its rotation",
    );
    return this.#sql.transaction(() => {
      const before = this.secret(name);
      const current = toHex(crypto.getRandomValues(new Uint8Array(32)));
      this.#sql.exec(
        "UPDATE secrets SET current = ?, previous = ?, previous_until = ? WHERE name = ?",
        current,
        before.current,
        this.#clock.now() + keepMs,
        name,
      );
      return { current, previous: keepMs === 0 ? null : before.current };
    });
  }

  manifestOf(commit: string): string | null {
    checkCommit(commit);
    const row = this.#sql.exec(
      "SELECT manifest FROM pointers WHERE commit_id = ? ORDER BY generation DESC LIMIT 1",
      commit,
    )[0];
    return row === undefined ? null : asString(row.manifest);
  }

  history(before: number | null, limit: number): Pointer[] {
    checkLimit(limit, 1000);
    return this.#sql
      .exec(
        "SELECT generation, commit_id, manifest, published_at, governance FROM pointers " +
          "WHERE generation < ? ORDER BY generation DESC LIMIT ?",
        before ?? Number.MAX_SAFE_INTEGER,
        limit,
      )
      .map(pointer);
  }

  // --- Lint state. ---

  // --- Audit notes. ---

  putNote(key: string, note: string, nonce: string): boolean {
    check(key.length >= 1 && key.length <= 256, "a note key is 1 to 256 characters");
    check(note.length <= 64 * 1024, "a note is at most 64 KiB");
    check(/^[0-9a-f]{16,128}$/.test(nonce), "a note's nonce is 16 to 128 hex digits");
    return (
      this.#sql.exec(
        "INSERT INTO notes (key, note, nonce, at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING RETURNING key",
        key,
        note,
        nonce,
        this.#clock.now(),
      ).length === 1
    );
  }

  note(key: string): AuditNote | null {
    const row = this.#sql.exec("SELECT note, nonce, at FROM notes WHERE key = ?", key)[0];
    return row === undefined
      ? null
      : { note: asString(row.note), nonce: asString(row.nonce), at: asNumber(row.at) };
  }

  putLintState(manifest: string, stateKey: string): void {
    assertBlobKey(manifest);
    assertBlobKey(stateKey);
    this.#sql.exec(
      "INSERT INTO lint_state (manifest, state_key) VALUES (?, ?) " +
        "ON CONFLICT (manifest) DO UPDATE SET state_key = excluded.state_key",
      manifest,
      stateKey,
    );
  }

  lintState(manifest: string): string | null {
    const row = this.#sql.exec("SELECT state_key FROM lint_state WHERE manifest = ?", manifest)[0];
    return row === undefined ? null : asString(row.state_key);
  }

  // --- Feedback. ---

  addFeedback(entry: FeedbackInput): boolean {
    check(/^[A-Za-z0-9._:-]{1,128}$/.test(entry.id), "a feedback id is 1 to 128 safe characters");
    check(
      entry.principal.length > 0 && entry.principal.length <= 256,
      "feedback names its principal",
    );
    const data = JSON.stringify(entry.data);
    check(data.length <= 64 * 1024, "feedback data is at most 64 KiB");
    return (
      this.#sql.exec(
        "INSERT INTO feedback (id, principal, data, at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id",
        entry.id,
        entry.principal,
        data,
        this.#clock.now(),
      ).length > 0
    );
  }

  listFeedback(after: string | null, limit: number): Feedback[] {
    checkLimit(limit, 1000);
    const afterSeq =
      after === null
        ? 0
        : asNumber(this.#sql.exec("SELECT seq FROM feedback WHERE id = ?", after)[0]?.seq ?? 0);
    return this.#sql
      .exec(
        "SELECT id, principal, data, at FROM feedback WHERE seq > ? ORDER BY seq LIMIT ?",
        afterSeq,
        limit,
      )
      .map((row) => ({
        id: asString(row.id),
        principal: asString(row.principal),
        data: parseJson(asString(row.data)),
        at: asNumber(row.at),
      }));
  }

  // --- Knowledge gaps. ---

  addGaps(entries: readonly GapInput[]): number {
    check(entries.length <= 64, "at most 64 gaps at once");
    let added = 0;
    for (const entry of entries) {
      check(/^[A-Za-z0-9._:-]{1,160}$/.test(entry.id), "a gap id is 1 to 160 safe characters");
      check(entry.key.length > 0 && entry.key === gapKey(entry.key), "a gap key is a folded query");
      check(entry.query.length > 0 && entry.query.length <= 2_000, "a gap's query is 1 to 2000");
      check(GAP_KINDS.includes(entry.kind), "a gap is missing, wrong or no_results");
      check(
        entry.classes.length <= 4_096 && entry.classes.every((c) => /^[0-9a-f]{32}$/.test(c)),
        "a gap's classes are class ids",
      );
      check(entry.snapshot.length <= 128, "a gap names its snapshot");
      if (
        this.#sql.exec(
          "INSERT INTO gap_occurrences (id) VALUES (?) ON CONFLICT (id) DO NOTHING RETURNING id",
          entry.id,
        ).length === 0
      ) {
        continue;
      }
      const now = this.#clock.now();
      const row = this.#sql.exec("SELECT classes FROM gaps WHERE key = ?", entry.key)[0];
      const classes = [
        ...new Set([
          ...(row === undefined ? [] : (parseJson(asString(row.classes)) as string[])),
          ...entry.classes,
        ]),
      ].sort();
      const counts = GAP_KINDS.map((kind) => (kind === entry.kind ? 1 : 0));
      if (row === undefined) {
        this.#sql.exec(
          "INSERT INTO gaps (key, query, classes, missing, wrong, no_results, first_at, last_at, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          entry.key,
          entry.query,
          JSON.stringify(classes),
          ...counts,
          now,
          now,
          entry.snapshot,
        );
      } else {
        this.#sql.exec(
          "UPDATE gaps SET query = ?, classes = ?, missing = missing + ?, wrong = wrong + ?, no_results = no_results + ?, last_at = ?, snapshot = ? WHERE key = ?",
          entry.query,
          JSON.stringify(classes),
          ...counts,
          now,
          entry.snapshot,
          entry.key,
        );
      }
      added += 1;
    }
    return added;
  }

  listGaps(after: number, limit: number): Gap[] {
    checkLimit(limit, 1000);
    check(Number.isInteger(after) && after >= 0, "after is a gap number");
    return this.#sql
      .exec("SELECT * FROM gaps WHERE seq > ? ORDER BY seq LIMIT ?", after, limit)
      .map((row) => ({
        seq: asNumber(row.seq),
        key: asString(row.key),
        query: asString(row.query),
        counts: {
          missing: asNumber(row.missing),
          wrong: asNumber(row.wrong),
          no_results: asNumber(row.no_results),
        },
        classes: parseJson(asString(row.classes)) as string[],
        firstAt: asNumber(row.first_at),
        lastAt: asNumber(row.last_at),
        snapshot: asString(row.snapshot),
      }));
  }

  // --- Tokens. ---

  putToken(token: TokenInput): boolean {
    check(TOKEN_ID.test(token.id), "a token id is 24 hex characters");
    check(HEX64.test(token.secretHash), "a token secret hash is SHA-256 hex");
    check(token.owner.length > 0 && token.owner.length <= 256, "a token has an owner");
    check(token.kind === "personal" || token.kind === "agent", "a token is personal or agent");
    check(
      token.scopes.length > 0 && token.scopes.every((s) => SCOPE_PATTERN.test(s)),
      "invalid token scopes",
    );
    const issuer = token.issuer ?? null;
    const issuedVia = token.issuedVia ?? null;
    check(
      issuer === null || (token.kind === "agent" && issuer.length > 0 && issuer.length <= 256),
      "only an agent's token has an issuer",
    );
    check(
      issuedVia === null || (issuer !== null && ISSUED_VIA.test(issuedVia)),
      "a token is issued through grant:<id>, token:<id> or stdio",
    );
    const now = this.#clock.now();
    check(
      Number.isSafeInteger(token.expiresAt) && token.expiresAt > now,
      "a token expires in the future",
    );
    if (token.kind === "personal") {
      check(token.expiresAt - now <= 90 * 86_400_000, "a personal token lives at most 90 days");
    }
    return (
      this.#sql.exec(
        "INSERT INTO tokens (id, secret_hash, owner, kind, scopes, created_at, expires_at, issuer, issued_via, family) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id",
        token.id,
        token.secretHash,
        token.owner,
        token.kind,
        JSON.stringify(token.scopes),
        now,
        token.expiresAt,
        issuer,
        issuedVia,
        token.kind === "agent" ? token.id : null,
      ).length > 0
    );
  }

  verifyToken(id: string, secretHash: string): TokenRecord | null {
    return this.#verify(id, secretHash).record;
  }

  /**
   * Verifies a presented token. A rotated token presented after it stopped (its overlap
   * over) is refused like an expired one and answered as `retired`: a session or a process
   * that held it longer than the overlap is a stale holder, not a theft, so its family stays;
   * only rotating it again is a reuse ({@link rotateToken}). A superseded token is another
   * matter: its holder never received it, so presenting it revokes the family.
   */
  #verify(
    id: string,
    secretHash: string,
  ): {
    readonly record: TokenRecord | null;
    readonly retired: TokenRetired | null;
    readonly superseded: TokenReuse | null;
  } {
    const none = { record: null, retired: null, superseded: null };
    const row = this.#sql.exec(
      `SELECT secret_hash, ${TOKEN_COLUMNS} FROM tokens WHERE id = ?`,
      id,
    )[0];
    const now = this.#clock.now();
    if (row === undefined || !timingSafeEqual(asString(row.secret_hash), secretHash)) {
      return none;
    }
    const family = asOptionalString(row.family) ?? id;
    if (row.superseded_at !== null) {
      const revoked = this.#revokeFamily(family, `superseded token ${id} presented`);
      return {
        ...none,
        superseded:
          revoked.length === 0 ? null : { token: id, owner: asString(row.owner), family, revoked },
      };
    }
    const stopped = row.revoked_at !== null || asNumber(row.expires_at) <= now;
    if (stopped && row.rotated_at !== null) {
      return {
        ...none,
        retired: {
          token: id,
          owner: asString(row.owner),
          family,
          rotatedAt: asNumber(row.rotated_at),
          successor: asOptionalString(row.successor),
          successorUsed: this.#chainUsed(asOptionalString(row.successor)),
        },
      };
    }
    if (stopped || this.denied([`token:${id}`]).length > 0) {
      return none;
    }
    this.#sql.exec("UPDATE tokens SET last_used_at = ? WHERE id = ?", now, id);
    return { ...none, record: { ...tokenRecord(row), lastUsedAt: now } };
  }

  /** Whether `first` or any token its chain was rotated into has been used. */
  #chainUsed(first: string | null): boolean {
    let next = first;
    for (let step = 0; next !== null && step < CHAIN_MAX; step += 1) {
      const row = this.#sql.exec(
        "SELECT last_used_at, successor FROM tokens WHERE id = ?",
        next,
      )[0];
      if (row === undefined) {
        return false;
      }
      if (row.last_used_at !== null) {
        return true;
      }
      next = asOptionalString(row.successor);
    }
    return false;
  }

  /** Revokes every live token of a family; resolves the ids it revoked. */
  #revokeFamily(family: string, reason: string): string[] {
    return this.#sql.transaction(() => {
      const now = this.#clock.now();
      const rows = this.#sql.exec(
        "UPDATE tokens SET revoked_at = ? WHERE (family = ? OR id = ?) AND revoked_at IS NULL AND expires_at > ? RETURNING id, expires_at",
        now,
        family,
        family,
        now,
      );
      for (const row of rows) {
        this.deny(`token:${asString(row.id)}`, asNumber(row.expires_at), reason);
      }
      return rows.map((row) => asString(row.id)).sort();
    });
  }

  session(token: { readonly id: string; readonly secretHash: string } | null): Session {
    if (token !== null) {
      check(
        typeof token.id === "string" && typeof token.secretHash === "string",
        "a session's token is an id and a secret hash",
      );
    }
    const pointer = this.head();
    const verified =
      token === null
        ? { record: null, retired: null, superseded: null }
        : this.#verify(token.id, token.secretHash);
    const rows = this.#sql.exec(
      `SELECT subject FROM deny_list WHERE until > ? AND (${CALLER_SUBJECT_PREFIXES.map(
        () => "substr(subject, 1, ?) = ?",
      ).join(" OR ")}) ORDER BY subject LIMIT ?`,
      this.#clock.now(),
      ...CALLER_SUBJECT_PREFIXES.flatMap((prefix) => [prefix.length, prefix]),
      SESSION_DENIED_LIMIT + 1,
    );
    const known = this.#sql.exec("SELECT 1 AS known FROM published_records_known").length > 0;
    return {
      pointer,
      token: verified.record,
      retired: verified.retired,
      superseded: verified.superseded,
      denied: rows.length > SESSION_DENIED_LIMIT ? null : rows.map((row) => asString(row.subject)),
      published: known
        ? this.#sql
            .exec("SELECT name FROM published_records ORDER BY name")
            .map((row) => asString(row.name))
        : null,
    };
  }

  notePublished(names: readonly string[], complete: boolean): null {
    check(Array.isArray(names) && names.length <= 256, "note at most 256 record corpora at once");
    for (const name of names) {
      assertCorpusName(name);
    }
    this.#sql.transaction(() => {
      for (const name of names) {
        this.#sql.exec(
          "INSERT INTO published_records (name) VALUES (?) ON CONFLICT (name) DO NOTHING",
          name,
        );
      }
      if (complete) {
        this.#sql.exec(
          "INSERT INTO published_records_known (id) VALUES (1) ON CONFLICT (id) DO NOTHING",
        );
      }
    });
    return null;
  }

  revokeToken(id: string): boolean {
    return this.#sql.transaction(() => {
      const now = this.#clock.now();
      const row = this.#sql.exec(
        "UPDATE tokens SET revoked_at = coalesce(revoked_at, ?) WHERE id = ? RETURNING expires_at, family",
        now,
        id,
      )[0];
      if (row === undefined) {
        return false;
      }
      this.deny(`token:${id}`, asNumber(row.expires_at), "revoked");
      const family = asOptionalString(row.family);
      if (family !== null) {
        this.#revokeFamily(family, `revoked with ${id}`);
      }
      // What this token issued goes with it, for good: the deny entry above ends with the
      // token's own expiry, and an agent token it issued may live longer.
      const issued = this.#sql.exec(
        "SELECT DISTINCT coalesce(family, id) AS family FROM tokens WHERE issued_via = ? AND revoked_at IS NULL",
        `token:${id}`,
      );
      for (const entry of issued) {
        this.#revokeFamily(asString(entry.family), `issued through revoked token ${id}`);
      }
      return true;
    });
  }

  listTokens(owner: string | null): TokenRecord[] {
    const rows =
      owner === null
        ? this.#sql.exec(`SELECT ${TOKEN_COLUMNS} FROM tokens ORDER BY created_at, id`)
        : this.#sql.exec(
            `SELECT ${TOKEN_COLUMNS} FROM tokens WHERE owner = ? ORDER BY created_at, id`,
            owner,
          );
    return rows.map(tokenRecord);
  }

  rotateToken(rotation: TokenRotationInput): TokenRotation {
    const { successor } = rotation;
    check(TOKEN_ID.test(rotation.id), "a token id is 24 hex characters");
    check(
      typeof successor === "object" &&
        successor !== null &&
        TOKEN_ID.test(successor.id) &&
        successor.id !== rotation.id &&
        HEX64.test(successor.secretHash),
      "a successor is a new token id and its secret hash",
    );
    check(
      rotation.issuer === null ||
        (typeof rotation.issuer === "string" &&
          rotation.issuer.length > 0 &&
          rotation.issuer.length <= 256),
      "an issuer is a principal id",
    );
    check(
      Number.isSafeInteger(rotation.overlapMs) &&
        rotation.overlapMs >= 0 &&
        rotation.overlapMs <= ROTATION_OVERLAP_MAX_MS,
      "a rotation's overlap is 0 to 7 days",
    );
    check(
      Number.isSafeInteger(rotation.intervalMs) &&
        rotation.intervalMs >= 0 &&
        rotation.intervalMs <= ROTATION_INTERVAL_MAX_MS,
      "a rotation's interval is 0 to 30 days",
    );
    const now = this.#clock.now();
    check(
      Number.isSafeInteger(successor.expiresAt) &&
        successor.expiresAt > now &&
        successor.expiresAt - now <= TOKEN_MAX_MS,
      "a successor expires within a year",
    );
    return this.#sql.transaction((): TokenRotation => {
      const row = this.#sql.exec(
        `SELECT ${TOKEN_COLUMNS} FROM tokens WHERE id = ?`,
        rotation.id,
      )[0];
      if (row === undefined || asString(row.kind) !== "agent" || row.superseded_at !== null) {
        return { outcome: "refused", reason: "not_rotatable" };
      }
      const presented = tokenRecord(row);
      const family = presented.family ?? presented.id;
      const live = presented.revokedAt === null && presented.expiresAt > now;
      const issuer = presented.issuer ?? rotation.issuer;
      let superseded: string | null = null;
      if (presented.rotatedAt !== null && presented.rotatedAt !== undefined) {
        // Rotated already, and presented to rotate again. Once a later token of its chain has
        // been used, a second party holds this one: the family goes, whether or not this one
        // still works. Otherwise, while it still works, the answer that carried its successor
        // was lost: that successor, never used, is superseded below (presenting it later, to
        // anything, revokes the family). After its overlap it is merely retired.
        if (this.#chainUsed(presented.successor ?? null)) {
          return {
            outcome: "reused",
            reuse: {
              token: presented.id,
              owner: presented.owner,
              family,
              revoked: this.#revokeFamily(family, `reuse of rotated token ${presented.id}`),
            },
          };
        }
        const next =
          presented.successor === null || presented.successor === undefined
            ? undefined
            : this.#sql.exec(
                "SELECT revoked_at, rotated_at FROM tokens WHERE id = ?",
                presented.successor,
              )[0];
        if (!live || next === undefined || next.revoked_at !== null || next.rotated_at !== null) {
          return { outcome: "refused", reason: "not_rotatable" };
        }
        // Every refusal comes before the first write, so a refusal changes nothing.
        if (issuer === null) {
          return { outcome: "refused", reason: "no_issuer" };
        }
        superseded = presented.successor ?? null;
        this.#sql.exec(
          "UPDATE tokens SET revoked_at = ?, superseded_at = ? WHERE id = ?",
          now,
          now,
          superseded,
        );
      } else if (!live) {
        return { outcome: "refused", reason: "not_rotatable" };
      } else if (family !== presented.id && now - presented.createdAt < rotation.intervalMs) {
        return { outcome: "too_soon", rotatesAt: presented.createdAt + rotation.intervalMs };
      } else if (issuer === null) {
        return { outcome: "refused", reason: "no_issuer" };
      }
      const inserted = this.#sql.exec(
        "INSERT INTO tokens (id, secret_hash, owner, kind, scopes, created_at, expires_at, issuer, issued_via, family) " +
          "VALUES (?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id",
        successor.id,
        successor.secretHash,
        presented.owner,
        JSON.stringify(presented.scopes),
        now,
        successor.expiresAt,
        issuer,
        presented.issuedVia ?? null,
        family,
      );
      check(inserted.length > 0, "the successor's id exists");
      // The overlap runs from the first rotation: a superseded answer does not extend it.
      const stops =
        presented.rotatedAt === null || presented.rotatedAt === undefined
          ? Math.min(presented.expiresAt, now + rotation.overlapMs)
          : presented.expiresAt;
      this.#sql.exec(
        "UPDATE tokens SET family = ?, rotated_at = coalesce(rotated_at, ?), successor = ?, expires_at = ? WHERE id = ?",
        family,
        now,
        successor.id,
        stops,
        presented.id,
      );
      const read = (id: string): TokenRecord => {
        const found = this.#sql.exec(`SELECT ${TOKEN_COLUMNS} FROM tokens WHERE id = ?`, id)[0];
        check(found !== undefined, "a rotated token is stored");
        return tokenRecord(found);
      };
      return {
        outcome: "rotated",
        token: read(successor.id),
        replaced: read(presented.id),
        superseded,
      };
    });
  }

  // --- Deny-list. ---

  deny(subject: string, until: number, reason: string): void {
    check(SUBJECT_PATTERN.test(subject), `invalid subject: ${subject}`);
    check(Number.isSafeInteger(until), "deny until a time");
    check(reason.length <= 1000, "a reason is at most 1000 characters");
    this.#sql.exec(
      "INSERT INTO deny_list (subject, until, reason) VALUES (?, ?, ?) " +
        "ON CONFLICT (subject) DO UPDATE SET until = max(until, excluded.until), reason = excluded.reason",
      subject,
      until,
      reason,
    );
  }

  allow(subject: string): boolean {
    return (
      this.#sql.exec("DELETE FROM deny_list WHERE subject = ? RETURNING subject", subject).length >
      0
    );
  }

  denied(subjects: readonly string[]): string[] {
    check(subjects.length <= 100, "check at most 100 subjects at once");
    const now = this.#clock.now();
    return subjects.filter(
      (subject) =>
        this.#sql.exec(
          "SELECT 1 AS hit FROM deny_list WHERE subject = ? AND until > ?",
          subject,
          now,
        ).length > 0,
    );
  }

  // --- Single-use ids. ---

  claim(key: string, until: number): boolean {
    check(key.length >= 1 && key.length <= 256, "a claim key is 1 to 256 characters");
    check(Number.isSafeInteger(until), "claim until a time");
    const now = this.#clock.now();
    return this.#sql.transaction(() => {
      // Expired claims are swept a few at a time, so the table stays bounded without a task.
      this.#sql.exec(
        "DELETE FROM claims WHERE key IN (SELECT key FROM claims WHERE until <= ? LIMIT ?)",
        now,
        CLAIMS_SWEPT_PER_CLAIM,
      );
      const inserted = this.#sql.exec(
        "INSERT INTO claims (key, until) VALUES (?, ?) ON CONFLICT (key) DO NOTHING RETURNING key",
        key,
        until,
      );
      return inserted.length > 0;
    });
  }

  // --- Audit anchors. ---

  anchorAudit(shard: number, receipt: AuditReceipt): AnchorResult {
    check(Number.isInteger(shard) && shard >= 0 && shard < 65_536, "shard is 0 to 65535");
    return this.#sql.transaction(() => {
      const last = this.#sql.exec(
        "SELECT seq, chain FROM anchors WHERE shard = ? ORDER BY seq DESC LIMIT 1",
        shard,
      )[0];
      const lastSeq = last === undefined ? 0 : asNumber(last.seq);
      const lastChain = last === undefined ? GENESIS_CHAIN : asString(last.chain);
      if (receipt.seq <= lastSeq) {
        const existing = this.#sql.exec(
          "SELECT chain FROM anchors WHERE shard = ? AND seq = ?",
          shard,
          receipt.seq,
        )[0];
        return existing !== undefined && existing.chain === receipt.chain
          ? { ok: true, duplicate: true }
          : { ok: false, reason: "fork", expectedSeq: lastSeq + 1 };
      }
      if (receipt.seq !== lastSeq + 1) {
        return { ok: false, reason: "gap", expectedSeq: lastSeq + 1 };
      }
      if (receipt.prevChain !== lastChain) {
        return { ok: false, reason: "fork", expectedSeq: lastSeq + 1 };
      }
      if (!receiptIsConsistent(receipt)) {
        return { ok: false, reason: "inconsistent", expectedSeq: lastSeq + 1 };
      }
      this.#sql.exec(
        "INSERT INTO anchors (shard, seq, count, root, prev_chain, chain, anchored_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        shard,
        receipt.seq,
        receipt.count,
        receipt.root,
        receipt.prevChain,
        receipt.chain,
        this.#clock.now(),
      );
      return { ok: true, duplicate: false };
    });
  }

  anchors(shard: number, afterSeq: number, limit: number): AuditReceipt[] {
    checkLimit(limit, 1000);
    return this.#sql
      .exec(
        "SELECT seq, count, root, prev_chain, chain FROM anchors WHERE shard = ? AND seq > ? ORDER BY seq LIMIT ?",
        shard,
        afterSeq,
        limit,
      )
      .map((row) => ({
        seq: asNumber(row.seq),
        count: asNumber(row.count),
        root: asString(row.root),
        prevChain: asString(row.prev_chain),
        chain: asString(row.chain),
      }));
  }
}

/** Whether `lineage` (parent first) leads from `commit` back to `served`. */
function descends(commit: string, lineage: readonly string[], served: string): boolean {
  if (commit === served) {
    return lineage.length === 0;
  }
  return (
    lineage.length > 0 &&
    lineage.at(-1) === served &&
    !lineage.includes(commit) &&
    new Set(lineage).size === lineage.length
  );
}

function pointer(row: SqlRow): Pointer {
  return {
    commit: asString(row.commit_id),
    manifest: asString(row.manifest),
    generation: asNumber(row.generation),
    publishedAt: asNumber(row.published_at),
    governance: asOptionalString(row.governance),
  };
}

function tokenRecord(row: SqlRow): TokenRecord {
  return {
    id: asString(row.id),
    owner: asString(row.owner),
    kind: asString(row.kind) === "agent" ? "agent" : "personal",
    scopes: JSON.parse(asString(row.scopes)) as string[],
    createdAt: asNumber(row.created_at),
    expiresAt: asNumber(row.expires_at),
    lastUsedAt: asOptionalNumber(row.last_used_at),
    revokedAt: asOptionalNumber(row.revoked_at),
    issuer: asOptionalString(row.issuer),
    issuedVia: asOptionalString(row.issued_via),
    family: asOptionalString(row.family),
    rotatedAt: asOptionalNumber(row.rotated_at),
    successor: asOptionalString(row.successor),
    supersededAt: asOptionalNumber(row.superseded_at),
  };
}

function checkGovernance(governance: string | null | undefined): void {
  check(
    governance === undefined || governance === null || HEX64.test(governance),
    "a governance hash is 64 hex digits",
  );
}

function checkCommit(commit: string): void {
  check(COMMIT_PATTERN.test(commit), `invalid commit id: ${commit}`);
}

function checkHolder(holder: string): void {
  check(holder.length > 0 && holder.length <= 256, "a lease holder is 1 to 256 characters");
}

function checkTtl(ttlMs: number): void {
  check(
    Number.isInteger(ttlMs) && ttlMs >= LEASE_MIN_MS && ttlMs <= LEASE_MAX_MS,
    "a lease lasts 0.1 s to 1 h",
  );
}

function checkLimit(limit: number, max: number): void {
  check(Number.isInteger(limit) && limit >= 1 && limit <= max, `limit is 1 to ${max}`);
}
