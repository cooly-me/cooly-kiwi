import { z } from "zod";
import { randomToken, sha256Base64Url } from "./bytes.js";
import { ConnectError } from "./errors.js";
import {
  forgeSignalSchema,
  permissionsSchema,
  repositoryNameSchema,
  type SignInOptions,
} from "./types.js";

/**
 * The wire contract between Kiwi Connect and a deployment. Connect and this library both
 * import it, so the two sides cannot drift.
 */

/** JOSE `typ` of each kind of token, so none can be replayed as another. */
export const REQUEST_TYP = "kiwi-request+jwt";
export const SIGNAL_TYP = "kiwi-signal+jwt";
export const IDENTITY_TYP = "kiwi-identity+jwt";
export const VERIFY_TYP = "kiwi-verify+jwt";

/** Where on a deployment's origin Connect delivers signals. */
export const SIGNAL_PATH = "/connect/signal";
/** Where on a deployment's origin Connect asks it to prove it holds the key it registers. */
export const VERIFY_PATH = "/connect/verify";

/** A deployment's signed request lives at most this long. */
export const REQUEST_MAX_LIFETIME_SECONDS = 60;
export const SIGNAL_LIFETIME_SECONDS = 300;
export const ASSERTION_LIFETIME_SECONDS = 300;
/** Allowed clock skew when checking `iat`. */
export const CLOCK_SKEW_SECONDS = 30;

const base64UrlToken = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

export const stateSchema = base64UrlToken(16, 128);
/** RFC 7636: a S256 challenge is 43 base64url characters. */
export const codeChallengeSchema = base64UrlToken(43, 43);
export const codeVerifierSchema = base64UrlToken(43, 128);
export const jtiSchema = base64UrlToken(16, 128);
export const installationIdSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * A deployment is identified by its origin: `https` on the default port, a DNS host name
 * (no IP literal, no localhost, no trailing dot), no credentials, path, query or fragment.
 * Returns the origin or `null`.
 */
export function parseDeploymentOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    return null;
  }
  const host = url.hostname;
  if (host.startsWith("[") || IPV4.test(host)) return null;
  if (host.endsWith(".") || host === "localhost" || host.endsWith(".localhost")) return null;
  if (!host.includes(".")) return null;
  return url.origin;
}

/**
 * A redirect URI a deployment registers: `https`, on the deployment's own origin, no
 * fragment and no credentials. Sign-in redirects only ever go to an exact registered one.
 */
export function isValidRedirectUri(value: string, origin: string): boolean {
  if (value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.origin === origin &&
    url.protocol === "https:" &&
    url.hash === "" &&
    url.username === "" &&
    url.password === "" &&
    url.toString() === value
  );
}

export const publicJwkSchema = z
  .object({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: base64UrlToken(43, 43),
    y: base64UrlToken(43, 43),
    alg: z.literal("ES256").optional(),
    use: z.literal("sig").optional(),
    kid: z.string().max(128).optional(),
  })
  .strict();

export type PublicJwk = z.infer<typeof publicJwkSchema>;

export const registrationRequestSchema = z
  .object({
    installation_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    url: z.string().max(2000),
    jwk: publicJwkSchema,
    redirect_uris: z.array(z.string()).min(1).max(10),
  })
  .strict();

export type RegistrationRequest = z.infer<typeof registrationRequestSchema>;

export const registrationResponseSchema = z.object({
  installation_id: z.number().int(),
  url: z.string(),
  kid: z.string(),
  redirect_uris: z.array(z.string()),
  account: z.object({ login: z.string(), type: z.enum(["User", "Organization"]) }),
  registered_by: z.object({ id: z.number().int(), login: z.string() }),
  registered_at: z.string(),
});

export type Registration = z.infer<typeof registrationResponseSchema>;

/** The claims of a deployment's signed request to Connect. */
export const requestClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: jtiSchema,
  installation_id: z.number().int().positive(),
  htu: z.enum(["/token", "/audit"]),
  repositories: z.array(repositoryNameSchema).min(1).max(500).optional(),
  permissions: permissionsSchema.optional(),
  after: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export type RequestClaims = z.infer<typeof requestClaimsSchema>;

export const signalClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string(),
  signal: forgeSignalSchema,
});

export const identityClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  sub: z.string().regex(/^[1-9][0-9]*$/),
  installation_id: z.number().int().positive(),
  login: z.string(),
  email: z.string(),
  email_verified: z.literal(true),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string(),
  nonce: z.string(),
});

/** Connect's challenge to a registering deployment (`POST <origin>/connect/verify`). */
export const verifyChallengeSchema = z
  .object({ nonce: base64UrlToken(43, 43), installation_id: z.number().int().positive() })
  .strict();

/** The deployment's answer: these claims, signed with the key it registers. */
export const verifyClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  iat: z.number().int(),
  exp: z.number().int(),
  nonce: z.string(),
  installation_id: z.number().int().positive(),
});

export const tokenResponseSchema = z.object({
  token: z.string(),
  expires_at: z.string(),
  permissions: z.record(z.string(), z.string()),
  repositories: z.union([
    z.literal("all"),
    z.array(z.object({ id: z.number().int(), name: z.string() })),
  ]),
});

export const auditEntrySchema = z.object({
  seq: z.number().int(),
  at: z.string(),
  kind: z.enum(["mint", "register"]),
  actor: z.string(),
  detail: z.record(z.string(), z.unknown()),
});

export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const auditResponseSchema = z.object({
  entries: z.array(auditEntrySchema),
  next: z.number().int().nullable(),
});

export const metadataSchema = z.object({
  issuer: z.string(),
  client_id: z.string(),
  jwks_uri: z.string(),
  login_endpoint: z.string(),
  token_endpoint: z.string(),
  audit_endpoint: z.string(),
  registration_endpoint: z.string(),
  signal_path: z.literal(SIGNAL_PATH),
  verify_path: z.literal(VERIFY_PATH),
  /** What the App must be created with. */
  permissions: z.record(z.string(), z.string()),
  /** What installation tokens carry at most. */
  token_permissions: z.record(z.string(), z.string()),
});

export type ConnectMetadata = z.infer<typeof metadataSchema>;

export const errorResponseSchema = z.object({ error: z.string(), message: z.string() });

/**
 * The nonce an identity assertion carries: it binds the assertion to the deployment's
 * `state` and to the PKCE challenge whose verifier only the deployment's session holds.
 */
export function assertionNonce(state: string, codeChallenge: string): Promise<string> {
  return sha256Base64Url(`${state}.${codeChallenge}`);
}

export function pkceChallenge(verifier: string): Promise<string> {
  return sha256Base64Url(verifier);
}

/** The sign-in `state` and PKCE verifier: the caller's when given (checked), random otherwise. */
export function signInSecrets(options: SignInOptions): { state: string; verifier: string } {
  const state = options.state ?? randomToken(32);
  const verifier = options.verifier ?? randomToken(32);
  if (!stateSchema.safeParse(state).success || !codeVerifierSchema.safeParse(verifier).success) {
    throw new ConnectError("invalid_request", "the sign-in state or verifier is malformed");
  }
  return { state, verifier };
}
