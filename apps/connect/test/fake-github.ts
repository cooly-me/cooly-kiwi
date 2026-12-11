import { importSPKI, jwtVerify } from "jose";
import { answerVerification, sha256Base64Url, type DeploymentKey } from "@kiwi/connect-client";

export interface FakeAccount {
  id: number;
  login: string;
  type: "User" | "Organization";
}

export interface FakeUser {
  id: number;
  login: string;
  emails: { email: string; primary: boolean; verified: boolean }[];
}

interface UserToken {
  user: FakeUser;
  /** Whether the token was issued to the Kiwi App (another app's token fails the check). */
  ofThisApp: boolean;
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}

/**
 * GitHub's API and web endpoints, and the deployments Connect relays to, as one in-memory
 * fake. It checks what GitHub would check (App JWTs, Basic client credentials, PKCE).
 */
export class FakeGitHub {
  readonly installations = new Map<number, { account: FakeAccount; suspended?: boolean }>();
  readonly tokens = new Map<string, UserToken>();
  readonly orgRoles = new Map<string, Map<number, "admin" | "member">>();
  readonly codes = new Map<string, { token: string; challenge: string }>();
  readonly revoked = new Set<string>();
  readonly requests: RecordedRequest[] = [];
  readonly signals: RecordedRequest[] = [];
  readonly verifications: RecordedRequest[] = [];
  /** Per deployment origin, the statuses it answers signals with, in order; 204 once exhausted. */
  readonly signalStatuses = new Map<string, number[]>();
  /** The App's organisation permissions; without `members`, GitHub refuses membership checks. */
  readonly appPermissions = new Set<string>(["members"]);
  /** Deployments by origin: the key they hold and the installations they serve. */
  readonly deployments = new Map<string, { key: DeploymentKey; installationIds: number[] }>();
  /** Per origin, an answer to the proof-of-control request replacing the deployment's own. */
  readonly verifyOverrides = new Map<string, () => Response>();
  private next = 1;

  constructor(
    private readonly appPublicKeyPem: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {}

  addInstallation(id: number, account: FakeAccount, suspended = false): void {
    this.installations.set(id, { account, suspended });
  }

  /** A user token as the device flow or code exchange would give it. */
  issueToken(user: FakeUser, ofThisApp = true): string {
    const token = `ghu_${user.login}${this.next++}${"x".repeat(24)}`;
    this.tokens.set(token, { user, ofThisApp });
    return token;
  }

  /** A web-flow code GitHub would hand back to /callback for this user. */
  async authorize(user: FakeUser, authorizeUrl: string): Promise<{ code: string; state: string }> {
    const url = new URL(authorizeUrl);
    const code = `code${this.next++}`;
    this.codes.set(code, {
      token: this.issueToken(user),
      challenge: url.searchParams.get("code_challenge") ?? "",
    });
    return { code, state: url.searchParams.get("state") ?? "" };
  }

  readonly fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    const recorded = { method: request.method, url: request.url, headers: request.headers, body };
    const url = new URL(request.url);
    if (url.origin === "https://api.github.com" || url.origin === "https://github.com") {
      this.requests.push(recorded);
      return this.github(url, recorded);
    }
    if (url.pathname === "/connect/verify") {
      this.verifications.push(recorded);
      const override = this.verifyOverrides.get(url.origin);
      if (override !== undefined) return override();
      const deployment = this.deployments.get(url.origin);
      if (deployment === undefined) return new Response(null, { status: 404 });
      return answerVerification(new Request(request.url, { method: "POST", body }), {
        connectUrl: "https://connect.test",
        deploymentUrl: url.origin,
        privateJwk: deployment.key.privateJwk,
        installationIds: deployment.installationIds,
      });
    }
    if (url.pathname === "/connect/signal") {
      this.signals.push(recorded);
      return new Response(null, { status: this.signalStatuses.get(url.origin)?.shift() ?? 204 });
    }
    throw new Error(`unexpected request ${request.method} ${url.origin}${url.pathname}`);
  };

  private bearer(request: RecordedRequest): string {
    return /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  }

  private async appJwtValid(request: RecordedRequest): Promise<boolean> {
    try {
      const key = await importSPKI(this.appPublicKeyPem, "RS256");
      const { payload } = await jwtVerify(this.bearer(request), key, {
        algorithms: ["RS256"],
        issuer: this.clientId,
      });
      return (
        typeof payload.iat === "number" &&
        typeof payload.exp === "number" &&
        payload.exp - payload.iat <= 600
      );
    } catch {
      return false;
    }
  }

  private clientValid(request: RecordedRequest): boolean {
    return (
      request.headers.get("authorization") ===
      `Basic ${btoa(`${this.clientId}:${this.clientSecret}`)}`
    );
  }

  private userOf(request: RecordedRequest): UserToken | undefined {
    const token = this.bearer(request);
    return this.revoked.has(token) ? undefined : this.tokens.get(token);
  }

  private async github(url: URL, request: RecordedRequest): Promise<Response> {
    const path = url.pathname;
    const installationMatch = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(path);
    if (installationMatch !== null) {
      if (!(await this.appJwtValid(request)))
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      const installation = this.installations.get(Number(installationMatch[1]));
      if (installation === undefined)
        return Response.json({ message: "Not Found" }, { status: 404 });
      if (installationMatch[2] === undefined) {
        return Response.json({
          id: Number(installationMatch[1]),
          account: installation.account,
          suspended_at: installation.suspended === true ? "2026-01-01T00:00:00Z" : null,
        });
      }
      const asked = JSON.parse(request.body) as {
        repositories?: string[];
        permissions: Record<string, string>;
      };
      return Response.json(
        {
          token: `ghs_minted${this.next++}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: asked.permissions,
          repository_selection: asked.repositories === undefined ? "all" : "selected",
          ...(asked.repositories === undefined
            ? {}
            : {
                repositories: asked.repositories.map((name, i) => ({
                  id: 1000 + i,
                  full_name: `${installation.account.login}/${name}`,
                })),
              }),
        },
        { status: 201 },
      );
    }
    if (path === "/applications/Iv1.testclient/token") {
      if (!this.clientValid(request))
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      const token = (JSON.parse(request.body) as { access_token: string }).access_token;
      const found = this.revoked.has(token) ? undefined : this.tokens.get(token);
      if (request.method === "DELETE") {
        this.revoked.add(token);
        return new Response(null, { status: 204 });
      }
      if (found === undefined || !found.ofThisApp)
        return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({
        user: { id: found.user.id, login: found.user.login },
        token: "redacted",
      });
    }
    const membership = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(path);
    if (membership !== null) {
      const user = this.userOf(request);
      if (user === undefined) return Response.json({ message: "Bad credentials" }, { status: 401 });
      if (!this.appPermissions.has("members")) {
        return Response.json(
          { message: "Resource not accessible by integration" },
          { status: 403 },
        );
      }
      const org = [...this.installations.values()].find(
        (i) => i.account.login === membership[1],
      )?.account;
      const role = this.orgRoles.get(membership[1] ?? "")?.get(user.user.id);
      if (org === undefined || role === undefined)
        return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({
        state: "active",
        role,
        organization: { id: org.id, login: org.login },
      });
    }
    if (path === "/user" || path === "/user/emails") {
      const user = this.userOf(request);
      if (user === undefined) return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json(
        path === "/user" ? { id: user.user.id, login: user.user.login } : user.user.emails,
      );
    }
    if (path === "/login/oauth/access_token") {
      const params = JSON.parse(request.body) as Record<string, string>;
      const grant = this.codes.get(params.code ?? "");
      if (
        params.client_id !== this.clientId ||
        params.client_secret !== this.clientSecret ||
        grant === undefined ||
        (await sha256Base64Url(params.code_verifier ?? "")) !== grant.challenge
      ) {
        return Response.json({ error: "bad_verification_code" });
      }
      this.codes.delete(params.code ?? "");
      return Response.json({ access_token: grant.token, token_type: "bearer" });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  }
}
