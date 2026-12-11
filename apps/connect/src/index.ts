import { decodeJwt } from "jose";
import {
  ConnectError,
  KIWI_APP_PERMISSIONS,
  KIWI_TOKEN_PERMISSIONS,
  SIGNAL_KINDS,
  SIGNAL_PATH,
  VERIFY_PATH,
  github,
  codeChallengeSchema,
  deliveryIdSchema,
  installationIdSchema,
  readBodyLimited,
  registrationRequestSchema,
  signalFromWebhook,
  stateSchema,
  utf8Bytes,
  verifyGitHubWebhookSignature,
  type ConnectErrorCode,
} from "@kiwi/connect-client";
import { z } from "zod";
import type { ConnectDO } from "./connect-do.js";
import { loadKeyring, readConfig, type Config, type Env } from "./env.js";
import { errorResponse, failure, failureResponse, json, redirect, type Failure } from "./http.js";

export { ConnectDO } from "./connect-do.js";

const REQUEST_MAX_BYTES = 8 * 1024;
const REGISTRATION_MAX_BYTES = 16 * 1024;
/**
 * The largest webhook Connect reads. GitHub sends up to 25 MB, but the events relayed are
 * far smaller except a push listing up to 2048 commits or an installation listing
 * thousands of repositories; those are refused unread (413), and the deployment's
 * reconcile tick picks the change up instead.
 */
export const WEBHOOK_MAX_BYTES = 1024 * 1024;

/** The caller's address as Cloudflare reports it. */
function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

async function within(limiter: RateLimit, key: string): Promise<boolean> {
  return (await limiter.limit({ key })).success;
}

function rateLimited(): Response {
  return failureResponse(failure("rate_limited", "too many requests"));
}

/** Refusals a caller without valid credentials can provoke. */
const UNAUTHENTICATED: readonly ConnectErrorCode[] = Object.freeze([
  "invalid_request",
  "bad_signature",
  "expired",
  "replay",
  "wrong_audience",
  "unknown_key",
  "not_registered",
  "forbidden",
]);

/**
 * Answers a refusal, counting it against the caller's IP when it is one an unauthenticated
 * caller provoked; past the limit the caller is answered 429. Installation buckets count
 * only authenticated requests, so failures never spend them.
 */
async function refuse(env: Env, ip: string, f: Failure): Promise<Response> {
  if (UNAUTHENTICATED.includes(f.error) && !(await within(env.RL_AUTH_FAIL, ip)))
    return rateLimited();
  return failureResponse(f);
}

/**
 * The Durable Object of an installation. Its name is an HMAC of the installation id under
 * a secret key, so names are opaque and cannot be derived without the key.
 */
async function installationObject(
  env: Env,
  config: Config,
  installationId: number,
): Promise<DurableObjectStub<ConnectDO>> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(config.DO_NAME_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, utf8Bytes(`installation:${installationId}`)),
  );
  const name = Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return env.CONNECT.get(env.CONNECT.idFromName(name));
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "invalid_request", message: `use ${allow}` }, 405, { allow });
}

/**
 * POST /webhook. The event and delivery headers are checked before the body is read, so an
 * event Kiwi does not relay costs nothing, and at most `WEBHOOK_MAX_BYTES` is ever read
 * before the signature is verified.
 */
async function handleWebhook(request: Request, env: Env, config: Config): Promise<Response> {
  const event = request.headers.get("x-github-event") ?? "";
  if (!(SIGNAL_KINDS as readonly string[]).includes(event)) {
    await request.body?.cancel();
    return json({ relayed: false }, 202);
  }
  const delivery = deliveryIdSchema.safeParse(request.headers.get("x-github-delivery"));
  if (!delivery.success) {
    await request.body?.cancel();
    return failureResponse(failure("invalid_request", "the delivery id is missing"));
  }
  const tooLarge = () => json({ error: "invalid_request", message: "too large" }, 413);
  if (Number(request.headers.get("content-length") ?? "0") > WEBHOOK_MAX_BYTES) {
    await request.body?.cancel();
    return tooLarge();
  }
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await readBodyLimited(request.body, WEBHOOK_MAX_BYTES);
  } catch {
    return tooLarge();
  }
  const valid = await verifyGitHubWebhookSignature(
    config.GITHUB_WEBHOOK_SECRET,
    body,
    request.headers.get("x-hub-signature-256"),
  );
  if (!valid) {
    return failureResponse(failure("bad_signature", "the webhook signature does not verify"));
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return failureResponse(failure("invalid_request", "the webhook body is not JSON"));
  }
  const signal = signalFromWebhook(event, delivery.data, payload);
  if (signal === null) return json({ relayed: false }, 202);
  const stub = await installationObject(env, config, signal.installationId);
  const result = await stub.relay(signal);
  return json({ relayed: result.queued, duplicate: result.duplicate }, 202);
}

/** `/token` and `/audit`: the body is the deployment's signed request (a compact JWT). */
async function handleSignedRequest(
  request: Request,
  env: Env,
  config: Config,
  path: "/token" | "/audit",
): Promise<Response> {
  const ip = clientIp(request);
  const jwt = new TextDecoder()
    .decode(await readBodyLimited(request.body, REQUEST_MAX_BYTES))
    .trim();
  let installationId: number;
  try {
    const parsed = installationIdSchema.safeParse(decodeJwt(jwt).installation_id);
    if (!parsed.success) {
      return refuse(env, ip, failure("invalid_request", "installation_id is missing"));
    }
    installationId = parsed.data;
  } catch {
    return refuse(env, ip, failure("invalid_request", "the body is not a JWT"));
  }
  const stub = await installationObject(env, config, installationId);
  const result = path === "/token" ? await stub.mint(jwt) : await stub.readAudit(jwt);
  if (!result.ok) return refuse(env, ip, result);
  return json(Object.fromEntries(Object.entries(result).filter(([key]) => key !== "ok")));
}

const loginQuery = z.object({
  installation_id: installationIdSchema,
  redirect_uri: z.string().min(1).max(2000),
  state: stateSchema,
  code_challenge: codeChallengeSchema,
  code_challenge_method: z.literal("S256"),
});

/**
 * GET /login. Every refusal is answered here, never by redirecting: only an exact
 * registered redirect URI is ever redirected to, and only from /callback.
 */
async function handleLogin(
  request: Request,
  url: URL,
  env: Env,
  config: Config,
): Promise<Response> {
  if (!(await within(env.RL_LOGIN, clientIp(request)))) return rateLimited();
  const query = loginQuery.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) {
    return failureResponse(
      failure(
        "invalid_request",
        "installation_id, redirect_uri, state and an S256 code_challenge are required",
      ),
    );
  }
  const stub = await installationObject(env, config, query.data.installation_id);
  const result = await stub.beginLogin({
    redirectUri: query.data.redirect_uri,
    state: query.data.state,
    codeChallenge: query.data.code_challenge,
  });
  return result.ok ? redirect(result.location) : failureResponse(result);
}

const callbackState = /^([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/;

async function handleCallback(
  request: Request,
  url: URL,
  env: Env,
  config: Config,
): Promise<Response> {
  const ip = clientIp(request);
  const match = callbackState.exec(url.searchParams.get("state") ?? "");
  const installation = installationIdSchema.safeParse(match?.[1]);
  const id = match?.[2];
  if (!installation.success || id === undefined) {
    return refuse(env, ip, failure("invalid_request", "the sign-in is unknown"));
  }
  const stub = await installationObject(env, config, installation.data);
  const result = await stub.completeLogin({
    id,
    code: url.searchParams.get("code"),
    error: url.searchParams.get("error"),
  });
  return result.ok ? redirect(result.location) : refuse(env, ip, result);
}

/**
 * POST /register. The GitHub token is checked here, before any installation's object is
 * reached: a token that is not a user token of this App counts against the caller's IP,
 * and registrations are limited per verified GitHub user.
 */
async function handleRegister(request: Request, env: Env, config: Config): Promise<Response> {
  const ip = clientIp(request);
  const authorization = request.headers.get("authorization") ?? "";
  const token = /^Bearer ([A-Za-z0-9_]{20,255})$/.exec(authorization)?.[1];
  if (token === undefined) {
    return refuse(
      env,
      ip,
      failure("forbidden", "a GitHub user token from the device flow is required"),
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(
      new TextDecoder().decode(await readBodyLimited(request.body, REGISTRATION_MAX_BYTES)),
    );
  } catch (error) {
    if (error instanceof ConnectError) throw error;
    return failureResponse(failure("invalid_request", "the body is not JSON"));
  }
  const parsed = registrationRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return failureResponse(
      failure(
        "invalid_request",
        "installation_id, url, jwk (a public P-256 key) and redirect_uris are required",
      ),
    );
  }
  const endpoints = github.GITHUB_DOT_COM;
  const user = await github.checkUserToken(
    outbound,
    endpoints,
    config.GITHUB_CLIENT_ID,
    config.GITHUB_CLIENT_SECRET,
    token,
  );
  if (user === null) {
    return refuse(
      env,
      ip,
      failure("forbidden", "the GitHub token is not a user token of the Kiwi App"),
    );
  }
  try {
    if (!(await within(env.RL_REGISTER, `github:${user.id}`))) return rateLimited();
    const stub = await installationObject(env, config, parsed.data.installation_id);
    const result = await stub.register(token, user, parsed.data);
    return result.ok ? json(result.registration, 201) : failureResponse(result);
  } finally {
    await github
      .revokeUserToken(
        outbound,
        endpoints,
        config.GITHUB_CLIENT_ID,
        config.GITHUB_CLIENT_SECRET,
        token,
      )
      .catch(() => false);
  }
}

/** Outbound fetch, resolved at call time. */
function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init);
}

function metadata(config: Config): Response {
  const issuer = config.CONNECT_ISSUER;
  return json(
    {
      issuer,
      client_id: config.GITHUB_CLIENT_ID,
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      login_endpoint: `${issuer}/login`,
      token_endpoint: `${issuer}/token`,
      audit_endpoint: `${issuer}/audit`,
      registration_endpoint: `${issuer}/register`,
      signal_path: SIGNAL_PATH,
      verify_path: VERIFY_PATH,
      permissions: KIWI_APP_PERMISSIONS,
      token_permissions: KIWI_TOKEN_PERMISSIONS,
    },
    200,
    { "cache-control": "public, max-age=300" },
  );
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const config = readConfig(env);
  const post = request.method === "POST";
  const limitedByIp = url.pathname !== "/webhook" && !url.pathname.startsWith("/.well-known/");
  if (limitedByIp && !(await within(env.RL_IP, clientIp(request)))) return rateLimited();
  switch (url.pathname) {
    case "/webhook":
      return post ? handleWebhook(request, env, config) : methodNotAllowed("POST");
    case "/token":
    case "/audit":
      return post
        ? handleSignedRequest(request, env, config, url.pathname)
        : methodNotAllowed("POST");
    case "/register":
      return post ? handleRegister(request, env, config) : methodNotAllowed("POST");
    case "/login":
      return request.method === "GET"
        ? handleLogin(request, url, env, config)
        : methodNotAllowed("GET");
    case "/callback":
      return request.method === "GET"
        ? handleCallback(request, url, env, config)
        : methodNotAllowed("GET");
    case "/.well-known/jwks.json": {
      const { published } = await loadKeyring(config);
      return json({ keys: published }, 200, { "cache-control": "public, max-age=300" });
    }
    case "/.well-known/kiwi-connect":
      return metadata(config);
    default:
      return json({ error: "invalid_request", message: "not found" }, 404);
  }
}

export default Object.freeze({
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      return errorResponse(error);
    }
  },
} satisfies ExportedHandler<Env>);
