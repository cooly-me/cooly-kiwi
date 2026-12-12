import { PortError, fromWireError, toWireError, type WirePortError } from "./errors.js";

/**
 * Versions of the request and response shapes the shard and corpus actors exchange.
 *
 * On Cloudflare a deployment switches Durable Objects to new code lazily, so for a while a
 * new Worker talks to old objects and an old Worker to new objects. Shapes therefore change
 * by expand and contract over two releases:
 *
 * 1. **Expand**: the release reads the new version as well as the current one, and still
 *    sends the current one.
 * 2. **Contract**: the next release sends the new version (every object it can meet reads
 *    it) and keeps reading the old one until no Worker sends it.
 *
 * {@link RPC_RELEASES} records each release's sent and read versions; a test holds every
 * consecutive pair to the rule that each side reads what the other sends.
 */
export interface RpcRelease {
  readonly release: string;
  readonly sends: number;
  readonly reads: readonly number[];
}

export const RPC_RELEASES: readonly RpcRelease[] = Object.freeze([
  Object.freeze({ release: "0.3.0", sends: 1, reads: Object.freeze([1]) }),
]);

/**
 * The operations of version 1, the baseline 0.3.0 (the first release of this server) ships:
 * every actor of a released version answers them. A later release that adds an operation
 * adds it by expand and contract like any shape (its actors first, the callers a release
 * later), and a test holds the actors to this list.
 */
export const RPC_V1_OPERATIONS = Object.freeze({
  shard: Object.freeze([
    "hydrate",
    "activate",
    "status",
    "query",
    "run",
    "ingest",
    "memtable",
    "markFlushed",
    "appendAudit",
    "auditBatches",
    "trimAudit",
  ]),
  coordinator: Object.freeze([
    "acquireLease",
    "renewLease",
    "releaseLease",
    "head",
    "publish",
    "reroot",
    "manifestOf",
    "history",
    "resolveRev",
    "secret",
    "rotateSecret",
    "putNote",
    "note",
    "putLintState",
    "lintState",
    "addFeedback",
    "listFeedback",
    "addGaps",
    "listGaps",
    "putToken",
    "verifyToken",
    "session",
    "notePublished",
    "revokeToken",
    "listTokens",
    "deny",
    "allow",
    "denied",
    "claim",
    "anchorAudit",
    "anchors",
  ]),
});

/**
 * Operations added after version 1, each with the release whose actors first answer it. A
 * caller sends one in that same release only when an older actor's refusal of it (`unknown
 * operation`, while a deployment switches over) is an answer the caller can give: the
 * feature is not available yet, try again later. A test holds the actors to these too.
 */
export const RPC_ADDED_OPERATIONS = Object.freeze({
  shard: Object.freeze([] as { readonly op: string; readonly release: string }[]),
  coordinator: Object.freeze([Object.freeze({ op: "rotateToken", release: "0.3.2" })]),
});

/** The version this code writes requests in. */
export const RPC_VERSION = 1;

/** The versions this code reads. */
export const RPC_READS: readonly number[] = Object.freeze([1]);

export interface RpcRequest {
  readonly v: number;
}

export type RpcResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: WirePortError };

export function assertRpcVersion(request: RpcRequest, reads: readonly number[] = RPC_READS): void {
  if (typeof request.v !== "number" || !reads.includes(request.v)) {
    throw new PortError(
      "rpc_version",
      `request version ${String(request.v)} is not one of ${reads.join(", ")}`,
    );
  }
}

/**
 * Whether two consecutive releases can run side by side: the newer reads what the older
 * sends (old Worker → new object) and the older reads what the newer sends (new Worker →
 * old object).
 */
export function releasesInterlock(older: RpcRelease, newer: RpcRelease): boolean {
  return newer.reads.includes(older.sends) && older.reads.includes(newer.sends);
}

/** Runs an actor operation and folds a {@link PortError} into a transportable result. */
export async function rpcResult<T>(operation: () => Promise<T> | T): Promise<RpcResult<T>> {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    if (error instanceof PortError) {
      return { ok: false, error: toWireError(error) };
    }
    throw error;
  }
}

export function unwrapRpc<T>(result: RpcResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw fromWireError(result.error);
}
