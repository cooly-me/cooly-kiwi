import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import { z } from "zod";
import { ConnectError } from "./errors.js";
import { CLOCK_SKEW_SECONDS } from "./protocol.js";
import type { Clock, Fetch } from "./types.js";

const jwksSchema = z.object({
  keys: z.array(z.object({ kty: z.string(), kid: z.string() }).passthrough()).max(20),
});

const CACHE_MS = 10 * 60 * 1000;
const REFETCH_COOLDOWN_MS = 30 * 1000;

/**
 * Connect's published keys, fetched from its JWKS and cached. An unknown `kid` refetches
 * at most once per cooldown, so a rotated key is picked up without letting a forged `kid`
 * drive a fetch per request.
 */
export class ConnectKeys {
  private keys: JSONWebKeySet | null = null;
  private fetchedAt = 0;

  constructor(
    private readonly jwksUri: string,
    private readonly fetch: Fetch,
    private readonly clock: Clock,
  ) {}

  private async load(force: boolean): Promise<JSONWebKeySet> {
    const now = this.clock.now();
    if (this.keys !== null) {
      const age = now - this.fetchedAt;
      if (age < REFETCH_COOLDOWN_MS || (!force && age < CACHE_MS)) return this.keys;
    }
    // Any failure to read the keys is Connect's (`upstream`), never the token's: the caller
    // answers it as retryable, so a signal is redelivered rather than refused.
    let response: Response;
    try {
      response = await this.fetch(this.jwksUri, { headers: { accept: "application/json" } });
    } catch {
      throw new ConnectError("upstream", "Connect's JWKS could not be fetched");
    }
    if (!response.ok) {
      throw new ConnectError(
        "upstream",
        `Connect's JWKS answered ${response.status}`,
        response.status,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ConnectError("upstream", "Connect's JWKS is not JSON");
    }
    const parsed = jwksSchema.safeParse(body);
    if (!parsed.success) throw new ConnectError("upstream", "Connect's JWKS is malformed");
    this.keys = parsed.data as JSONWebKeySet;
    this.fetchedAt = now;
    return this.keys;
  }

  /** Verifies an ES256 JWT of Connect's: signature, `typ`, issuer, audience and lifetime. */
  async verify(
    jwt: string,
    expected: { typ: string; issuer: string; audience: string },
  ): Promise<JWTPayload> {
    const attempt = async (force: boolean) =>
      jwtVerify(jwt, createLocalJWKSet(await this.load(force)), {
        algorithms: ["ES256"],
        typ: expected.typ,
        issuer: expected.issuer,
        audience: expected.audience,
        currentDate: new Date(this.clock.now()),
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["iat", "exp", "jti"],
      });
    try {
      try {
        return (await attempt(false)).payload;
      } catch (error) {
        if (error instanceof errors.JWKSNoMatchingKey) return (await attempt(true)).payload;
        throw error;
      }
    } catch (error) {
      throw joseToConnectError(error);
    }
  }
}

export function joseToConnectError(error: unknown): ConnectError {
  if (error instanceof ConnectError) return error;
  if (error instanceof errors.JWTExpired) return new ConnectError("expired", "the token expired");
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === "aud") {
      return new ConnectError("wrong_audience", "the token is for another audience");
    }
    return new ConnectError("invalid_request", `the token's ${error.claim} claim is invalid`);
  }
  if (error instanceof errors.JWKSNoMatchingKey) {
    return new ConnectError("unknown_key", "the token is signed by an unknown key");
  }
  return new ConnectError("bad_signature", "the token's signature does not verify");
}
