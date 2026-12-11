import { ConnectError, type ConnectErrorCode } from "@kiwi/connect-client";

const BASE_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
});

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "content-type": "application/json", ...headers },
  });
}

const STATUS: Readonly<Record<ConnectErrorCode, number>> = Object.freeze({
  invalid_request: 400,
  bad_signature: 401,
  expired: 401,
  replay: 401,
  wrong_audience: 401,
  unknown_key: 401,
  not_registered: 404,
  forbidden: 403,
  rate_limited: 429,
  sign_in_failed: 400,
  device_flow_failed: 400,
  upstream: 502,
  misconfigured: 500,
});

export interface Failure {
  ok: false;
  error: ConnectErrorCode;
  message: string;
}

export function failure(code: ConnectErrorCode, message: string): Failure {
  return { ok: false, error: code, message };
}

export function toFailure(error: unknown): Failure {
  if (error instanceof ConnectError) return failure(error.code, error.message);
  return failure("upstream", "Connect could not complete the request");
}

export function failureResponse(f: Failure): Response {
  const headers: Record<string, string> = f.error === "rate_limited" ? { "retry-after": "60" } : {};
  return json({ error: f.error, message: f.message }, STATUS[f.error], headers);
}

export function errorResponse(error: unknown): Response {
  return failureResponse(toFailure(error));
}

export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { ...BASE_HEADERS, location } });
}
