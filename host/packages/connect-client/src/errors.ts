/**
 * Every failure this library reports is a `ConnectError` with a stable `code`, so callers
 * branch on the code and never on the message. Messages never carry secrets or tokens.
 */
export type ConnectErrorCode =
  | "invalid_request"
  | "bad_signature"
  | "expired"
  | "replay"
  | "wrong_audience"
  | "unknown_key"
  | "not_registered"
  | "forbidden"
  | "rate_limited"
  | "sign_in_failed"
  | "device_flow_failed"
  | "upstream"
  | "misconfigured";

export class ConnectError extends Error {
  override readonly name = "ConnectError";

  constructor(
    readonly code: ConnectErrorCode,
    message: string,
    /** The HTTP status of the upstream answer, when the failure came from one. */
    readonly status?: number,
  ) {
    super(message);
  }
}
