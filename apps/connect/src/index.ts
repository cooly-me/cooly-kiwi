import { decodeJwt } from "jose";
import {
  ConnectError,
  GITHUB_WEBHOOK_MAX_BYTES,
  KIWI_APP_PERMISSIONS,
  SIGNAL_KINDS,
  SIGNAL_PATH,
  codeChallengeSchema,
  deliveryIdSchema,
  installationIdSchema,
  readBodyLimited,
  registrationRequestSchema,
  signalFromWebhook,
  stateSchema,
  utf8Bytes,
  verifyGitHubWebhookSignature,
} from "@kiwi/connect-client";
import { z } from "zod";
import type { ConnectDO } from "./connect-do.js";
import { loadKeyring, readConfig, type Config, type Env } from "./env.js";
import { errorResponse, failure, failureResponse, json, redirect } from "./http.js";

export { ConnectDO } from "./connect-do.js";

const REQUEST_MAX_BYTES = 8 * 1024;
const REGISTRATION_MAX_BYTES = 16 * 1024;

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

async function handleWebhook(request: Request, env: Env, config: Config): Promise<Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > GITHUB_WEBHOOK_MAX_BYTES)
    return json({ error: "invalid_request", message: "too large" }, 413);
  const body = await readBodyLimited(request.body, GITHUB_WEBHOOK_MAX_BYTES);
  const valid = await verifyGitHubWebhookSignature(
    config.GITHUB_WEBHOOK_SECRET,
    body,
    request.headers.get("x-hub-signature-256"),
  );
  if (!valid)
    return failureResponse(failure("bad_signature", "the webhook signature does not verify"));
  const event = request.headers.get("x-github-event") ?? "";
  const delivery = deliveryIdSchema.safeParse(request.headers.get("x-github-delivery"));
  if (!delivery.success)
    return failureResponse(failure("invalid_request", "the delivery id is missing"));
  if (!(SIGNAL_KINDS as readonly string[]).includes(event)) return json({ relayed: false }, 202);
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
  const jwt = new TextDecoder()
    .decode(await readBodyLimited(request.body, REQUEST_MAX_BYTES))
    .trim();
  let installationId: number;
  try {
    const parsed = installationIdSchema.safeParse(decodeJwt(jwt).installation_id);
    if (!parsed.success)
      return failureResponse(failure("invalid_request", "installation_id is missing"));
    installationId = parsed.data;
  } catch {
    return failureResponse(failure("invalid_request", "the body is not a JWT"));
  }
  const stub = await installationObject(env, config, installationId);
  const result = path === "/token" ? await stub.mint(jwt) : await stub.readAudit(jwt);
  if (!result.ok) return failureResponse(result);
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
async function handleLogin(url: URL, env: Env, config: Config): Promise<Response> {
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

async function handleCallback(url: URL, env: Env, config: Config): Promise<Response> {
  const match = callbackState.exec(url.searchParams.get("state") ?? "");
  const installation = installationIdSchema.safeParse(match?.[1]);
  const id = match?.[2];
  if (!installation.success || id === undefined) {
    return failureResponse(failure("invalid_request", "the sign-in is unknown"));
  }
  const stub = await installationObject(env, config, installation.data);
  const result = await stub.completeLogin({
    id,
    code: url.searchParams.get("code"),
    error: url.searchParams.get("error"),
  });
  return result.ok ? redirect(result.location) : failureResponse(result);
}

async function handleRegister(request: Request, env: Env, config: Config): Promise<Response> {
  const authorization = request.headers.get("authorization") ?? "";
  const token = /^Bearer ([A-Za-z0-9_]{20,255})$/.exec(authorization)?.[1];
  if (token === undefined) {
    return failureResponse(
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
  const stub = await installationObject(env, config, parsed.data.installation_id);
  const result = await stub.register(token, parsed.data);
  return result.ok ? json(result.registration, 201) : failureResponse(result);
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
      permissions: KIWI_APP_PERMISSIONS,
    },
    200,
    { "cache-control": "public, max-age=300" },
  );
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const config = readConfig(env);
  const post = request.method === "POST";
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
      return request.method === "GET" ? handleLogin(url, env, config) : methodNotAllowed("GET");
    case "/callback":
      return request.method === "GET" ? handleCallback(url, env, config) : methodNotAllowed("GET");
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

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      return errorResponse(error);
    }
  },
} satisfies ExportedHandler<Env>;
