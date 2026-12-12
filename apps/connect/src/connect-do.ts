import { DurableObject } from "cloudflare:workers";
import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import {
  ASSERTION_LIFETIME_SECONDS,
  CLOCK_SKEW_SECONDS,
  ConnectError,
  IDENTITY_TYP,
  REQUEST_MAX_LIFETIME_SECONDS,
  REQUEST_TYP,
  SIGNAL_LIFETIME_SECONDS,
  SIGNAL_PATH,
  SIGNAL_TYP,
  VERIFY_PATH,
  VERIFY_TYP,
  assertionNonce,
  forgeSignalSchema,
  github,
  isValidRedirectUri,
  joseToConnectError,
  jwkThumbprint,
  narrowPermissions,
  parseDeploymentOrigin,
  pkceChallenge,
  publicJwkSchema,
  randomToken,
  readBodyLimited,
  requestClaimsSchema,
  signJwt,
  timingSafeEqual,
  verifyClaimsSchema,
  type AuditEntry,
  type Fetch,
  type ForgeSignal,
  type Registration,
  type RegistrationRequest,
  type RequestClaims,
} from "@kiwi/connect-client";
import {
  loadAppKey,
  loadKeyring,
  readConfig,
  type Config,
  type ConnectKeyring,
  type Env,
} from "./env.js";
import { failure, toFailure, type Failure } from "./http.js";

/** Attempts per signal before it is given up; the deployment's reconcile tick covers the rest. */
export const SIGNAL_MAX_ATTEMPTS = 12;
const SIGNAL_BATCH = 20;
const SIGNAL_TIMEOUT_MS = 10_000;
const SIGNAL_RETENTION_MS = 7 * 24 * 3600 * 1000;
const LOGIN_LIFETIME_SECONDS = 600;

/**
 * Per installation, per minute, counting only requests the registered key signed; the
 * Worker limits everything unauthenticated per client IP before it reaches an object.
 */
const RATE_LIMITS = Object.freeze({
  token: Object.freeze({ limit: 60, windowMs: 60_000 }),
  audit: Object.freeze({ limit: 60, windowMs: 60_000 }),
});
const VERIFY_TIMEOUT_MS = 10_000;
const VERIFY_MAX_BYTES = 8 * 1024;
type RateBucket = keyof typeof RATE_LIMITS;

/** The delay before attempt `n + 1` of a signal: 30 s doubling, at most an hour. */
export function signalBackoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
}

type Ok<T> = { ok: true } & T;

interface RegistrationRow extends Record<string, SqlStorageValue> {
  installation_id: number;
  url: string;
  jwk: string;
  kid: string;
  redirect_uris: string;
  account_login: string;
  account_type: string;
  registered_by_id: number;
  registered_by_login: string;
  registered_at: string;
}

interface SignalRow extends Record<string, SqlStorageValue> {
  delivery: string;
  body: string;
  attempts: number;
}

interface LoginRow extends Record<string, SqlStorageValue> {
  redirect_uri: string;
  state: string;
  code_challenge: string;
  github_verifier: string;
}

interface AuditRow extends Record<string, SqlStorageValue> {
  seq: number;
  at: string;
  kind: string;
  actor: string;
  detail: string;
}

function registrationOf(row: RegistrationRow): Registration {
  return {
    installation_id: row.installation_id,
    url: row.url,
    kid: row.kid,
    redirect_uris: JSON.parse(row.redirect_uris) as string[],
    account: {
      login: row.account_login,
      type: row.account_type === "Organization" ? "Organization" : "User",
    },
    registered_by: { id: row.registered_by_id, login: row.registered_by_login },
    registered_at: row.registered_at,
  };
}

/**
 * One per GitHub App installation, named by an HMAC of its id. It holds the installation's
 * registered deployment, its audit (mints and registration changes), single-use request
 * ids, sign-in transactions and the outbox of signals to relay.
 */
export class ConnectDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private config: Config | null = null;
  private keyring: ConnectKeyring | null = null;
  private appKey: CryptoKey | null = null;
  /** Fixed-window counters; held in memory, so an evicted object starts a fresh window. */
  private readonly windows = new Map<RateBucket, { start: number; count: number }>();
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  private cfg(): Config {
    this.config ??= readConfig(this.env);
    return this.config;
  }

  private async keys(): Promise<ConnectKeyring> {
    this.keyring ??= await loadKeyring(this.cfg());
    return this.keyring;
  }

  private async appJwt(): Promise<string> {
    this.appKey ??= await loadAppKey(this.cfg());
    return github.createAppJwt(this.cfg().GITHUB_CLIENT_ID, this.appKey, { now: () => Date.now() });
  }

  /** Outbound fetch, resolved at call time. */
  private readonly gh: Fetch = (input, init) => globalThis.fetch(input, init);

  /**
   * Whether this installation's tables exist. They are created only when a deployment is
   * registered, so an object reached with an id nobody registered stores nothing.
   */
  private hasSchema(): boolean {
    if (!this.schemaReady) {
      this.schemaReady =
        this.sql
          .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registration'")
          .toArray().length > 0;
    }
    return this.schemaReady;
  }

  private ensureSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS registration (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        installation_id INTEGER NOT NULL,
        url TEXT NOT NULL,
        jwk TEXT NOT NULL,
        kid TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        account_login TEXT NOT NULL,
        account_type TEXT NOT NULL,
        registered_by_id INTEGER NOT NULL,
        registered_by_login TEXT NOT NULL,
        registered_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS request_ids (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS request_ids_exp ON request_ids (exp);
      CREATE TABLE IF NOT EXISTS logins (
        id TEXT PRIMARY KEY,
        redirect_uri TEXT NOT NULL,
        state TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        github_verifier TEXT NOT NULL,
        exp INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signals (
        delivery TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        next_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_status INTEGER
      );
      CREATE INDEX IF NOT EXISTS signals_due ON signals (status, next_at);
    `);
    this.schemaReady = true;
  }

  private registration(): RegistrationRow | null {
    if (!this.hasSchema()) return null;
    return (
      this.sql
        .exec<RegistrationRow>("SELECT * FROM registration WHERE singleton = 1")
        .toArray()[0] ?? null
    );
  }

  private allow(bucket: RateBucket): boolean {
    const { limit, windowMs } = RATE_LIMITS[bucket];
    const now = Date.now();
    const window = this.windows.get(bucket);
    if (window === undefined || now - window.start >= windowMs) {
      this.windows.set(bucket, { start: now, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= limit;
  }

  private audit(kind: AuditEntry["kind"], actor: string, detail: Record<string, unknown>): void {
    this.sql.exec(
      "INSERT INTO audit (at, kind, actor, detail) VALUES (?, ?, ?, ?)",
      new Date().toISOString(),
      kind,
      actor,
      JSON.stringify(detail),
    );
  }

  // Registration ---------------------------------------------------------------------------

  /**
   * Registers or replaces the installation's deployment. The Worker has already checked
   * that `githubToken` is a user token of this App belonging to `user`; this checks that the
   * user administers the installation (its own account, or an active owner of its
   * organisation) and that the deployment at `url` holds the key being registered.
   */
  async register(
    githubToken: string,
    user: { id: number; login: string },
    request: RegistrationRequest,
  ): Promise<Ok<{ registration: Registration }> | Failure> {
    try {
      const origin = parseDeploymentOrigin(request.url);
      if (origin === null) {
        return failure(
          "invalid_request",
          "url must be an https origin on a DNS name and the default port",
        );
      }
      const redirectUris = [...new Set(request.redirect_uris)];
      if (!redirectUris.every((uri) => isValidRedirectUri(uri, origin))) {
        return failure(
          "invalid_request",
          "every redirect URI must be an https URL on the deployment's origin",
        );
      }
      const jwk = publicJwkSchema.parse(request.jwk);
      const publicKey = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
      let key: CryptoKey | Uint8Array;
      try {
        key = await importJWK({ ...publicKey, alg: "ES256" }, "ES256");
      } catch {
        return failure("invalid_request", "jwk is not a valid P-256 public key");
      }
      const endpoints = github.GITHUB_DOT_COM;
      const account = await github.getInstallation(
        this.gh,
        endpoints,
        await this.appJwt(),
        request.installation_id,
      );
      if (account === null) return failure("forbidden", "the Kiwi App has no such installation");
      if (account.suspended) return failure("forbidden", "the installation is suspended");
      const administers =
        account.type === "User"
          ? account.id === user.id
          : await github.isActiveOrgOwner(this.gh, endpoints, githubToken, account);
      if (!administers) {
        return failure("forbidden", "only an administrator of the installation can register it");
      }
      const kid = await jwkThumbprint(jwk);
      if (!(await this.provesControl(origin, key, kid, request.installation_id))) {
        return failure(
          "forbidden",
          `the deployment did not prove it holds the key at ${origin}${VERIFY_PATH}`,
        );
      }
      const previous = this.registration();
      const at = new Date().toISOString();
      this.ensureSchema();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT OR REPLACE INTO registration (singleton, installation_id, url, jwk, kid, redirect_uris,
             account_login, account_type, registered_by_id, registered_by_login, registered_at)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          request.installation_id,
          origin,
          JSON.stringify(publicKey),
          kid,
          JSON.stringify(redirectUris),
          account.login,
          account.type,
          user.id,
          user.login,
          at,
        );
        this.audit("register", `github:${user.id}:${user.login}`, {
          url: origin,
          kid,
          redirect_uris: redirectUris,
          previous: previous === null ? null : { url: previous.url, kid: previous.kid },
        });
      });
      const row = this.registration();
      if (row === null) return failure("upstream", "the registration was not stored");
      return { ok: true, registration: registrationOf(row) };
    } catch (error) {
      return toFailure(error);
    }
  }

  /**
   * Sends a fresh nonce to `<origin>/connect/verify` and checks the answer is that nonce and
   * installation, signed by the key being registered: proof that whoever runs the origin
   * holds the key. Redirects are not followed.
   */
  private async provesControl(
    origin: string,
    key: CryptoKey | Uint8Array,
    kid: string,
    installationId: number,
  ): Promise<boolean> {
    const nonce = randomToken(32);
    let body: string;
    try {
      const response = await this.gh(`${origin}${VERIFY_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "kiwi-connect" },
        body: JSON.stringify({ nonce, installation_id: installationId }),
        redirect: "manual",
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        return false;
      }
      body = new TextDecoder().decode(await readBodyLimited(response.body, VERIFY_MAX_BYTES));
    } catch {
      return false;
    }
    try {
      if (decodeProtectedHeader(body).kid !== kid) return false;
      const now = Math.floor(Date.now() / 1000);
      const { payload } = await jwtVerify(body.trim(), key, {
        algorithms: ["ES256"],
        typ: VERIFY_TYP,
        issuer: origin,
        audience: this.cfg().CONNECT_ISSUER,
        currentDate: new Date(now * 1000),
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["iat", "exp"],
      });
      const claims = verifyClaimsSchema.safeParse(payload);
      return (
        claims.success &&
        claims.data.exp - claims.data.iat <= REQUEST_MAX_LIFETIME_SECONDS &&
        claims.data.installation_id === installationId &&
        timingSafeEqual(claims.data.nonce, nonce)
      );
    } catch {
      return false;
    }
  }

  // Signed requests: tokens and the audit ------------------------------------------------------

  private async verifyRequest(jwt: string, htu: RequestClaims["htu"]): Promise<RequestClaims> {
    const row = this.registration();
    if (row === null)
      throw new ConnectError("not_registered", "no deployment is registered for this installation");
    let kid: string | undefined;
    try {
      kid = decodeProtectedHeader(jwt).kid;
    } catch {
      throw new ConnectError("invalid_request", "the request is not a JWT");
    }
    if (kid !== row.kid)
      throw new ConnectError("unknown_key", "the request is not signed by the registered key");
    const key = await importJWK(
      { ...(JSON.parse(row.jwk) as Record<string, string>), alg: "ES256" },
      "ES256",
    );
    const now = Math.floor(Date.now() / 1000);
    let payload: unknown;
    try {
      ({ payload } = await jwtVerify(jwt, key, {
        algorithms: ["ES256"],
        typ: REQUEST_TYP,
        issuer: row.url,
        audience: this.cfg().CONNECT_ISSUER,
        currentDate: new Date(now * 1000),
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["iat", "exp", "jti"],
      }));
    } catch (error) {
      throw joseToConnectError(error);
    }
    const parsed = requestClaimsSchema.safeParse(payload);
    if (!parsed.success)
      throw new ConnectError("invalid_request", "the request's claims are invalid");
    const claims = parsed.data;
    if (claims.htu !== htu)
      throw new ConnectError("invalid_request", "the request is for another endpoint");
    if (claims.installation_id !== row.installation_id) {
      throw new ConnectError("forbidden", "the request is for another installation");
    }
    if (
      claims.exp - claims.iat > REQUEST_MAX_LIFETIME_SECONDS ||
      claims.exp > now + REQUEST_MAX_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS ||
      claims.iat > now + CLOCK_SKEW_SECONDS
    ) {
      throw new ConnectError(
        "invalid_request",
        `a request lives at most ${REQUEST_MAX_LIFETIME_SECONDS} s`,
      );
    }
    this.sql.exec("DELETE FROM request_ids WHERE exp < ?", now - CLOCK_SKEW_SECONDS);
    const fresh = this.sql
      .exec<{ jti: string }>(
        "INSERT OR IGNORE INTO request_ids (jti, exp) VALUES (?, ?) RETURNING jti",
        claims.jti,
        claims.exp,
      )
      .toArray();
    if (fresh.length === 0) throw new ConnectError("replay", "the request id was already used");
    return claims;
  }

  /** Verifies a deployment's signed request and mints an installation token for it. */
  async mint(jwt: string): Promise<
    | Ok<{
        token: string;
        expires_at: string;
        permissions: Record<string, string>;
        repositories: { id: number; name: string }[] | "all";
      }>
    | Failure
  > {
    try {
      const claims = await this.verifyRequest(jwt, "/token");
      if (!this.allow("token")) return failure("rate_limited", "too many token requests");
      const permissions = narrowPermissions(claims.permissions);
      const token = await github.createInstallationToken(
        this.gh,
        github.GITHUB_DOT_COM,
        await this.appJwt(),
        {
          installationId: claims.installation_id,
          repositories: claims.repositories,
          permissions,
        },
      );
      this.audit("mint", `${claims.iss}#${this.registration()?.kid ?? ""}`, {
        jti: claims.jti,
        repositories: token.repositories,
        permissions: token.permissions,
        expires_at: token.expiresAt,
      });
      return {
        ok: true,
        token: token.token,
        expires_at: token.expiresAt,
        permissions: token.permissions,
        repositories: token.repositories,
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  /** The installation's audit, oldest first, for the registered deployment only. */
  async readAudit(
    jwt: string,
  ): Promise<Ok<{ entries: AuditEntry[]; next: number | null }> | Failure> {
    try {
      const claims = await this.verifyRequest(jwt, "/audit");
      if (!this.allow("audit")) return failure("rate_limited", "too many audit reads");
      const limit = claims.limit ?? 50;
      const rows = this.sql
        .exec<AuditRow>(
          "SELECT * FROM audit WHERE seq > ? ORDER BY seq LIMIT ?",
          claims.after ?? 0,
          limit + 1,
        )
        .toArray();
      const page = rows.slice(0, limit);
      const entries = page.map((row) => ({
        seq: row.seq,
        at: row.at,
        kind: row.kind === "mint" ? ("mint" as const) : ("register" as const),
        actor: row.actor,
        detail: JSON.parse(row.detail) as Record<string, unknown>,
      }));
      const last = page.at(-1);
      return {
        ok: true,
        entries,
        next: rows.length > limit && last !== undefined ? last.seq : null,
      };
    } catch (error) {
      return toFailure(error);
    }
  }

  // Sign-in ----------------------------------------------------------------------------------

  /** Starts a sign-in for the registered deployment; answers GitHub's authorize URL. */
  async beginLogin(params: {
    redirectUri: string;
    state: string;
    codeChallenge: string;
  }): Promise<Ok<{ location: string }> | Failure> {
    try {
      const row = this.registration();
      if (row === null)
        return failure("not_registered", "no deployment is registered for this installation");
      const registered = JSON.parse(row.redirect_uris) as string[];
      if (!registered.includes(params.redirectUri)) {
        return failure("invalid_request", "redirect_uri is not registered for this installation");
      }
      const id = randomToken(32);
      const githubVerifier = randomToken(32);
      const now = Math.floor(Date.now() / 1000);
      this.sql.exec("DELETE FROM logins WHERE exp < ?", now);
      this.sql.exec(
        "INSERT INTO logins (id, redirect_uri, state, code_challenge, github_verifier, exp) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        params.redirectUri,
        params.state,
        params.codeChallenge,
        githubVerifier,
        now + LOGIN_LIFETIME_SECONDS,
      );
      const cfg = this.cfg();
      const location = github.authorizeUrl(github.GITHUB_DOT_COM, {
        clientId: cfg.GITHUB_CLIENT_ID,
        redirectUri: `${cfg.CONNECT_ISSUER}/callback`,
        state: `${row.installation_id}.${id}`,
        codeChallenge: await pkceChallenge(githubVerifier),
      });
      return { ok: true, location };
    } catch (error) {
      return toFailure(error);
    }
  }

  /**
   * Completes a sign-in GitHub sent back. Answers the deployment's registered redirect URI
   * with a signed identity assertion, or with an `error`; an unknown or used transaction
   * answers a failure and never redirects.
   */
  async completeLogin(params: {
    id: string;
    code: string | null;
    error: string | null;
  }): Promise<Ok<{ location: string }> | Failure> {
    if (!this.hasSchema())
      return failure("invalid_request", "the sign-in is unknown, used or expired");
    const now = Math.floor(Date.now() / 1000);
    const login = this.sql
      .exec<LoginRow>(
        "DELETE FROM logins WHERE id = ? AND exp >= ? RETURNING redirect_uri, state, code_challenge, github_verifier",
        params.id,
        now,
      )
      .toArray()[0];
    if (login === undefined)
      return failure("invalid_request", "the sign-in is unknown, used or expired");
    const row = this.registration();
    if (row === null || !(JSON.parse(row.redirect_uris) as string[]).includes(login.redirect_uri)) {
      return failure("invalid_request", "the sign-in's redirect URI is no longer registered");
    }
    const target = new URL(login.redirect_uri);
    target.searchParams.set("state", login.state);
    const back = (error: string) => {
      target.searchParams.set("error", error);
      return { ok: true as const, location: target.toString() };
    };
    if (params.error !== null)
      return back(/^[a-z_]{1,64}$/.test(params.error) ? params.error : "access_denied");
    if (params.code === null || params.code.length === 0 || params.code.length > 512) {
      return back("invalid_request");
    }
    const cfg = this.cfg();
    const endpoints = github.GITHUB_DOT_COM;
    let userToken: string;
    try {
      userToken = await github.exchangeOAuthCode(this.gh, endpoints, {
        clientId: cfg.GITHUB_CLIENT_ID,
        clientSecret: cfg.GITHUB_CLIENT_SECRET,
        code: params.code,
        redirectUri: `${cfg.CONNECT_ISSUER}/callback`,
        codeVerifier: login.github_verifier,
      });
    } catch (error) {
      return back(
        error instanceof ConnectError && error.code === "sign_in_failed"
          ? "invalid_grant"
          : "server_error",
      );
    }
    // The user token is read once here and never kept; with the App's user-token expiration
    // on (as for Cooly Kiwi), GitHub ends it after eight hours. It is not revoked: revoking the person's last
    // token of the App ends their authorization, and GitHub would ask them to authorize the
    // App again on every sign-in.
    let identity: { githubId: number; login: string; email: string };
    try {
      identity = await github.readVerifiedUser(this.gh, endpoints, userToken);
    } catch (error) {
      return back(
        error instanceof ConnectError && error.code === "sign_in_failed"
          ? "unverified_email"
          : "server_error",
      );
    }
    const keys = await this.keys();
    const assertion = await signJwt(keys.signer, IDENTITY_TYP, {
      iss: cfg.CONNECT_ISSUER,
      aud: row.url,
      sub: String(identity.githubId),
      installation_id: row.installation_id,
      login: identity.login,
      email: identity.email,
      email_verified: true,
      iat: now,
      exp: now + ASSERTION_LIFETIME_SECONDS,
      jti: randomToken(24),
      nonce: await assertionNonce(login.state, login.code_challenge),
    });
    target.searchParams.set("assertion", assertion);
    return { ok: true, location: target.toString() };
  }

  // Signal relay -----------------------------------------------------------------------------

  /**
   * Queues a signal for the registered deployment, once per delivery id. Answers whether
   * it was queued; a signal for an installation nobody registered is dropped.
   */
  async relay(signal: ForgeSignal): Promise<{ queued: boolean; duplicate: boolean }> {
    if (this.registration() === null) return { queued: false, duplicate: false };
    const now = Date.now();
    const inserted = this.sql
      .exec<{ delivery: string }>(
        `INSERT OR IGNORE INTO signals (delivery, body, status, attempts, next_at, created_at)
         VALUES (?, ?, 'pending', 0, ?, ?) RETURNING delivery`,
        signal.delivery,
        JSON.stringify(signal),
        now,
        now,
      )
      .toArray();
    if (inserted.length === 0) return { queued: false, duplicate: true };
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now) await this.ctx.storage.setAlarm(now);
    return { queued: true, duplicate: false };
  }

  private async deliver(row: RegistrationRow, signal: ForgeSignal): Promise<number> {
    const keys = await this.keys();
    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(keys.signer, SIGNAL_TYP, {
      iss: this.cfg().CONNECT_ISSUER,
      aud: row.url,
      iat: now,
      exp: now + SIGNAL_LIFETIME_SECONDS,
      jti: signal.delivery,
      signal,
    });
    try {
      const response = await this.gh(`${row.url}${SIGNAL_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/jwt", "user-agent": "kiwi-connect" },
        body: jwt,
        redirect: "manual",
        signal: AbortSignal.timeout(SIGNAL_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.status;
    } catch {
      return 0;
    }
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const row = this.registration();
    if (row === null) return;
    const due = this.sql
      .exec<SignalRow>(
        "SELECT delivery, body, attempts FROM signals WHERE status = 'pending' AND next_at <= ? ORDER BY created_at LIMIT ?",
        now,
        SIGNAL_BATCH,
      )
      .toArray();
    const results = await Promise.all(
      due.map(async (signalRow) => {
        const signal = forgeSignalSchema.parse(JSON.parse(signalRow.body));
        return { signalRow, status: await this.deliver(row, signal) };
      }),
    );
    for (const { signalRow, status } of results) {
      const attempts = signalRow.attempts + 1;
      const permanent = status >= 400 && status < 500 && ![408, 425, 429].includes(status);
      const delivered = status >= 200 && status < 300;
      const state = delivered
        ? "delivered"
        : permanent || attempts >= SIGNAL_MAX_ATTEMPTS
          ? "failed"
          : "pending";
      this.sql.exec(
        "UPDATE signals SET status = ?, attempts = ?, next_at = ?, last_status = ? WHERE delivery = ?",
        state,
        attempts,
        now + signalBackoffMs(attempts),
        status,
        signalRow.delivery,
      );
    }
    this.sql.exec(
      "DELETE FROM signals WHERE status != 'pending' AND created_at < ?",
      now - SIGNAL_RETENTION_MS,
    );
    const next = this.sql
      .exec<{ next: number | null }>(
        "SELECT MIN(next_at) AS next FROM signals WHERE status = 'pending'",
      )
      .one().next;
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }
}
