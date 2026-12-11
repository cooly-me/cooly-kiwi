import { PortError, fromWireError, toWireError, type WirePortError } from "./errors.js";

/**
 * The version of the request and response shapes the shard and corpus actors exchange.
 *
 * On Cloudflare a deployment switches Durable Objects to new code lazily, so for a while a
 * Worker of version N talks to objects of version N−1 and the reverse. Every request carries
 * the version it was written in; an actor reads its own version and the one before it, and
 * answers in the shape the request asked for. A change to a request or response shape bumps
 * this number and keeps reading the previous one for one release.
 */
export const RPC_VERSION = 1;

/** The oldest request version this code still reads. */
export const RPC_MIN_VERSION = Math.max(1, RPC_VERSION - 1);

export interface RpcRequest {
  readonly v: number;
}

export type RpcResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: WirePortError };

export function assertRpcVersion(request: RpcRequest): void {
  if (typeof request.v !== "number" || request.v < RPC_MIN_VERSION || request.v > RPC_VERSION) {
    throw new PortError(
      "rpc_version",
      `request version ${String(request.v)} is outside ${RPC_MIN_VERSION}..${RPC_VERSION}`,
    );
  }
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
