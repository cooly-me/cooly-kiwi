import { SignJWT } from "jose";
import { z } from "zod";
import { ConnectError } from "./errors.js";
import type { Clock, Fetch, InstallationToken, Permissions, RepositoryRef } from "./types.js";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_WEB = "https://github.com";

export interface GitHubEndpoints {
  /** The REST API base, `https://api.github.com` unless GitHub Enterprise Server. */
  api: string;
  /** The web base for OAuth, `https://github.com` unless GitHub Enterprise Server. */
  web: string;
}

export const GITHUB_DOT_COM: GitHubEndpoints = Object.freeze({ api: GITHUB_API, web: GITHUB_WEB });

const USER_AGENT = "kiwi-connect";

function apiHeaders(authorization: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": USER_AGENT,
    authorization,
  };
}

function basic(clientId: string, clientSecret: string): string {
  return `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
}

async function readJson<T>(response: Response, schema: z.ZodType<T>, what: string): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ConnectError("upstream", `GitHub answered ${what} with a body that is not JSON`);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ConnectError("upstream", `GitHub answered ${what} with an unexpected shape`);
  }
  return parsed.data;
}

function upstream(response: Response, what: string): ConnectError {
  return new ConnectError(
    "upstream",
    `GitHub refused ${what} (${response.status})`,
    response.status,
  );
}

/** A GitHub App JWT (RS256, `iat` 60 s in the past, `exp` 9 minutes ahead). */
export async function createAppJwt(
  appId: string,
  privateKey: CryptoKey,
  clock: Clock,
): Promise<string> {
  const now = Math.floor(clock.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(appId)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(privateKey);
}

const tokenResponse = z.object({
  token: z.string().min(1),
  expires_at: z.string(),
  permissions: z.record(z.string(), z.string()),
  repository_selection: z.enum(["all", "selected"]).optional(),
  repositories: z.array(z.object({ id: z.number().int(), full_name: z.string() })).optional(),
});

export interface MintRequest {
  installationId: number;
  repositories?: string[] | undefined;
  permissions: Permissions;
}

/** POST /app/installations/{id}/access_tokens, narrowed to the given repositories and permissions. */
export async function createInstallationToken(
  fetch: Fetch,
  endpoints: GitHubEndpoints,
  appJwt: string,
  request: MintRequest,
): Promise<InstallationToken> {
  const body: { repositories?: string[]; permissions: Permissions } = {
    permissions: request.permissions,
  };
  if (request.repositories !== undefined) body.repositories = request.repositories;
  const response = await fetch(
    `${endpoints.api}/app/installations/${request.installationId}/access_tokens`,
    {
      method: "POST",
      headers: { ...apiHeaders(`Bearer ${appJwt}`), "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (response.status !== 201) throw upstream(response, "the installation token");
  const data = await readJson(response, tokenResponse, "the installation token");
  const repositories: RepositoryRef[] | "all" =
    data.repositories !== undefined
      ? data.repositories.map((r) => ({ id: r.id, name: r.full_name }))
      : "all";
  return {
    token: data.token,
    expiresAt: data.expires_at,
    permissions: data.permissions,
    repositories,
  };
}

const installationResponse = z.object({
  id: z.number().int(),
  account: z.object({
    id: z.number().int(),
    login: z.string(),
    type: z.string(),
  }),
  suspended_at: z.string().nullable().optional(),
});

export interface InstallationAccount {
  id: number;
  login: string;
  type: "User" | "Organization";
  suspended: boolean;
}

/** GET /app/installations/{id}; `null` when the App has no such installation. */
export async function getInstallation(
  fetch: Fetch,
  endpoints: GitHubEndpoints,
  appJwt: string,
  installationId: number,
): Promise<InstallationAccount | null> {
  const response = await fetch(`${endpoints.api}/app/installations/${installationId}`, {
    headers: apiHeaders(`Bearer ${appJwt}`),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw upstream(response, "the installation");
  const data = await readJson(response, installationResponse, "the installation");
  const type = data.account.type === "Organization" ? "Organization" : "User";
  return {
    id: data.account.id,
    login: data.account.login,
    type,
    suspended: data.suspended_at !== null && data.suspended_at !== undefined,
  };
}

const checkTokenResponse = z.object({
  user: z.object({ id: z.number().int(), login: z.string() }),
});

/**
 * POST /applications/{client_id}/token: the user a token belongs to, only when the token
 * was issued to this App (`null` otherwise). A token of another app proves nothing here.
 */
export async function checkUserToken(
  fetch: Fetch,
  endpoints: GitHubEndpoints,
  clientId: string,
  clientSecret: string,
  token: string,
): Promise<{ id: number; login: string } | null> {
  const response = await fetch(`${endpoints.api}/applications/${clientId}/token`, {
    method: "POST",
    headers: { ...apiHeaders(basic(clientId, clientSecret)), "content-type": "application/json" },
    body: JSON.stringify({ access_token: token }),
  });
  if (response.status === 404 || response.status === 422) return null;
  if (!response.ok) throw upstream(response, "the token check");
  const data = await readJson(response, checkTokenResponse, "the token check");
  return data.user;
}

/** DELETE /applications/{client_id}/token: revokes a user token once it has served. */
export async function revokeUserToken(
  fetch: Fetch,
  endpoints: GitHubEndpoints,
  clientId: string,
  clientSecret: string,
  token: string,
): Promise<boolean> {
  const response = await fetch(`${endpoints.api}/applications/${clientId}/token`, {
    method: "DELETE",
    headers: { ...apiHeaders(basic(clientId, clientSecret)), "content-type": "application/json" },
    body: JSON.stringify({ access_token: token }),
  });
  return response.status === 204;
}

const membershipResponse = z.object({
  state: z.string(),
  role: z.string(),
  organization: z.object({ id: z.number().int() }),
});

/**
 * GET /user/memberships/orgs/{org} with the user's token: whether that user is an active
 * owner (`admin`) of the organisation with the given id. GitHub answers this for a GitHub
 * App user token only when the App holds the organisation permission Members (read), and
 * answers 403 otherwise (or when the organisation blocks the App): that is a configuration
 * problem, never an answer about the person.
 */
export async function isActiveOrgOwner(
  fetch: Fetch,
  endpoints: GitHubEndpoints,
  userToken: string,
  org: { id: number; login: string },
): Promise<boolean> {
  const response = await fetch(
    `${endpoints.api}/user/memberships/orgs/${encodeURIComponent(org.login)}`,
    { headers: apiHeaders(`Bearer ${userToken}`) },
  );
  if (response.status === 404) return false;
  if (response.status === 403) {
    throw new ConnectError(
      "misconfigured",
      "GitHub refused the organisation membership check: the App needs the Members (read) organisation permission",
      403,
    );
  }
  if (!response.ok) throw upstream(response, "the organisation membership");
  const data = await readJson(response, membershipResponse, "the organisation membership");
  return data.state === "active" && data.role === "admin" && data.organization.id === org.id;
}

const oauthTokenResponse = z.union([
  z.object({ access_token: z.string().min(1) }),
  z.object({ error: z.string(), interval: z.number().optional() }),
]);

/** POST /login/oauth/access_token for the web flow, with the PKCE verifier. */
export async function exchangeOAuthCode(
  fetch: Fetch,
  endpoints: GitHubEndpoints,
  params: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  },
): Promise<string> {
  const response = await fetch(`${endpoints.web}/login/oauth/access_token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": USER_AGENT,
    },
    body: JSON.stringify({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    }),
  });
  if (!response.ok) throw upstream(response, "the code exchange");
  const data = await readJson(response, oauthTokenResponse, "the code exchange");
  if ("error" in data) {
    throw new ConnectError("sign_in_failed", `GitHub refused the code exchange (${data.error})`);
  }
  return data.access_token;
}

const userResponse = z.object({ id: z.number().int().positive(), login: z.string() });
const emailsResponse = z.array(
  z.object({ email: z.string(), primary: z.boolean(), verified: z.boolean() }),
);

/** GET /user and /user/emails: the GitHub id, login and verified primary email. */
export async function readVerifiedUser(
  fetch: Fetch,
  endpoints: GitHubEndpoints,
  userToken: string,
): Promise<{ githubId: number; login: string; email: string }> {
  const [userRes, emailsRes] = await Promise.all([
    fetch(`${endpoints.api}/user`, { headers: apiHeaders(`Bearer ${userToken}`) }),
    fetch(`${endpoints.api}/user/emails`, { headers: apiHeaders(`Bearer ${userToken}`) }),
  ]);
  if (!userRes.ok) throw upstream(userRes, "the user");
  if (!emailsRes.ok) throw upstream(emailsRes, "the user's emails");
  const user = await readJson(userRes, userResponse, "the user");
  const emails = await readJson(emailsRes, emailsResponse, "the user's emails");
  const primary = emails.find((e) => e.primary && e.verified);
  if (primary === undefined) {
    throw new ConnectError("sign_in_failed", "the GitHub account has no verified primary email");
  }
  return { githubId: user.id, login: user.login, email: primary.email };
}

export function authorizeUrl(
  endpoints: GitHubEndpoints,
  params: { clientId: string; redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(`${endpoints.web}/login/oauth/authorize`);
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}
