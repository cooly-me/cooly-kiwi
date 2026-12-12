/**
 * Errors every port raises for conditions a caller can act on. Each carries a stable `code`
 * so the condition survives a transport (Durable Object RPC, structured clone) that keeps
 * only plain data. Unexpected failures stay ordinary `Error`s.
 */
export type PortErrorCode =
  /** An argument broke the port's contract (bad key, bad name, out-of-range value). */
  | "invalid_argument"
  /** The addressed thing does not exist (a segment not hydrated, a missing secret). */
  | "not_found"
  /** A request arrived in an RPC version this side cannot read. */
  | "rpc_version"
  /** A query named a manifest other than the one the shard serves. */
  | "stale_manifest"
  /** Stored bytes did not match the hash their key names. */
  | "integrity"
  /** A shard or corpus actor was addressed with another actor's identity. */
  | "misrouted"
  /** A write carried a generation older than the one the actor already holds. */
  | "superseded"
  /** The actor holds all it may for now (a full memtable): retry once it has flushed. */
  | "busy"
  /** The actor cannot do this (an engine or plugins it was not given): ask another way. */
  | "unsupported";

export class PortError extends Error {
  override readonly name = "PortError";

  constructor(
    readonly code: PortErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** The wire form of a {@link PortError}, carried inside RPC responses. */
export interface WirePortError {
  readonly code: PortErrorCode;
  readonly message: string;
}

export function toWireError(error: PortError): WirePortError {
  return { code: error.code, message: error.message };
}

export function fromWireError(error: WirePortError): PortError {
  return new PortError(error.code, error.message);
}

export function isPortError(error: unknown, code?: PortErrorCode): error is PortError {
  return error instanceof PortError && (code === undefined || error.code === code);
}

/** Fails with `invalid_argument` unless `condition` holds. */
export function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new PortError("invalid_argument", message);
  }
}
