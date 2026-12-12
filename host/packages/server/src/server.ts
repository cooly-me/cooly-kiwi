import {
  AuthorizationError,
  GrantType,
  OAuthError,
  OAuthProvider,
  authorizationErrorRedirect,
  type OAuthHelpers,
  type OAuthProviderOptions,
  type ResolveExternalTokenResult,
  type TokenExchangeCallbackOptions,
  type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import {
  ConnectError,
  ConnectForgeCredentials,
  SIGNAL_PATH,
  VERIFY_PATH,
  answerVerification,
  randomToken,
} from "@kiwi/connect-client";
import {
  errorMessage,
  fromUtf8,
  parseToken,
  utf8,
  type JsonValue,
  type EventConsumer,
  type CorpusClient,
  type JobStatus,
  type ScheduledTask,
  type Session,
  type Telemetry,
  type TokenRecord,
  type TokenRetired,
} from "@kiwi/ports";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { JWK } from "jose";
import { z } from "zod";
import { auditReuse, rotateRetired } from "./admin.js";
import { FORGE_SECRETS, resourceOf } from "./config.js";
import {
  CallerRefused,
  adminRedirectRefused,
  grantSubjects,
  listedClient,
  mayAdminister,
  personOf,
  resolveCaller,
  stdioCaller,
  grantPropsSchema,
  tokenPropsSchema,
  type Caller,
  type GrantProps,
  type TokenProps,
} from "./identity/caller.js";
import { SCOPES, grantedScopes, ingestCorpora, scopesSupported } from "./identity/scopes.js";
import { SignInFailed } from "./identity/signin.js";
import { ToolRefusal, noSnapshot, type CallContext } from "./mcp/calls.js";
import {
  buildMcpServer,
  buildSessionServer,
  requestSession,
  type SessionServer,
} from "./mcp/server.js";
import { Runtime, type ServerDeps } from "./runtime.js";
import { LIFETIMES, type ServerSettings } from "./settings.js";
import type { ServedSnapshot } from "./snapshots.js";
import { ServerTimings, TimingTelemetry } from "./telemetry/timing.js";
import { WebhookConsumer } from "./telemetry/webhooks.js";

/** The parts of an execution context the server uses (Workers' `ExecutionContext` has them). */
export interface RequestContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Paths the server answers. */
export const PATHS = Object.freeze({
  mcp: "/mcp",
  authorize: "/authorize",
  callback: "/oauth/callback",
  token: "/oauth/token",
  ingest: "/ingest/",
  health: "/healthz",
  signal: SIGNAL_PATH,
  verify: VERIFY_PATH,
});

/** How often a retired token still presented is noted (`kiwi.token.retired_presented`). */
const RETIRED_NOTICE_MS = 86_400_000;
/** How long before a Kiwi token expires its `kiwi.token.expiring` event is emitted. */
export const TOKEN_EXPIRY_NOTICE_MS = 7 * 86_400_000;

/** Where the server keeps how far it has read Kiwi Connect's audit. */
const CONNECT_CURSOR = "state/connect-audit-cursor";

/**
 * Lifetimes of OAuth credentials: an access token an hour; a grant idles out after a week
 * and ends `[signin] grant_days` after the sign-in that made it (`grantEnd`).
 */
export const OAUTH_LIFETIMES = Object.freeze({
  accessTokenSeconds: 3_600,
  refreshTokenSeconds: 30 * 86_400,
  refreshIdleSeconds: 7 * 86_400,
});

/** The library's shortest grant lifetime: a grant with less left than this has ended. */
const GRANT_MIN_SECONDS = 60;

/** When a grant ends (ms): `[signin] grant_days` after its sign-in, however it is refreshed. */
export function grantEnd(props: GrantProps, settings: ServerSettings | null): number {
  const days = settings?.signin.grantDays ?? LIFETIMES.grantDays;
  return props.signedInAt + days * 86_400_000;
}

interface ProviderEnv {
  OAUTH_KV: ServerDeps["oauthKV"];
  OAUTH_PROVIDER?: OAuthHelpers;
}

/**
 * What an MCP request read of the coordinator in its one round trip ({@link Session}), and
 * the bearer token it presented then, so the token is verified and the caller's subjects
 * checked against the deny-list without asking again.
 */
interface RequestSession {
  readonly bearer: string | null;
  readonly session: Session;
}

/**
 * One request's telemetry: the server's, or with `KIWI_SERVER_TIMING` the same with every
 * span timed into the request's {@link ServerTimings}.
 */
interface RequestTrace {
  readonly telemetry: Telemetry;
  readonly timings: ServerTimings | null;
}

interface ApiContext extends RequestContext {
  props?: unknown;
  auth?: { scope: string[]; clientId?: string; token: string; expiresAt?: number };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

/** Whether two private JWKs (as secrets hold them) are the same key. */
function sameKey(a: string, b: string | null): boolean {
  if (b === null) {
    return false;
  }
  try {
    const left = JSON.parse(a) as JWK;
    const right = JSON.parse(b) as JWK;
    return left.d !== undefined && left.d === right.d && left.x === right.x && left.y === right.y;
  } catch {
    return a === b;
  }
}

function localError(error: AuthorizationError | string): Response {
  const description = typeof error === "string" ? error : error.description;
  return new Response(`Kiwi could not sign you in: ${description}`, {
    status: 400,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * The platform-neutral Kiwi server: OAuth 2.1 (authorization server and the `/mcp`
 * resource), MCP over stateless Streamable HTTP, Kiwi tokens, the Connect endpoints, record
 * ingest, and the server's scheduled tasks and telemetry consumers. Adapters build one per
 * request (Cloudflare) or one per process (Node) and hand it requests.
 */
export class KiwiServer {
  readonly runtime: Runtime;

  constructor(deps: ServerDeps) {
    this.runtime = new Runtime(deps);
  }

  get #deps(): ServerDeps {
    return this.runtime.deps;
  }

  async fetch(request: Request, context: RequestContext): Promise<Response> {
    const url = new URL(request.url);
    const timings = this.runtime.config.serverTiming ? new ServerTimings(this.#deps.clock) : null;
    const trace: RequestTrace = {
      telemetry:
        timings === null
          ? this.#deps.telemetry
          : new TimingTelemetry(this.#deps.telemetry, timings),
      timings,
    };
    const telemetry = trace.telemetry;
    try {
      const response = await telemetry.span(
        "kiwi.http",
        { "http.request.method": request.method, "url.path": url.pathname },
        async (span) => {
          const response = await this.#route(request, url, context, trace);
          span.setAttributes({ "http.response.status_code": response.status });
          // With server timing the body is read whole inside the span, so the header can
          // name every phase of the answer.
          return timings === null ? response : withTimings(response, timings, true);
        },
      );
      if (timings === null) {
        return response;
      }
      const cache = this.runtime.cache.stats;
      timings.note(
        "kiwi.cache",
        `hits ${cache.hits} misses ${cache.misses} entries ${cache.entries} bytes ${cache.bytes}`,
      );
      return withTimings(response, timings, false);
    } catch (error) {
      telemetry.log("error", "request failed", { "exception.message": errorMessage(error) });
      return json({ error: "server_error" }, 500);
    } finally {
      context.waitUntil(this.runtime.flushTelemetry());
    }
  }

  /** `false` (and the caller answers 429) when `key` is over the deployment's rate limit. */
  async #admit(key: string): Promise<boolean> {
    return this.#deps.admit === undefined || (await this.#deps.admit(key));
  }

  async #route(
    request: Request,
    url: URL,
    context: RequestContext,
    trace: RequestTrace,
  ): Promise<Response> {
    if (url.pathname !== PATHS.mcp && url.pathname !== PATHS.health) {
      const address =
        request.headers.get("cf-connecting-ip") ??
        request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
        "unknown";
      if (!(await this.#admit(`ip:${address}`))) {
        return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
      }
    }
    switch (url.pathname) {
      case PATHS.health:
        return json({ ok: true }, 200);
      case PATHS.signal:
        return this.#signal(request);
      case PATHS.verify:
        return this.#verify(request);
    }
    const corpus = this.runtime.config.corpus;
    const session =
      url.pathname === PATHS.mcp
        ? await trace.telemetry.span("kiwi.session", {}, () => this.#session(request))
        : null;
    // A rotated token that has stopped is refused like an expired one, saying why; one
    // presented to rotate is judged for a reuse first, and a superseded one is a theft.
    if (session !== null) {
      const stop = await this.#stopped(session.session, request);
      if (stop !== null) {
        return stoppedAnswer(stop);
      }
    }
    const snapshot = await trace.telemetry.span("kiwi.snapshot", {}, () =>
      session === null
        ? this.runtime.snapshots.current(corpus, trace.telemetry)
        : session.session.pointer === null
          ? Promise.resolve(null)
          : this.runtime.snapshots.at(corpus, session.session.pointer, trace.telemetry),
    );
    if (url.pathname.startsWith(PATHS.ingest)) {
      return this.#ingest(request, url, snapshot);
    }
    const provider = new OAuthProvider<ProviderEnv>(
      this.#providerOptions(snapshot, trace, session),
    );
    const ctx: ApiContext = { waitUntil: (promise) => context.waitUntil(promise) };
    return provider.fetch(request, { OAUTH_KV: this.#deps.oauthKV }, ctx as never);
  }

  /**
   * The coordinator's part of an MCP request in one round trip: the served pointer, the
   * presented Kiwi token verified (an OAuth access token is the OAuth library's to read),
   * and the caller subjects denied now.
   */
  async #session(request: Request): Promise<RequestSession> {
    const bearer = /^Bearer[\t ]+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const parsed = bearer === undefined ? null : parseToken(bearer);
    const session = await this.runtime.coordinator.session(
      parsed === null ? null : { id: parsed.id, secretHash: parsed.secretHash },
    );
    return { bearer: parsed === null ? null : (bearer ?? null), session };
  }

  /**
   * Why a session's presented token stopped, when it is a rotated or superseded one:
   * - superseded: its holder never received it, so it is a theft; the coordinator revoked
   *   the family, and this audits it (`token_reused`);
   * - retired, presented to rotate (`request` is a `kiwi_token rotate` call): judged for a
   *   reuse, which revokes and audits the family once its chain went on (`token_reused`);
   * - retired otherwise: refused and noted (`token_retired`).
   */
  async #stopped(
    session: Session,
    request: Request | null,
  ): Promise<"token_retired" | "token_reused" | null> {
    const superseded = session.superseded ?? null;
    if (superseded !== null) {
      await auditReuse(this.runtime, "kiwi.token.superseded_presented", superseded).catch(
        (error: unknown) => this.#backgroundFailed(error),
      );
      return "token_reused";
    }
    const retired = session.retired ?? null;
    if (retired === null) {
      return null;
    }
    await this.#noteRetired(retired);
    if (request !== null && (await isRotateCall(request)) && retired.successorUsed) {
      return (await rotateRetired(this.runtime, retired.token)) ? "token_reused" : "token_retired";
    }
    return "token_retired";
  }

  /**
   * Audits a rotated token presented after it stopped, once a day for each token: something
   * still holds it, a session that outlived the overlap, say. It is no theft, so nothing more
   * is revoked; the holder needs the token that replaced it. A warning when a later token of
   * its chain has been used (the chain went on without this holder), else a notice.
   */
  async #noteRetired(retired: TokenRetired | null): Promise<void> {
    if (retired === null) {
      return;
    }
    try {
      if (
        await this.runtime.coordinator.claim(
          `retired:${retired.token}`,
          this.#deps.clock.now() + RETIRED_NOTICE_MS,
        )
      ) {
        await this.runtime.emit("kiwi.token.retired_presented", {
          token: retired.token,
          owner: retired.owner,
          family: retired.family,
          replaced_by: retired.successor,
          rotated_at: new Date(retired.rotatedAt).toISOString(),
          successor_used: retired.successorUsed,
          severity: retired.successorUsed ? "warning" : "notice",
        });
      }
    } catch (error) {
      this.#backgroundFailed(error);
    }
  }

  #providerOptions(
    snapshot: ServedSnapshot | null,
    trace: RequestTrace | null,
    session: RequestSession | null = null,
  ): OAuthProviderOptions<ProviderEnv> {
    const { config } = this.runtime;
    return {
      apiRoute: PATHS.mcp,
      apiHandler: {
        fetch: (request: Request, env: ProviderEnv, ctx: ApiContext) =>
          this.#mcp(request, env, ctx, snapshot, trace ?? this.#untraced(), session),
      },
      defaultHandler: {
        fetch: (request: Request, env: ProviderEnv) => this.#default(request, env, snapshot),
      },
      authorizeEndpoint: PATHS.authorize,
      tokenEndpoint: PATHS.token,
      scopesSupported: scopesSupported(snapshot?.governance.labels ?? []),
      requiredScopes: [SCOPES.read],
      resourceMetadata: {
        resource: resourceOf(config),
        authorization_servers: [config.origin],
        resource_name: "Kiwi",
      },
      clientIdMetadataDocumentEnabled: true,
      accessTokenTTL: OAUTH_LIFETIMES.accessTokenSeconds,
      refreshTokenTTL: OAUTH_LIFETIMES.refreshTokenSeconds,
      refreshTokenIdleTTL: OAUTH_LIFETIMES.refreshIdleSeconds,
      resolveExternalToken: async ({ token }) => {
        if (session !== null && session.bearer === token) {
          // The session verified this very token already.
          return session.session.token === null ? null : this.#tokenResult(session.session.token);
        }
        const verified = await (trace === null
          ? this.#kiwiToken(token)
          : trace.telemetry.span("kiwi.token", {}, () => this.#kiwiToken(token)));
        return verified.result;
      },
      tokenExchangeCallback: (options) => this.#onTokenExchange(options),
      onError: ({ code, status, internal }) => {
        this.#deps.telemetry.log(status >= 500 ? "error" : "info", "oauth error", {
          "kiwi.oauth.error": code,
          "kiwi.oauth.category": internal.category,
          "kiwi.oauth.reason": internal.reason,
        });
      },
    } as OAuthProviderOptions<ProviderEnv>;
  }

  #untraced(): RequestTrace {
    return { telemetry: this.#deps.telemetry, timings: null };
  }

  // --- Credentials. -----------------------------------------------------------------------

  /**
   * A Kiwi token presented as a bearer token: accepted only when this deployment issued it;
   * `stopped` says why a rotated or superseded one is refused.
   */
  async #kiwiToken(token: string): Promise<{
    readonly result: ResolveExternalTokenResult | null;
    readonly stopped: "token_retired" | "token_reused" | null;
  }> {
    const parsed = parseToken(token);
    if (parsed === null) {
      return { result: null, stopped: null };
    }
    // A session verifies the token as `verifyToken` does and also says when it is a rotated
    // or superseded token that has stopped.
    const session = await this.runtime.coordinator.session({
      id: parsed.id,
      secretHash: parsed.secretHash,
    });
    return {
      result: session.token === null ? null : this.#tokenResult(session.token),
      stopped: await this.#stopped(session, null),
    };
  }

  /** What the OAuth library takes of a verified Kiwi token. */
  #tokenResult(record: TokenRecord): ResolveExternalTokenResult {
    const props: TokenProps = {
      v: 1,
      kind: "token",
      token: record.id,
      tokenKind: record.kind,
      principal: record.owner,
      scopes: [...record.scopes],
      expiresAt: record.expiresAt,
      issuer: record.issuer ?? null,
      issuedVia: record.issuedVia ?? null,
    };
    return { props, audience: resourceOf(this.runtime.config) };
  }

  /**
   * Every exchange keeps the grant within `grant_days` of its sign-in: the code exchange
   * caps the grant's first lifetime, and each refresh its idle lifetime, by what is left,
   * and a grant past its end is refused (`invalid_grant`).
   *
   * A refresh re-checks the person, the client and the deny-list. A person or client gone
   * from governance ends the grant (`invalid_grant`); a deny is temporary, so it refuses
   * this refresh (`access_denied`) and keeps the grant; without a served snapshot nothing
   * can be checked, so the refresh is refused for now (`temporarily_unavailable`).
   */
  async #onTokenExchange(
    options: TokenExchangeCallbackOptions<ProviderEnv>,
  ): Promise<TokenExchangeCallbackResult | undefined> {
    if (
      options.grantType !== GrantType.REFRESH_TOKEN &&
      options.grantType !== GrantType.AUTHORIZATION_CODE
    ) {
      return undefined;
    }
    const snapshot = await this.runtime.snapshots.current(this.runtime.config.corpus);
    const grant = grantPropsSchema.safeParse(options.props);
    // Whatever refreshes it, a grant ends `grant_days` after its sign-in: the library's
    // idle lifetime moves with each refresh, so each one is capped by what is left.
    const left = grant.success
      ? Math.floor(
          (grantEnd(grant.data, snapshot?.settings ?? null) - this.#deps.clock.now()) / 1000,
        )
      : 0;
    if (left < GRANT_MIN_SECONDS) {
      throw new OAuthError("invalid_grant", {
        description: "The sign-in has ended; sign in again.",
      });
    }
    if (options.grantType === GrantType.AUTHORIZATION_CODE) {
      return {
        accessTokenTTL: Math.min(OAUTH_LIFETIMES.accessTokenSeconds, left),
        refreshTokenTTL: Math.min(OAUTH_LIFETIMES.refreshTokenSeconds, left),
      };
    }
    if (snapshot === null) {
      throw new OAuthError("temporarily_unavailable", {
        description: "The knowledge base is not served yet.",
        statusCode: 503,
      });
    }
    const { directory } = snapshot.governance;
    const person = grant.success ? personOf(directory, grant.data) : null;
    if (person === null || listedClient(directory, options.clientId) === null) {
      throw new OAuthError("invalid_grant", {
        description: "The person or client may no longer sign in.",
      });
    }
    const denied = await this.runtime.coordinator.denied(
      grantSubjects(person.id, options.clientId, options.grantId),
    );
    if (denied.length > 0) {
      throw new OAuthError("access_denied", {
        description: "Access is denied for now.",
        statusCode: 403,
      });
    }
    const refreshTokenIdleTTL = Math.min(OAUTH_LIFETIMES.refreshIdleSeconds, left);
    return mayAdminister(directory, person, options.clientId)
      ? { refreshTokenIdleTTL }
      : {
          refreshTokenIdleTTL,
          accessTokenScope: options.requestedScope.filter((scope) => scope !== SCOPES.admin),
        };
  }

  // --- MCP. -------------------------------------------------------------------------------

  async #mcp(
    request: Request,
    env: ProviderEnv,
    ctx: ApiContext,
    snapshot: ServedSnapshot | null,
    trace: RequestTrace,
    session: RequestSession | null,
  ): Promise<Response> {
    // Before the first snapshot no credential resolves (governance names who may sign in), so
    // this answers only a request accepted without one being served: the stdio refusal's code.
    if (snapshot === null) {
      return json({ error: "no_snapshot", message: noSnapshot(this.runtime.config).message }, 503, {
        "retry-after": "60",
      });
    }
    // A Kiwi token carries its scopes in its props; an OAuth token's are the grant's.
    const token = tokenPropsSchema.safeParse(ctx.props);
    const grant = grantPropsSchema.safeParse(ctx.props);
    // A grant past its end (`grant_days` lowered below its age) is refused at once, not
    // when its access token expires; the client's refresh then ends it.
    if (grant.success && grantEnd(grant.data, snapshot.settings) <= this.#deps.clock.now()) {
      return json({ error: "invalid_token", reason: "grant_ended" }, 401, {
        "www-authenticate": `Bearer error="invalid_token", error_description="the sign-in has ended"`,
      });
    }
    let caller: Caller;
    try {
      caller = await trace.telemetry.span("kiwi.caller", {}, () =>
        resolveCaller(
          ctx.props,
          {
            scopes: token.success ? token.data.scopes : (ctx.auth?.scope ?? []),
            clientId: ctx.auth?.clientId ?? null,
            grantId: token.success ? null : grantIdOf(ctx.auth?.token ?? ""),
            grantEndsAt: grant.success ? grantEnd(grant.data, snapshot.settings) : null,
          },
          snapshot.governance.directory,
          deniedBy(session, this.runtime.coordinator),
        ),
      );
    } catch (error) {
      if (error instanceof CallerRefused) {
        return json({ error: "access_denied", reason: error.reason }, 403, {
          "www-authenticate": `Bearer error="invalid_token", error_description="${error.reason}"`,
        });
      }
      throw error;
    }
    const admitted = await trace.telemetry.span("kiwi.admit", {}, () =>
      this.#admit(`principal:${caller.principal.id}`),
    );
    if (!admitted) {
      return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
    }
    const configured = await this.runtime.telemetryFor(snapshot.settings);
    const telemetry =
      trace.timings === null ? configured : new TimingTelemetry(configured, trace.timings);
    const context: CallContext = {
      runtime: this.runtime,
      caller,
      snapshot,
      telemetry,
      waitUntil: (promise) =>
        ctx.waitUntil(promise.catch((error: unknown) => this.#backgroundFailed(error))),
      oauth: env.OAUTH_PROVIDER ?? null,
      published: session?.session.published ?? null,
    };
    const handler = createMcpHandler(() => buildMcpServer(requestSession(context)), {
      legacy: "stateless",
      logger: sdkLogger(telemetry),
      onerror: (error) =>
        telemetry.log("warn", "mcp request rejected", { "exception.message": error.message }),
    });
    return handler.fetch(request, {
      authInfo: {
        token: ctx.auth?.token ?? "",
        clientId: caller.clientId ?? caller.client,
        scopes: [...caller.scopes],
        ...(ctx.auth?.expiresAt === undefined ? {} : { expiresAt: ctx.auth.expiresAt }),
      },
    });
  }

  /**
   * The MCP server of a local stdio session, for a principal the operator names. The session
   * answers `initialize` and lists its tools whatever is served; each call reads the snapshot
   * served at that moment and resolves the principal in its governance again, so the session
   * follows every new snapshot, and its tool list lists `kiwi_admin` while the principal
   * administers (the host calls `refresh` to push that change without a call). A call before
   * the first snapshot, or for a principal its governance does not list or denies, is refused
   * with a typed error. Every call is audited like an HTTP one.
   */
  async stdio(
    principal: string,
    client: string,
    waitUntil: RequestContext["waitUntil"],
  ): Promise<SessionServer> {
    const runtime = this.runtime;
    const context = async (): Promise<CallContext> => {
      const snapshot = await runtime.snapshots.current(runtime.config.corpus);
      if (snapshot === null) {
        throw noSnapshot(runtime.config);
      }
      let caller: Caller;
      try {
        caller = stdioCaller(snapshot.governance.directory, principal, client);
      } catch (error) {
        if (error instanceof CallerRefused) {
          throw new ToolRefusal(
            error.reason,
            `${principal} is not a person or an agent of .kiwi/principals.yaml at ` +
              `${snapshot.pointer.commit}: start the session with --principal <id> of one.`,
          );
        }
        throw error;
      }
      if ((await runtime.coordinator.denied([`principal:${caller.principal.id}`])).length > 0) {
        throw new ToolRefusal("denied", `${principal} is denied on this deployment.`);
      }
      return {
        runtime,
        caller,
        snapshot,
        telemetry: await runtime.telemetryFor(snapshot.settings),
        waitUntil: (promise) =>
          waitUntil(promise.catch((error: unknown) => this.#backgroundFailed(error))),
        oauth: null,
      };
    };
    // `kiwi_admin` is listed while the caller administers: from the start, and as each call
    // or `refresh` resolves the caller again.
    let admin = false;
    try {
      const first = await context();
      admin = first.caller.admin && first.caller.scopes.includes(SCOPES.admin);
    } catch (error) {
      if (!(error instanceof ToolRefusal)) {
        throw error;
      }
    }
    return buildSessionServer({ runtime, admin, context });
  }

  #backgroundFailed(error: unknown): void {
    this.#deps.telemetry.log("error", "background work failed", {
      "exception.message": errorMessage(error),
    });
  }

  // --- Sign-in. ---------------------------------------------------------------------------

  async #default(
    request: Request,
    env: ProviderEnv,
    snapshot: ServedSnapshot | null,
  ): Promise<Response> {
    const url = new URL(request.url);
    const oauth = env.OAUTH_PROVIDER;
    if (oauth === undefined) {
      return json({ error: "server_error" }, 500);
    }
    if (url.pathname === PATHS.authorize && request.method === "GET") {
      return this.#authorize(request, oauth, snapshot);
    }
    if (url.pathname === PATHS.callback && request.method === "GET") {
      return this.#callback(request, oauth);
    }
    if (url.pathname === "/" && request.method === "GET") {
      return json({ name: "kiwi", mcp: resourceOf(this.runtime.config) }, 200);
    }
    return json({ error: "not_found" }, 404);
  }

  /**
   * `/authorize`: there is no consent page, so only a client listed in principals.yaml may
   * start an authorization: its grant is governance, reviewed like any change. An unlisted
   * client (an unknown CIMD URL, an id nobody listed) is refused here, before anything is
   * fetched or anyone is sent upstream, so no one can lure a person into authorizing a
   * client of their own; with every client known, the OAuth library's guidance allows
   * going upstream without asking. The library's browser-bound transaction handle is the
   * upstream `state`; the PKCE verifier stays in the transaction.
   */
  async #authorize(
    request: Request,
    oauth: OAuthHelpers,
    snapshot: ServedSnapshot | null,
  ): Promise<Response> {
    const clientId = new URL(request.url).searchParams.get("client_id") ?? "";
    const listed = snapshot === null ? null : listedClient(snapshot.governance.directory, clientId);
    if (listed === null) {
      return localError("this client is not one this knowledge base lets sign in");
    }
    let authRequest;
    try {
      authRequest = await oauth.parseAuthRequest(request);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        return error.redirectTo === undefined
          ? localError(error)
          : Response.redirect(error.redirectTo, 302);
      }
      throw error;
    }
    // Answered here, never redirected: the redirect is the very thing not trusted.
    if (adminRedirectRefused(listed, authRequest.scope, authRequest.redirectUri)) {
      return localError(
        "kiwi:admin is granted only to a client on this machine (a loopback redirect)",
      );
    }
    const signIn = snapshot === null ? null : await this.runtime.signIn(snapshot.settings);
    if (signIn === null) {
      return Response.redirect(
        authorizationErrorRedirect(
          authRequest,
          "temporarily_unavailable",
          "Sign-in is not set up yet.",
        ),
        302,
      );
    }
    const verifier = randomToken(32);
    const upstream = await oauth.beginUpstream(authRequest, {
      data: { verifier, provider: signIn.name },
    });
    const location = await signIn.begin({
      state: upstream.state,
      verifier,
      redirectUri: `${this.runtime.config.origin}${PATHS.callback}`,
    });
    upstream.headers.set("location", location);
    return new Response(null, { status: 302, headers: upstream.headers });
  }

  /** `/oauth/callback`: verify who signed in, match a principal, complete the grant. */
  async #callback(request: Request, oauth: OAuthHelpers): Promise<Response> {
    let resumed;
    try {
      resumed = await oauth.finishUpstream<{ verifier: string; provider: string }>(request);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        return localError(error);
      }
      throw error;
    }
    const { request: authRequest, data, headers } = resumed;
    const deny = (description: string): Response => {
      headers.set(
        "location",
        authorizationErrorRedirect(authRequest, "access_denied", description),
      );
      return new Response(null, { status: 302, headers });
    };
    const snapshot = await this.runtime.snapshots.current(this.runtime.config.corpus);
    const signIn = snapshot === null ? null : await this.runtime.signIn(snapshot.settings);
    if (snapshot === null || signIn?.name !== data.provider) {
      return deny("Sign-in changed while you were away; start again.");
    }
    const state = new URL(request.url).searchParams.get("state") ?? "";
    let identity;
    try {
      identity = await signIn.complete(request.url, {
        state,
        verifier: data.verifier,
        redirectUri: `${this.runtime.config.origin}${PATHS.callback}`,
      });
    } catch (error) {
      if (error instanceof SignInFailed) {
        return deny("Sign-in did not complete.");
      }
      throw error;
    }
    const { directory, labels } = snapshot.governance;
    if (listedClient(directory, authRequest.clientId) === null) {
      return deny("This client may no longer sign in.");
    }
    const person = personOf(directory, identity);
    if (person === null) {
      return deny("You are not a person of this knowledge base who may sign in.");
    }
    const denied = await this.runtime.coordinator.denied([
      `principal:${person.id}`,
      `client:${authRequest.clientId}`,
    ]);
    if (denied.length > 0) {
      return deny("Your access is revoked.");
    }
    const props: GrantProps = {
      v: 1,
      kind: "person",
      provider: identity.provider,
      subject: identity.subject,
      email: identity.email,
      principal: person.id,
      signedInAt: this.#deps.clock.now(),
    };
    const { redirectTo } = await oauth.completeAuthorization({
      request: authRequest,
      userId: encodeURIComponent(`${identity.provider}.${identity.subject}`),
      metadata: { principal: person.id },
      scope: grantedScopes(
        authRequest.scope,
        scopesSupported(labels),
        mayAdminister(directory, person, authRequest.clientId),
      ),
      props,
    });
    headers.set("location", redirectTo);
    return new Response(null, { status: 302, headers });
  }

  // --- Ingest. ----------------------------------------------------------------------------

  async #ingest(request: Request, url: URL, snapshot: ServedSnapshot | null): Promise<Response> {
    const ingest = this.#deps.components.ingest;
    const corpus = url.pathname.slice(PATHS.ingest.length);
    if (ingest === null || snapshot === null || corpus === "" || corpus.includes("/")) {
      return json({ error: "not_found" }, 404);
    }
    const challenge = { "www-authenticate": 'Bearer realm="kiwi"' };
    const bearer = /^Bearer[\t ]+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const verified = bearer === undefined ? null : await this.#kiwiToken(bearer);
    const resolved = verified?.result ?? null;
    if ((verified?.stopped ?? null) !== null) {
      return stoppedAnswer(verified?.stopped ?? "token_retired");
    }
    if (resolved === null) {
      return json({ error: "invalid_token" }, 401, challenge);
    }
    const props = resolved.props as TokenProps;
    let caller: Caller;
    try {
      caller = await resolveCaller(
        props,
        { scopes: props.scopes, clientId: null, grantId: null, grantEndsAt: null },
        snapshot.governance.directory,
        this.runtime.coordinator,
      );
    } catch (error) {
      if (error instanceof CallerRefused) {
        return json({ error: "invalid_token", reason: error.reason }, 401, challenge);
      }
      throw error;
    }
    if (!ingestCorpora(caller.scopes).includes(corpus)) {
      return json({ error: "insufficient_scope", scope: SCOPES.ingest(corpus) }, 403, {
        "www-authenticate": `Bearer error="insufficient_scope", scope="${SCOPES.ingest(corpus)}"`,
      });
    }
    return ingest.handle({
      corpus,
      principal: caller.principal.id,
      credential: caller.credential,
      request,
    });
  }

  // --- Kiwi Connect. ----------------------------------------------------------------------

  /** `/connect/signal`: a verified forge signal starts the jobs the build component names. */
  async #signal(request: Request): Promise<Response> {
    const forge = await this.runtime.forge();
    if (forge === null) {
      return json({ error: "not_found" }, 404);
    }
    const router = this.#deps.components.signals;
    const started: { jobs: JobStatus[] | null } = { jobs: null };
    let signal;
    try {
      // The delivery is claimed only after its jobs are durable (`jobs.start` is idempotent
      // by id), so Connect's redelivery after a failure here starts them.
      signal = await forge.verifySignal(request, async (verified) => {
        started.jobs =
          router === null
            ? null
            : await Promise.all(
                router
                  .route(verified)
                  .map((job) => this.#deps.jobs.start(job.kind, job.id, job.input)),
              );
      });
    } catch (error) {
      if (error instanceof ConnectError) {
        // Connect's keys could not be read: nothing is wrong with the signal, so it is
        // answered as retryable and Connect delivers it again.
        if (error.code === "upstream") {
          return json({ error: error.code }, 503, { "retry-after": "30" });
        }
        const status = error.code === "replay" ? 409 : error.code === "invalid_request" ? 400 : 401;
        return json({ error: error.code }, status);
      }
      throw error;
    }
    const { jobs } = started;
    if (signal === null || jobs === null) {
      return json({ accepted: false }, 202);
    }
    return json(
      { accepted: true, jobs: jobs.map((status) => ({ id: status.id, state: status.state })) },
      202,
    );
  }

  /**
   * `/connect/verify`: proves to Kiwi Connect that this origin holds the key being registered:
   * `KIWI_CONNECT_KEY_NEXT` while a registration is under way, else the registered key. A
   * `KIWI_CONNECT_KEY_NEXT` that is the registered key (left after a registration
   * completed) is no registration under way.
   */
  async #verify(request: Request): Promise<Response> {
    const forge = this.runtime.config.forge;
    if (forge.kind !== "connect") {
      return json({ error: "not_found" }, 404);
    }
    const next = await this.#deps.secrets.get(FORGE_SECRETS.connectKeyNext);
    const current = await this.#deps.secrets.get(FORGE_SECRETS.connectKey);
    const pending = next === null || sameKey(next, current) ? null : next;
    const key = JSON.parse(
      pending ?? current ?? (await this.#deps.secrets.require(FORGE_SECRETS.connectKey)),
    ) as JWK;
    return answerVerification(request, {
      connectUrl: forge.connectUrl,
      deploymentUrl: this.runtime.config.origin,
      privateJwk: key,
      installationIds: [forge.installationId],
      clock: this.#deps.clock,
    });
  }

  // --- Scheduled work and consumers. ----------------------------------------------------------

  /** The server's periodic tasks: moving audit batches out of the shard, OAuth cleanup. */
  tasks(): ScheduledTask[] {
    return [
      {
        name: "kiwi.audit.flush",
        periodMinutes: 1,
        run: async () => {
          const snapshot = await this.runtime.snapshots.current(this.runtime.config.corpus);
          await this.runtime.audit.flush(
            this.runtime.config.corpus,
            snapshot?.settings.telemetry.archive ?? true,
          );
        },
      },
      {
        name: "kiwi.tokens.expiring",
        periodMinutes: 1440,
        run: () => this.#tokensExpiring(),
      },
      {
        name: "kiwi.connect.mints",
        periodMinutes: 60,
        run: () => this.#connectMints(),
      },
      {
        name: "kiwi.oauth.purge",
        periodMinutes: 60,
        run: async () => {
          const provider = new OAuthProvider<ProviderEnv>(this.#providerOptions(null, null));
          await provider.purgeExpiredData({ OAUTH_KV: this.#deps.oauthKV }, { batchSize: 100 });
        },
      },
      ...(this.#deps.components.jobs.tasks ?? []),
    ];
  }

  /** `kiwi.token.expiring` once for each live token within a week of its expiry. */
  async #tokensExpiring(): Promise<void> {
    const coordinator = this.runtime.coordinator;
    const now = this.#deps.clock.now();
    for (const token of await coordinator.listTokens(null)) {
      const soon = token.expiresAt > now && token.expiresAt - now <= TOKEN_EXPIRY_NOTICE_MS;
      // A rotated token ends because it has a successor: nothing to renew.
      if (
        soon &&
        token.revokedAt === null &&
        (token.rotatedAt ?? null) === null &&
        (await coordinator.claim(`expiring:${token.id}`, token.expiresAt))
      ) {
        await this.runtime.emit("kiwi.token.expiring", {
          id: token.id,
          owner: token.owner,
          kind: token.kind,
          expires_at: new Date(token.expiresAt).toISOString(),
        });
      }
    }
  }

  /** `kiwi.connect.token_minted` for every installation token Kiwi Connect minted. */
  async #connectMints(): Promise<void> {
    const forge = await this.runtime.forge();
    if (!(forge instanceof ConnectForgeCredentials)) {
      return;
    }
    const cursor = await this.#deps.blobs.get(CONNECT_CURSOR);
    let after = cursor === null ? 0 : Number(fromUtf8(cursor)) || 0;
    for (let page = 0; page < 10; page += 1) {
      const { entries, next } = await forge.audit({ after, limit: 100 });
      for (const entry of entries) {
        if (
          entry.kind === "mint" &&
          (await this.runtime.coordinator.claim(
            `connect-mint:${entry.seq}`,
            Number.MAX_SAFE_INTEGER,
          ))
        ) {
          await this.runtime.emit("kiwi.connect.token_minted", {
            seq: entry.seq,
            at: entry.at,
            actor: entry.actor,
            detail: entry.detail as JsonValue,
          });
        }
        after = Math.max(after, entry.seq);
      }
      await this.#deps.blobs.put(CONNECT_CURSOR, utf8(String(after)));
      if (next === null) {
        return;
      }
    }
  }

  /** The event bus consumers of the current governance: one per telemetry webhook. */
  async consumers(): Promise<EventConsumer[]> {
    const snapshot = await this.runtime.snapshots.current(this.runtime.config.corpus);
    return (snapshot?.settings.telemetry.webhooks ?? []).map(
      (hook) =>
        new WebhookConsumer(hook, {
          origin: this.runtime.config.origin,
          corpus: this.runtime.config.corpus,
          coordinator: this.#deps.coordinator,
          secrets: this.runtime.governanceSecrets,
          clock: this.#deps.clock,
          fetch: this.#deps.fetch,
        }),
    );
  }
}

/** The grant id of an access token this library issued (`<user>:<grant>:<secret>`). */
/**
 * The answer to a rotated token presented after it stopped: a 401 like an expired token's,
 * whose reason tells the holder to use the token that replaced it (`token_retired`), or that
 * its family was revoked as a suspected theft (`token_reused`).
 */
function stoppedAnswer(reason: "token_retired" | "token_reused"): Response {
  return json({ error: "invalid_token", reason }, 401, {
    "www-authenticate": `Bearer error="invalid_token", error_description="${reason}"`,
  });
}

/** Whether an MCP request is one `kiwi_token rotate` call (read from a copy of its body). */
async function isRotateCall(request: Request): Promise<boolean> {
  try {
    const message: unknown = await request.clone().json();
    return rotateCallSchema.safeParse(message).success;
  } catch {
    return false;
  }
}

const rotateCallSchema = z.object({
  method: z.literal("tools/call"),
  params: z.object({
    name: z.literal("kiwi_token"),
    arguments: z.object({ action: z.literal("rotate") }),
  }),
});

function grantIdOf(token: string): string | null {
  const parts = token.split(":");
  return parts.length === 3 && parts[1] !== undefined && parts[1] !== "" ? parts[1] : null;
}

/** Routes the MCP SDK's diagnostics to the telemetry's logs. */
function sdkLogger(telemetry: Telemetry): {
  debug: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
} {
  return {
    debug: (...args) => telemetry.log("debug", args.map(String).join(" ")),
    warn: (...args) => telemetry.log("warn", args.map(String).join(" ")),
  };
}

/**
 * The response with its `Server-Timing` header. Inside the request's span (`whole`) the body
 * is read to its end, so the phases of a streamed MCP answer are all counted; outside it the
 * header is set on the body already read.
 */
async function withTimings(
  response: Response,
  timings: ServerTimings,
  whole: boolean,
): Promise<Response> {
  if (whole) {
    const body = response.body === null ? null : await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  const headers = new Headers(response.headers);
  headers.set("server-timing", timings.header());
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The deny-list as the request's session read it: the subjects among `subjects` denied
 * then, exactly what the coordinator's `denied` answers; asked of it when the session
 * listed none (more were denied than a session lists) or there is no session.
 */
function deniedBy(
  session: RequestSession | null,
  coordinator: CorpusClient,
): Pick<CorpusClient, "denied"> {
  const listed = session?.session.denied ?? null;
  if (listed === null) {
    return coordinator;
  }
  const denied = new Set(listed);
  return {
    denied: async (subjects) => subjects.filter((subject) => denied.has(subject)),
  };
}
