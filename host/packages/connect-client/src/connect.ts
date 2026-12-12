import type { JWK } from "jose";
import { z } from "zod";
import { randomToken, readBodyLimited, timingSafeEqual } from "./bytes.js";
import { startDeviceFlow, pollDeviceFlow, type DeviceAuthorization } from "./device-flow.js";
import { ConnectError, type ConnectErrorCode } from "./errors.js";
import { ConnectKeys } from "./jwks.js";
import { importSigningKey, signJwt, type DeploymentKey, type SigningKey } from "./keys.js";
import {
  CLOCK_SKEW_SECONDS,
  signInSecrets,
  IDENTITY_TYP,
  REQUEST_MAX_LIFETIME_SECONDS,
  REQUEST_TYP,
  SIGNAL_TYP,
  VERIFY_TYP,
  assertionNonce,
  auditResponseSchema,
  errorResponseSchema,
  identityClaimsSchema,
  metadataSchema,
  parseDeploymentOrigin,
  pkceChallenge,
  registrationResponseSchema,
  signalClaimsSchema,
  tokenResponseSchema,
  verifyChallengeSchema,
  type AuditEntry,
  type ConnectMetadata,
  type Registration,
  type RegistrationRequest,
  type RequestClaims,
} from "./protocol.js";
import {
  systemClock,
  tokenRequestSchema,
  type Clock,
  type Fetch,
  type ForgeCredentials,
  type ForgeSignal,
  type InstallationToken,
  type ReplayGuard,
  type SignInOptions,
  type SignInSession,
  type SignalStart,
  type SignInStart,
  type TokenRequest,
  type VerifiedIdentity,
} from "./types.js";

const SIGNAL_MAX_BYTES = 1024 * 1024;
/** A cached installation token is reused until this long before it expires. */
const TOKEN_REUSE_MARGIN_MS = 5 * 60 * 1000;

const KNOWN_CODES: readonly string[] = Object.freeze([
  "invalid_request",
  "bad_signature",
  "expired",
  "replay",
  "wrong_audience",
  "unknown_key",
  "not_registered",
  "forbidden",
  "rate_limited",
  "sign_in_failed",
  "upstream",
  "misconfigured",
] satisfies ConnectErrorCode[]);

function isKnownCode(code: string): code is ConnectErrorCode {
  return KNOWN_CODES.includes(code);
}

/** Turns a Connect error answer into a `ConnectError` carrying Connect's code. */
async function connectFailure(response: Response, what: string): Promise<ConnectError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const parsed = errorResponseSchema.safeParse(body);
  if (parsed.success && isKnownCode(parsed.data.error)) {
    return new ConnectError(parsed.data.error, parsed.data.message, response.status);
  }
  return new ConnectError(
    "upstream",
    `Connect refused ${what} (${response.status})`,
    response.status,
  );
}

async function parseOk<T>(response: Response, schema: z.ZodType<T>, what: string): Promise<T> {
  if (!response.ok) throw await connectFailure(response, what);
  const parsed = schema.safeParse(await response.json());
  if (!parsed.success)
    throw new ConnectError("upstream", `Connect answered ${what} with an unexpected shape`);
  return parsed.data;
}

function issuerOf(connectUrl: string): string {
  const url = new URL(connectUrl);
  if (url.protocol !== "https:") {
    throw new ConnectError("invalid_request", "Connect's URL must be https");
  }
  return url.origin;
}

/** GET /.well-known/kiwi-connect: Connect's endpoints, App client id and permissions. */
export async function fetchConnectMetadata(
  connectUrl: string,
  fetch: Fetch = globalThis.fetch,
): Promise<ConnectMetadata> {
  const issuer = issuerOf(connectUrl);
  const response = await fetch(`${issuer}/.well-known/kiwi-connect`, {
    headers: { accept: "application/json" },
  });
  const metadata = await parseOk(response, metadataSchema, "the metadata");
  if (metadata.issuer !== issuer) {
    throw new ConnectError("upstream", "Connect's metadata names another issuer");
  }
  return metadata;
}

/**
 * POST /register: registers (or re-registers) a deployment for an installation. The
 * GitHub token must be a user token of the Kiwi App (from the device flow) of a person
 * who administers the installation.
 */
export async function registerDeployment(options: {
  connectUrl: string;
  githubToken: string;
  registration: RegistrationRequest;
  fetch?: Fetch;
}): Promise<Registration> {
  const fetch = options.fetch ?? globalThis.fetch;
  const response = await fetch(`${issuerOf(options.connectUrl)}/register`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.githubToken}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(options.registration),
  });
  return parseOk(response, registrationResponseSchema, "the registration");
}

/**
 * What the operator CLI's `kiwi connect` runs once the deployment already holds `key` (generated with
 * `generateDeploymentKey` and stored as its secret) and answers `VERIFY_PATH` with it:
 * GitHub's device flow (the person approves in their browser), then the registration,
 * during which Connect asks the deployment to prove it holds the key.
 */
export async function connectDeployment(options: {
  connectUrl: string;
  installationId: number;
  deploymentUrl: string;
  redirectUris: string[];
  key: DeploymentKey;
  onUserCode: (authorization: DeviceAuthorization) => void | Promise<void>;
  fetch?: Fetch;
  clock?: Clock;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Registration> {
  const fetch = options.fetch ?? globalThis.fetch;
  const metadata = await fetchConnectMetadata(options.connectUrl, fetch);
  const { key } = options;
  const authorization = await startDeviceFlow({ clientId: metadata.client_id, fetch });
  await options.onUserCode(authorization);
  const githubToken = await pollDeviceFlow({
    clientId: metadata.client_id,
    authorization,
    fetch,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  });
  return registerDeployment({
    connectUrl: metadata.issuer,
    githubToken,
    registration: {
      installation_id: options.installationId,
      url: options.deploymentUrl,
      jwk: key.publicJwk,
      redirect_uris: options.redirectUris,
    },
    fetch,
  });
}

const VERIFY_MAX_BYTES = 4 * 1024;

/**
 * Answers Connect's proof-of-control challenge at `VERIFY_PATH`: the nonce and
 * installation, signed with the deployment's key. Only installations the deployment serves
 * are answered, so nobody can register this origin for an installation it does not serve.
 */
export async function answerVerification(
  request: Request,
  options: {
    connectUrl: string;
    deploymentUrl: string;
    privateJwk: JWK;
    installationIds: readonly number[];
    clock?: Clock;
  },
): Promise<Response> {
  const refuse = (status: number) => new Response(null, { status });
  if (request.method !== "POST") return refuse(405);
  const origin = parseDeploymentOrigin(options.deploymentUrl);
  if (origin === null) return refuse(500);
  let body: unknown;
  try {
    body = JSON.parse(
      new TextDecoder().decode(await readBodyLimited(request.body, VERIFY_MAX_BYTES)),
    );
  } catch {
    return refuse(400);
  }
  const challenge = verifyChallengeSchema.safeParse(body);
  if (!challenge.success) return refuse(400);
  if (!options.installationIds.includes(challenge.data.installation_id)) return refuse(403);
  const now = Math.floor((options.clock ?? systemClock).now() / 1000);
  const jwt = await signJwt(await importSigningKey(options.privateJwk), VERIFY_TYP, {
    iss: origin,
    aud: issuerOf(options.connectUrl),
    iat: now,
    exp: now + REQUEST_MAX_LIFETIME_SECONDS,
    nonce: challenge.data.nonce,
    installation_id: challenge.data.installation_id,
  });
  return new Response(jwt, {
    status: 200,
    headers: { "content-type": "application/jwt", "cache-control": "no-store" },
  });
}

export interface ConnectCredentialsOptions {
  /** Connect's origin, the issuer of everything it signs. */
  connectUrl: string;
  installationId: number;
  /** The deployment's registered origin: the audience of signals and assertions. */
  deploymentUrl: string;
  /** The deployment's ES256 private key, registered with Connect. */
  privateJwk: JWK;
  /** Refuses a signal delivery or an assertion seen before. */
  replayGuard: ReplayGuard;
  fetch?: Fetch;
  clock?: Clock;
}

/** `ForgeCredentials` through Kiwi Connect. */
export class ConnectForgeCredentials implements ForgeCredentials {
  readonly kind = "connect";
  private readonly issuer: string;
  private readonly audience: string;
  private readonly fetch: Fetch;
  private readonly clock: Clock;
  private readonly keys: ConnectKeys;
  private signer: SigningKey | null = null;
  private readonly tokens = new Map<string, InstallationToken>();

  constructor(private readonly options: ConnectCredentialsOptions) {
    this.issuer = issuerOf(options.connectUrl);
    const audience = parseDeploymentOrigin(options.deploymentUrl);
    if (audience === null) {
      throw new ConnectError("invalid_request", "the deployment URL must be an https origin");
    }
    this.audience = audience;
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.clock = options.clock ?? systemClock;
    this.keys = new ConnectKeys(`${this.issuer}/.well-known/jwks.json`, this.fetch, this.clock);
  }

  private async signedRequest(
    htu: RequestClaims["htu"],
    extra: Partial<RequestClaims>,
  ): Promise<Response> {
    this.signer ??= await importSigningKey(this.options.privateJwk);
    const now = Math.floor(this.clock.now() / 1000);
    const jwt = await signJwt(this.signer, REQUEST_TYP, {
      ...extra,
      iss: this.audience,
      aud: this.issuer,
      iat: now,
      exp: now + REQUEST_MAX_LIFETIME_SECONDS,
      jti: randomToken(24),
      installation_id: this.options.installationId,
      htu,
    });
    return this.fetch(`${this.issuer}${htu}`, {
      method: "POST",
      headers: { "content-type": "application/jwt", accept: "application/json" },
      body: jwt,
    });
  }

  async installationToken(request: TokenRequest = {}): Promise<InstallationToken> {
    const parsed = tokenRequestSchema.safeParse(request);
    if (!parsed.success) throw new ConnectError("invalid_request", "the token request is invalid");
    const cacheKey = JSON.stringify(parsed.data);
    const cached = this.tokens.get(cacheKey);
    if (
      cached !== undefined &&
      Date.parse(cached.expiresAt) - TOKEN_REUSE_MARGIN_MS > this.clock.now()
    ) {
      return cached;
    }
    const extra: Partial<RequestClaims> = {};
    if (parsed.data.repositories !== undefined) extra.repositories = parsed.data.repositories;
    if (parsed.data.permissions !== undefined) extra.permissions = parsed.data.permissions;
    const response = await this.signedRequest("/token", extra);
    const data = await parseOk(response, tokenResponseSchema, "the token");
    const token: InstallationToken = {
      token: data.token,
      expiresAt: data.expires_at,
      permissions: data.permissions,
      repositories: data.repositories,
    };
    this.tokens.set(cacheKey, token);
    return token;
  }

  /** The installation's audit: every token minted and every registration change. */
  async audit(page: { after?: number; limit?: number } = {}): Promise<{
    entries: AuditEntry[];
    next: number | null;
  }> {
    const extra: Partial<RequestClaims> = {};
    if (page.after !== undefined) extra.after = page.after;
    if (page.limit !== undefined) extra.limit = page.limit;
    const response = await this.signedRequest("/audit", extra);
    return parseOk(response, auditResponseSchema, "the audit");
  }

  async verifySignal(request: Request, start?: SignalStart): Promise<ForgeSignal> {
    if (request.method !== "POST") throw new ConnectError("invalid_request", "a signal is a POST");
    const body = new TextDecoder().decode(await readBodyLimited(request.body, SIGNAL_MAX_BYTES));
    const payload = await this.keys.verify(body.trim(), {
      typ: SIGNAL_TYP,
      issuer: this.issuer,
      audience: this.audience,
    });
    const claims = signalClaimsSchema.safeParse(payload);
    if (!claims.success) throw new ConnectError("invalid_request", "the signal is malformed");
    const { signal, jti, exp } = claims.data;
    if (signal.installationId !== this.options.installationId || jti !== signal.delivery) {
      throw new ConnectError("forbidden", "the signal is for another installation");
    }
    // Claimed only once its work is started: Connect redelivers a signal the deployment
    // failed to take, and that redelivery must not be refused as a replay.
    await start?.(signal);
    if (!(await this.options.replayGuard.claim(`signal:${jti}`, exp + CLOCK_SKEW_SECONDS))) {
      throw new ConnectError("replay", "the signal was already received");
    }
    return signal;
  }

  async beginSignIn(redirectUri: string, options: SignInOptions = {}): Promise<SignInStart> {
    const { state, verifier } = signInSecrets(options);
    const url = new URL(`${this.issuer}/login`);
    url.searchParams.set("installation_id", String(this.options.installationId));
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", await pkceChallenge(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    return { url: url.toString(), session: { state, verifier, redirectUri } };
  }

  async completeSignIn(
    callbackUrl: string | URL,
    session: SignInSession,
  ): Promise<VerifiedIdentity> {
    const params = new URL(callbackUrl).searchParams;
    if (!timingSafeEqual(params.get("state") ?? "", session.state)) {
      throw new ConnectError("sign_in_failed", "the sign-in state does not match");
    }
    const error = params.get("error");
    if (error !== null)
      throw new ConnectError("sign_in_failed", `sign-in ended (${error.slice(0, 64)})`);
    const assertion = params.get("assertion");
    if (assertion === null)
      throw new ConnectError("sign_in_failed", "the callback has no assertion");
    const payload = await this.keys.verify(assertion, {
      typ: IDENTITY_TYP,
      issuer: this.issuer,
      audience: this.audience,
    });
    const claims = identityClaimsSchema.safeParse(payload);
    if (!claims.success) throw new ConnectError("invalid_request", "the assertion is malformed");
    const expected = await assertionNonce(session.state, await pkceChallenge(session.verifier));
    if (!timingSafeEqual(claims.data.nonce, expected)) {
      throw new ConnectError("sign_in_failed", "the assertion belongs to another sign-in");
    }
    if (claims.data.installation_id !== this.options.installationId) {
      throw new ConnectError("sign_in_failed", "the assertion is for another installation");
    }
    const until = claims.data.exp + CLOCK_SKEW_SECONDS;
    if (!(await this.options.replayGuard.claim(`identity:${claims.data.jti}`, until))) {
      throw new ConnectError("replay", "the assertion was already used");
    }
    return {
      githubId: Number(claims.data.sub),
      login: claims.data.login,
      email: claims.data.email,
    };
  }
}
