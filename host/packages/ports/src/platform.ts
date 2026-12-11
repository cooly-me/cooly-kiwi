import { PortError, check } from "./errors.js";

// ---------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------

/**
 * Named platform secrets: webhook signing keys, an OpenAI-compatible API key, a GitHub App
 * key. Names are 1 to 64 characters of `A-Z 0-9 _` starting with a letter. A secret is never
 * logged, audited or returned by a tool.
 */
export interface Secrets {
  /** The secret's value, or `null` when it is not set (or set to an empty string). */
  get(name: string): Promise<string | null>;
  /** The secret's value; fails with `not_found` when it is not set. */
  require(name: string): Promise<string>;
}

const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export function assertSecretName(name: string): void {
  check(SECRET_NAME.test(name), `invalid secret name: ${JSON.stringify(name)}`);
}

/** `require` in terms of `get`, for adapters. */
export async function requireSecret(secrets: Pick<Secrets, "get">, name: string): Promise<string> {
  const value = await secrets.get(name);
  if (value === null) {
    throw new PortError("not_found", `secret ${name} is not set`);
  }
  return value;
}

// ---------------------------------------------------------------------------------------
// OAuthKV
// ---------------------------------------------------------------------------------------

/**
 * The storage `@cloudflare/workers-oauth-provider` uses, which is the subset of Workers KV
 * it calls. Cloudflare's KV namespace satisfies it as is; the Node adapter implements it on
 * SQLite with the same semantics:
 *
 * - `get` returns `null` for a missing or expired key; `type: "json"` parses the value.
 * - `put` stores a string with optional `expiration` (seconds since the epoch),
 *   `expirationTtl` (seconds from now) and `metadata` (JSON, at most 1024 bytes).
 * - `list` returns keys with the prefix in ascending order, at most `limit` (default and
 *   maximum 1000), with each key's expiration and metadata; `list_complete` is `false`
 *   while `cursor` continues the listing.
 */
export interface OAuthKV {
  get(key: string, options?: { type: "text" }): Promise<string | null>;
  get<T = unknown>(key: string, options: { type: "json" }): Promise<T | null>;
  put(key: string, value: string, options?: OAuthKVPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list<M = unknown>(options?: OAuthKVListOptions): Promise<OAuthKVListResult<M>>;
}

export interface OAuthKVPutOptions {
  readonly expiration?: number;
  readonly expirationTtl?: number;
  readonly metadata?: unknown;
}

export interface OAuthKVListOptions {
  readonly prefix?: string | null;
  readonly limit?: number;
  readonly cursor?: string | null;
}

export interface OAuthKVKey<M> {
  readonly name: string;
  readonly expiration?: number;
  readonly metadata?: M;
}

export type OAuthKVListResult<M> =
  | { readonly list_complete: false; readonly keys: OAuthKVKey<M>[]; readonly cursor: string }
  | { readonly list_complete: true; readonly keys: OAuthKVKey<M>[] };

/** Workers KV refuses TTLs below a minute; the Node adapter keeps the same rule. */
export const OAUTH_KV_MIN_TTL_SECONDS = 60;

// ---------------------------------------------------------------------------------------
// ForgeCredentials (interface only; implemented by the Kiwi Connect client and by a
// deployment's own GitHub App).
// ---------------------------------------------------------------------------------------

export interface InstallationTokenRequest {
  readonly installationId: number;
  /** Repository names to limit the token to; all of the installation's by default. */
  readonly repositories?: readonly string[];
  /** Permissions to narrow to, e.g. `{ contents: "read" }`. */
  readonly permissions?: Readonly<Record<string, "read" | "write">>;
}

export interface InstallationToken {
  readonly token: string;
  /** Milliseconds since the epoch; at most an hour after issue. */
  readonly expiresAt: number;
}

export interface SignInIdentity {
  readonly provider: "github" | "oidc";
  /** GitHub's numeric user id, or the OIDC subject. */
  readonly subject: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  /** The deployment the assertion was minted for. */
  readonly audience: string;
  readonly expiresAt: number;
}

/**
 * Short-lived credentials towards the forge (GitHub): installation tokens to read trees and
 * open pull requests, and verification of sign-in assertions.
 */
export interface ForgeCredentials {
  /** A token valid for at most an hour, limited to the installation's grant. */
  installationToken(request: InstallationTokenRequest): Promise<InstallationToken>;
  /**
   * Verifies a sign-in assertion (signature, audience, expiry) and returns who signed in.
   * Fails with `invalid_argument` for any assertion it cannot verify.
   */
  verifySignIn(assertion: string): Promise<SignInIdentity>;
}
