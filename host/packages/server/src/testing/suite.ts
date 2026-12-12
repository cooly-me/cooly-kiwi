import { generateDeploymentKey, pkceChallenge, randomToken } from "@kiwi/connect-client";
import { fromUtf8, mintToken, type BlobStore, type CorpusClient } from "@kiwi/ports";
import { SeededRandom } from "@kiwi/ports/testing";
import { describe, expect, it } from "vitest";
import { clientStamp } from "../identity/caller.js";
import { SCOPES } from "../identity/scopes.js";
import { TOOL_NAMES } from "../mcp/server.js";
import { signWebhook } from "../telemetry/webhooks.js";
import { fakeCommit, type FakeConnect } from "./fakes.js";
import type { McpTestSession } from "./session.js";

/**
 * The server's behaviour on an adapter: OAuth end to end with a fake Kiwi Connect, CIMD
 * narrowing, Kiwi tokens (scopes, expiry, revocation), audience binding, the MCP tools and
 * their auth errors, stdio sessions before and after the first snapshot, audit, telemetry
 * webhooks (signing, retries, dead letters, replay, the kill switch) and the Connect
 * endpoints. Each adapter runs it with its own harness.
 */
export interface ServerHarness {
  readonly origin: string;
  readonly corpus: string;
  readonly connect: FakeConnect;
  readonly blobs: BlobStore;
  readonly coordinator: CorpusClient;
  /** A request to the deployment. */
  fetch(request: Request): Promise<Response>;
  /** The same deployment's storage served under another origin (another deployment's audience). */
  peer(origin: string): (request: Request) => Promise<Response>;
  /** Builds and publishes a snapshot of `files` at `commit`. */
  publish(commit: string, files: Readonly<Record<string, string>>): Promise<void>;
  /** Serves a Client ID Metadata Document at `url` to the OAuth library. */
  serveCimd(url: string, document: Readonly<Record<string, unknown>>): Promise<void>;
  /** Webhook posts the deployment sent; `status` is what the destination answers. */
  readonly webhooks: { readonly posts: WebhookPost[]; status: number };
  /** Moves audit batches out and delivers every telemetry event, retries included. */
  deliver(): Promise<void>;
  /** Moves audit batches out and makes one delivery attempt of what is due, no retries. */
  attempt(): Promise<void>;
  /** A stdio session's MCP server for `principal` as `client` (default `cli`), connected. */
  session(principal: string, client?: string): Promise<McpTestSession>;
  /** Runs one of the server's scheduled tasks now. */
  tick(task: string): Promise<void>;
  /** Moves the deployment's clock forward, where the adapter can (`null`: it cannot). */
  readonly advance: ((ms: number) => Promise<void>) | null;
}

export interface WebhookPost {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The secrets a harness sets: the deployment key and a webhook destination's secret. */
export async function harnessSecrets(): Promise<Record<string, string>> {
  const key = await generateDeploymentKey();
  return {
    KIWI_CONNECT_KEY: JSON.stringify(key.privateJwk),
    KIWI_USER_SIEM: `whsec_${btoa("kiwi-test-webhook-secret-32bytes")}`,
  };
}

const CIMD = "https://client.example/kiwi.json";
const CIMD_PUBLIC = "https://narrow.example/kiwi.json";
const CIMD_UNLISTED = "https://unlisted.example/kiwi.json";
/** A native client's loopback redirect, and a web client's. */
const REDIRECT = "http://127.0.0.1:43123/callback";
const WEB_REDIRECT = "https://client.example/callback";

export const SUITE_PRINCIPALS = `
principals:
  - id: alice
    name: Alice
    groups: [finance]
    sso: true
    github: 1001
  - id: bob
    groups: []
    sso: true
    emails: [bob@acme.test]
  - id: carol
    groups: [finance]
    github: 1003
  - id: dave
    groups: []
    sso: true
    github: 1004
    emails: [dave@acme.test]
  - id: release-bot
    kind: agent
    owner: alice
    groups: [finance]
clients:
  - id: ${CIMD}
    admin: true
  - id: ${CIMD_PUBLIC}
    labels: [public]
default_client:
  labels: [public, internal]
admins: [alice]
`;

export const SUITE_TOML = `
[corpus]
namespace = "acme"

[telemetry.webhooks.siem]
url = "https://siem.example/hook"
secret = "KIWI_USER_SIEM"
events = ["kiwi.audit", "kiwi.token.*"]
batch = 10
`;

export const SUITE_FILES = Object.freeze({
  ".kiwi/kiwi.toml": SUITE_TOML,
  ".kiwi/principals.yaml": SUITE_PRINCIPALS,
  KIWIOWNERS: "* label=internal\nfinance/ label=finance\nvision.md label=public\n",
  "vision.md": "# Vision\nThe budget serves people.\n",
  "finance/budget.md": "# Budget 2027\nThe budget is confidential.\n",
  "runbooks/deploy.md": "# Deploy\nHow the budget service deploys.\n",
});

interface Tokens {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly scope?: string;
}

function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0] ?? "")
    .join("; ");
}

async function cimdDocument(harness: ServerHarness, url: string): Promise<void> {
  await harness.serveCimd(url, {
    client_id: url,
    client_name: "Test client",
    redirect_uris: [REDIRECT, WEB_REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
}

/** Runs the OAuth flow for the fake Connect's current user; resolves the client's redirect. */
async function authorize(
  harness: ServerHarness,
  clientId: string,
  scope: string,
  redirectUri = REDIRECT,
): Promise<{ redirect: URL; verifier: string }> {
  const verifier = randomToken(32);
  const url = new URL(`${harness.origin}/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scope);
  url.searchParams.set("state", "client-state");
  url.searchParams.set("code_challenge", await pkceChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", `${harness.origin}/mcp`);
  const start = await harness.fetch(new Request(url, { redirect: "manual" }));
  expect(start.status).toBe(302);
  const login = new URL(start.headers.get("location") ?? "");
  expect(login.origin).toBe(harness.connect.origin);
  const back = await harness.connect.handle(new Request(login));
  const callback = new URL(back?.headers.get("location") ?? "");
  expect(callback.origin + callback.pathname).toBe(`${harness.origin}/oauth/callback`);
  const done = await harness.fetch(
    new Request(callback, { headers: { cookie: cookiesOf(start) }, redirect: "manual" }),
  );
  expect(done.status).toBe(302);
  return { redirect: new URL(done.headers.get("location") ?? ""), verifier };
}

async function signIn(
  harness: ServerHarness,
  clientId: string,
  scope = "kiwi:read",
): Promise<Tokens> {
  const { redirect, verifier } = await authorize(harness, clientId, scope);
  const code = redirect.searchParams.get("code");
  expect(redirect.searchParams.get("error")).toBeNull();
  expect(redirect.searchParams.get("state")).toBe("client-state");
  const response = await harness.fetch(
    new Request(`${harness.origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code ?? "",
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${harness.origin}/mcp`,
      }),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Tokens;
}

async function refresh(harness: ServerHarness, clientId: string, token: string): Promise<Response> {
  return harness.fetch(
    new Request(`${harness.origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: clientId,
      }),
    }),
  );
}

export interface RpcAnswer {
  readonly status: number;
  readonly result?: { readonly [key: string]: unknown };
  readonly error?: { readonly message: string };
}

/** One JSON-RPC call to `/mcp` (the stateless 2025 protocol). */
export async function rpc(
  fetch: (request: Request) => Promise<Response>,
  origin: string,
  token: string | null,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcAnswer> {
  const response = await fetch(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const text = await response.text();
  if (response.status !== 200) {
    return { status: response.status };
  }
  const payload = text.includes("data:")
    ? (text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .at(-1) ?? "{}")
    : text;
  const parsed = JSON.parse(payload) as {
    result?: RpcAnswer["result"];
    error?: RpcAnswer["error"];
  };
  return {
    status: 200,
    ...(parsed.result ? { result: parsed.result } : {}),
    ...(parsed.error ? { error: parsed.error } : {}),
  };
}

async function tool(
  harness: ServerHarness,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; json: Record<string, unknown> | null; text: string }> {
  const answer = await rpc((r) => harness.fetch(r), harness.origin, token, "tools/call", {
    name,
    arguments: args,
  });
  expect(answer.status).toBe(200);
  const result = answer.result as { content?: { text?: string }[]; isError?: boolean } | undefined;
  const text = result?.content?.[0]?.text ?? answer.error?.message ?? "";
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { isError: result?.isError === true || answer.error !== undefined, json, text };
}

function ids(json: Record<string, unknown> | null): string[] {
  const results = (json?.results ?? json?.atoms ?? []) as { id: string }[];
  return results.map((result) => result.id).sort();
}

export function describeKiwiServer(name: string, make: () => Promise<ServerHarness>): void {
  describe(`Kiwi server: ${name}`, () => {
    const ready = async (): Promise<ServerHarness> => {
      const harness = await make();
      await harness.publish(fakeCommit("c1"), SUITE_FILES);
      for (const url of [CIMD, CIMD_PUBLIC, CIMD_UNLISTED]) {
        await cimdDocument(harness, url);
      }
      return harness;
    };

    describe("discovery and challenges", () => {
      it("publishes RFC 9728 metadata and the corpus's real labels as scopes", async () => {
        const harness = await ready();
        const resource = await harness.fetch(
          new Request(`${harness.origin}/.well-known/oauth-protected-resource/mcp`),
        );
        expect(resource.status).toBe(200);
        expect(await resource.json()).toMatchObject({
          resource: `${harness.origin}/mcp`,
          authorization_servers: [harness.origin],
          scopes_supported: ["kiwi:read"],
        });
        const server = (await (
          await harness.fetch(
            new Request(`${harness.origin}/.well-known/oauth-authorization-server`),
          )
        ).json()) as Record<string, unknown>;
        expect(server.scopes_supported).toEqual([
          "kiwi:read",
          "kiwi:propose",
          "kiwi:admin",
          "kiwi:label:finance",
          "kiwi:label:internal",
          "kiwi:label:public",
        ]);
        expect(server.code_challenge_methods_supported).toEqual(["S256"]);
      });

      it("challenges a request without a token, and refuses a malformed one", async () => {
        const harness = await ready();
        const anonymous = await harness.fetch(
          new Request(`${harness.origin}/mcp`, { method: "POST" }),
        );
        expect(anonymous.status).toBe(401);
        expect(anonymous.headers.get("www-authenticate")).toContain(
          `${harness.origin}/.well-known/oauth-protected-resource/mcp`,
        );
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, "kiwi_nope", "tools/list")).status,
        ).toBe(401);
        const foreign = `kiwi_${"0".repeat(24)}_${"A".repeat(43)}`;
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, foreign, "tools/list")).status,
        ).toBe(401);
      });
    });

    describe("stdio sessions", () => {
      it("answers before the first snapshot, refuses its calls as no_snapshot, then follows it", async () => {
        const harness = await make();
        const session = await harness.session("alice");
        try {
          const init = await session.initialize();
          expect((init.result?.serverInfo as { name?: string } | undefined)?.name).toBe("kiwi");
          expect((await session.tools()).sort()).toEqual([...TOOL_NAMES].sort());
          for (const [name, args] of [
            ["kiwi_search", { queries: ["budget"] }],
            ["kiwi_read", { ids: ["vision"] }],
            ["kiwi_token", { action: "list" }],
          ] as const) {
            const refused = await session.tool(name, args);
            expect(refused.isError, name).toBe(true);
            expect(refused.structured?.error, name).toBe("no_snapshot");
            expect(refused.text).toContain("has not been built yet");
          }
          await harness.publish(fakeCommit("c1"), SUITE_FILES);
          const found = await session.tool("kiwi_search", { queries: ["budget"] });
          expect(found.isError).toBe(false);
          expect(found.json?.snapshot).toBe(fakeCommit("c1"));
          expect(ids(found.json)).toContain("vision");
        } finally {
          await session.close();
        }
      });

      it("lists kiwi_admin once the first snapshot makes its principal an admin, and says so", async () => {
        const harness = await make();
        // Alice is an admin, through a client listed with `admin: true`.
        const session = await harness.session("alice", CIMD);
        try {
          await session.initialize();
          expect(await session.tools()).not.toContain("kiwi_admin");
          await harness.publish(fakeCommit("c1"), SUITE_FILES);
          await session.refresh();
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(session.notifications).toContain("notifications/tools/list_changed");
          expect(await session.tools()).toContain("kiwi_admin");
          const status = await session.tool("kiwi_admin", { action: "status" });
          expect(status.isError).toBe(false);
          expect(status.json?.corpus).toMatchObject({ snapshot: { commit: fakeCommit("c1") } });
          // A principal who is no admin never gets it listed, whatever is served.
          const bob = await harness.session("bob", CIMD);
          try {
            await bob.initialize();
            await bob.refresh();
            expect(await bob.tools()).not.toContain("kiwi_admin");
            expect(bob.notifications).not.toContain("notifications/tools/list_changed");
          } finally {
            await bob.close();
          }
        } finally {
          await session.close();
        }
      });

      it("refuses the calls of a principal the served governance does not list", async () => {
        const harness = await ready();
        const session = await harness.session("mallory");
        try {
          await session.initialize();
          const refused = await session.tool("kiwi_search", { queries: ["budget"] });
          expect(refused.isError).toBe(true);
          expect(refused.structured?.error).toBe("unknown_principal");
        } finally {
          await session.close();
        }
      });
    });

    describe("OAuth sign-in through Connect", () => {
      it("signs a person in with PKCE and serves the tools of their view", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const tokens = await signIn(harness, CIMD);
        expect(tokens.scope).toBe("kiwi:read");
        const listed = await rpc(
          (r) => harness.fetch(r),
          harness.origin,
          tokens.access_token,
          "tools/list",
        );
        const names = ((listed.result?.tools ?? []) as { name: string }[]).map((t) => t.name);
        expect(names).toEqual([
          "kiwi_map",
          "kiwi_search",
          "kiwi_read",
          "kiwi_trace",
          "kiwi_propose",
          "kiwi_feedback",
          "kiwi_token",
        ]);
        const search = await tool(harness, tokens.access_token, "kiwi_search", {
          queries: ["budget"],
        });
        expect(ids(search.json)).toEqual(["finance/budget", "runbooks/deploy", "vision"]);
        const invalid = await tool(harness, tokens.access_token, "kiwi_search", {});
        expect(invalid.isError).toBe(true);
      });

      it("matches a person by verified e-mail and refuses anyone who may not sign in", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 2002, login: "bob", email: "bob@acme.test" };
        expect((await signIn(harness, CIMD)).access_token).toMatch(/:/);
        harness.connect.user = { githubId: 1003, login: "carol", email: "carol@acme.test" };
        const refused = await authorize(harness, CIMD, "kiwi:read");
        expect(refused.redirect.searchParams.get("error")).toBe("access_denied");
        harness.connect.user = { githubId: 9999, login: "mallory", email: "mallory@evil.test" };
        const unknown = await authorize(harness, CIMD, "kiwi:read");
        expect(unknown.redirect.searchParams.get("error")).toBe("access_denied");
        // Another GitHub account with Dave's verified address is not Dave: his id is known.
        harness.connect.user = { githubId: 9998, login: "not-dave", email: "dave@acme.test" };
        const impostor = await authorize(harness, CIMD, "kiwi:read");
        expect(impostor.redirect.searchParams.get("error")).toBe("access_denied");
        harness.connect.user = { githubId: 1004, login: "dave", email: "other@acme.test" };
        expect((await signIn(harness, CIMD)).access_token).toMatch(/:/);
      });

      it("narrows by a listed client's grant, and lets no other client authorize", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const narrow = await signIn(harness, CIMD_PUBLIC, "kiwi:read kiwi:admin");
        expect(narrow.scope).toBe("kiwi:read");
        expect(
          ids(
            (await tool(harness, narrow.access_token, "kiwi_search", { queries: ["budget"] })).json,
          ),
        ).toEqual(["vision"]);
        // An unlisted CIMD URL or client id is refused before anyone is sent to sign in.
        const logins = harness.connect.seen.filter((path) => path === "/login").length;
        for (const clientId of [CIMD_UNLISTED, "someRandomClientId"]) {
          const url = new URL(`${harness.origin}/authorize`);
          url.searchParams.set("response_type", "code");
          url.searchParams.set("client_id", clientId);
          url.searchParams.set("redirect_uri", REDIRECT);
          url.searchParams.set("state", "s");
          url.searchParams.set("code_challenge", await pkceChallenge(randomToken(32)));
          url.searchParams.set("code_challenge_method", "S256");
          const refused = await harness.fetch(new Request(url, { redirect: "manual" }));
          expect(refused.status).toBe(400);
          expect(refused.headers.get("location")).toBeNull();
        }
        expect(harness.connect.seen.filter((path) => path === "/login").length).toBe(logins);
        // An admin-capable client gets kiwi:admin only through a loopback redirect; through a
        // web redirect it is refused on the spot, and signs in without the admin scope.
        const web = new URL(`${harness.origin}/authorize`);
        web.searchParams.set("response_type", "code");
        web.searchParams.set("client_id", CIMD);
        web.searchParams.set("redirect_uri", WEB_REDIRECT);
        web.searchParams.set("scope", "kiwi:read kiwi:admin");
        web.searchParams.set("state", "s");
        web.searchParams.set("code_challenge", await pkceChallenge(randomToken(32)));
        web.searchParams.set("code_challenge_method", "S256");
        web.searchParams.set("resource", `${harness.origin}/mcp`);
        const adminOverWeb = await harness.fetch(new Request(web, { redirect: "manual" }));
        expect(adminOverWeb.status).toBe(400);
        expect(adminOverWeb.headers.get("location")).toBeNull();
        expect(harness.connect.seen.filter((path) => path === "/login").length).toBe(logins);
        const readOverWeb = await authorize(harness, CIMD, "kiwi:read", WEB_REDIRECT);
        expect(readOverWeb.redirect.origin + readOverWeb.redirect.pathname).toBe(WEB_REDIRECT);
        // There is no dynamic client registration.
        const registered = await harness.fetch(
          new Request(`${harness.origin}/oauth/register`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_name: "Some app", redirect_uris: [REDIRECT] }),
          }),
        );
        expect(registered.status).toBe(404);
        const metadata = (await (
          await harness.fetch(
            new Request(`${harness.origin}/.well-known/oauth-authorization-server`),
          )
        ).json()) as Record<string, unknown>;
        expect(metadata.registration_endpoint).toBeUndefined();
      });

      it("refuses a token once its client is no longer listed", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const tokens = await signIn(harness, CIMD_PUBLIC);
        await harness.publish(fakeCommit("c2"), {
          ...SUITE_FILES,
          ".kiwi/principals.yaml": SUITE_PRINCIPALS.replace(
            `  - id: ${CIMD_PUBLIC}\n    labels: [public]\n`,
            "",
          ),
        });
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, tokens.access_token, "tools/list"))
            .status,
        ).toBe(403);
        expect((await refresh(harness, CIMD_PUBLIC, tokens.refresh_token ?? "")).status).toBe(400);
      });

      it("resolves the principal on every request and re-checks it on refresh", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 2002, login: "bob", email: "bob@acme.test" };
        const tokens = await signIn(harness, CIMD);
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, tokens.access_token, "tools/list"))
            .status,
        ).toBe(200);
        const refreshed = await refresh(harness, CIMD, tokens.refresh_token ?? "");
        expect(refreshed.status).toBe(200);
        const next = (await refreshed.json()) as Tokens;
        await harness.publish(fakeCommit("c2"), {
          ...SUITE_FILES,
          ".kiwi/principals.yaml": SUITE_PRINCIPALS.replace(
            "emails: [bob@acme.test]",
            "emails: []",
          ),
        });
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, next.access_token, "tools/list"))
            .status,
        ).toBe(403);
        expect((await refresh(harness, CIMD, next.refresh_token ?? "")).status).toBe(400);
      });

      it("refuses a refresh while denied and keeps the grant; denies one grant by its id", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        harness.connect.user = { githubId: 2002, login: "bob", email: "bob@acme.test" };
        const first = await signIn(harness, CIMD);
        const second = await signIn(harness, CIMD);
        const deny = (subject: string) =>
          tool(harness, admin.access_token, "kiwi_admin", { action: "deny", subject, minutes: 60 });
        const allow = (subject: string) =>
          tool(harness, admin.access_token, "kiwi_admin", { action: "allow", subject });
        await deny("principal:bob");
        expect((await refresh(harness, CIMD, first.refresh_token ?? "")).status).toBe(403);
        await allow("principal:bob");
        const again = await refresh(harness, CIMD, first.refresh_token ?? "");
        expect(again.status).toBe(200);
        const renewed = (await again.json()) as Tokens;
        const grant = renewed.access_token.split(":")[1] ?? "";
        expect((await deny(`credential:${grant}`)).isError).toBe(false);
        const status = (token: string) =>
          rpc((r) => harness.fetch(r), harness.origin, token, "tools/list").then((a) => a.status);
        expect(await status(renewed.access_token)).toBe(403);
        expect((await refresh(harness, CIMD, renewed.refresh_token ?? "")).status).toBe(403);
        expect(await status(second.access_token)).toBe(200);
      });

      it("ends a grant thirty days after its sign-in, however often it is refreshed", async () => {
        const harness = await ready();
        if (harness.advance === null) {
          return;
        }
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        let tokens = await signIn(harness, CIMD);
        // A refresh every six days keeps the grant from idling out, but not past its end.
        for (let day = 6; day < 30; day += 6) {
          await harness.advance(6 * 86_400_000);
          const refreshed = await refresh(harness, CIMD, tokens.refresh_token ?? "");
          expect(refreshed.status).toBe(200);
          tokens = (await refreshed.json()) as Tokens;
        }
        await harness.advance(6 * 86_400_000);
        const ended = await refresh(harness, CIMD, tokens.refresh_token ?? "");
        expect(ended.status).toBe(400);
        expect(((await ended.json()) as { error: string }).error).toBe("invalid_grant");
      });

      it("refuses a grant at once when grant_days is lowered below its age", async () => {
        const harness = await ready();
        if (harness.advance === null) {
          return;
        }
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const tokens = await signIn(harness, CIMD);
        await harness.advance(25 * 3_600_000);
        const refreshed = await refresh(harness, CIMD, tokens.refresh_token ?? "");
        expect(refreshed.status).toBe(200);
        const fresh = (await refreshed.json()) as Tokens;
        const status = () =>
          rpc((r) => harness.fetch(r), harness.origin, fresh.access_token, "tools/list").then(
            (answer) => answer.status,
          );
        expect(await status()).toBe(200);
        // A day is shorter than this grant's age: its access token stops working now.
        await harness.publish(fakeCommit("c2"), {
          ...SUITE_FILES,
          ".kiwi/kiwi.toml": `${SUITE_TOML}\n[signin]\ngrant_days = 1\n`,
        });
        expect(await status()).toBe(401);
        expect((await refresh(harness, CIMD, fresh.refresh_token ?? "")).status).toBe(400);
      });

      it("binds tokens to this deployment's resource", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const tokens = await signIn(harness, CIMD);
        const other = harness.peer("https://other.example");
        expect(
          (await rpc(other, "https://other.example", tokens.access_token, "tools/list")).status,
        ).toBe(401);
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, tokens.access_token, "tools/list"))
            .status,
        ).toBe(200);
      });

      it("denies a principal at once through the deny-list", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const tokens = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        expect(tokens.scope?.split(" ").sort()).toEqual(["kiwi:admin", "kiwi:read"]);
        harness.connect.user = { githubId: 2002, login: "bob", email: "bob@acme.test" };
        const bob = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        expect(bob.scope).toBe("kiwi:read");
        const denied = await tool(harness, tokens.access_token, "kiwi_admin", {
          action: "deny",
          subject: "principal:bob",
          minutes: 60,
        });
        expect(denied.isError).toBe(false);
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, bob.access_token, "tools/list"))
            .status,
        ).toBe(403);
      });
    });

    describe("Kiwi tokens", () => {
      it("keeps the issuing client's grant, and never outlives the issuing credential", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const narrow = await signIn(harness, CIMD_PUBLIC);
        const issue = (token: string, args: Record<string, unknown>) =>
          tool(harness, token, "kiwi_token", { action: "issue", scopes: ["kiwi:read"], ...args });
        expect(
          (await issue(narrow.access_token, { expires_in_days: 7, client: CIMD })).isError,
        ).toBe(true);
        expect((await issue(narrow.access_token, { expires_in_days: 60 })).isError).toBe(true);
        const issued = await issue(narrow.access_token, { expires_in_days: 7 });
        expect(issued.json?.client).toBe(CIMD_PUBLIC);
        const token = String(issued.json?.token);
        expect(
          ids((await tool(harness, token, "kiwi_search", { queries: ["budget"] })).json),
        ).toEqual(["vision"]);
        expect((await issue(token, { expires_in_days: 30 })).isError).toBe(true);
        expect((await issue(token, { expires_in_days: 6 })).isError).toBe(false);
      });

      it("never lets a personal token outlive the sign-in that issues it", async () => {
        const harness = await ready();
        if (harness.advance === null) {
          return;
        }
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        let session = await signIn(harness, CIMD);
        // Twenty-five days on, refreshed within each week: five days of the grant are left.
        for (const days of [6, 6, 6, 6, 1]) {
          await harness.advance(days * 86_400_000);
          const refreshed = await refresh(harness, CIMD, session.refresh_token ?? "");
          expect(refreshed.status).toBe(200);
          session = (await refreshed.json()) as Tokens;
        }
        const issue = (days: number) =>
          tool(harness, session.access_token, "kiwi_token", {
            action: "issue",
            scopes: ["kiwi:read"],
            expires_in_days: days,
          });
        expect((await issue(7)).isError).toBe(true);
        expect((await issue(4)).isError).toBe(false);
      });

      it("bounds an agent's token by the admin who issues it, and records that admin", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const issue = (args: Record<string, unknown>) =>
          tool(harness, admin.access_token, "kiwi_admin", {
            action: "issue_token",
            agent: "release-bot",
            scopes: ["kiwi:read"],
            expires_in_days: 7,
            ...args,
          });
        // Only scopes the admin holds (never kiwi:admin), from a listed client.
        expect((await issue({ scopes: ["kiwi:propose"] })).isError).toBe(true);
        expect((await issue({ scopes: ["kiwi:admin"] })).isError).toBe(true);
        expect((await issue({ client: CIMD_UNLISTED })).isError).toBe(true);
        // At most agent_max_days (90 by default), past the admin's own thirty-day sign-in.
        expect((await issue({ expires_in_days: 91 })).isError).toBe(true);
        const issued = await issue({ expires_in_days: 90, client: CIMD_PUBLIC });
        expect(issued.isError).toBe(false);
        expect(issued.json?.client).toBe(CIMD_PUBLIC);
        expect(issued.json?.issuer).toBe("alice");
        const listed = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "list_tokens",
          owner: "release-bot",
        });
        expect(listed.json?.tokens).toEqual([
          expect.objectContaining({
            id: issued.json?.id,
            issuer: "alice",
            issued_via: `grant:${admin.access_token.split(":")[1] ?? ""}`,
            rotated_at: null,
          }),
        ]);
      });

      it("stops an agent's token once its issuer is no longer an admin, or its grant is denied", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const issued = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 60,
        });
        const token = String(issued.json?.token);
        const status = () =>
          rpc((r) => harness.fetch(r), harness.origin, token, "tools/list").then((a) => a.status);
        expect(await status()).toBe(200);
        // Alice demoted: the token answers to her, so it stops.
        await harness.publish(fakeCommit("c2"), {
          ...SUITE_FILES,
          ".kiwi/principals.yaml": SUITE_PRINCIPALS.replace("admins: [alice]", "admins: [dave]"),
        });
        expect(await status()).toBe(403);
        // An admin again, it works again; denying the grant it was issued through stops it.
        await harness.publish(fakeCommit("c3"), SUITE_FILES);
        expect(await status()).toBe(200);
        harness.connect.user = { githubId: 1004, login: "dave", email: "dave@acme.test" };
        await harness.publish(fakeCommit("c4"), {
          ...SUITE_FILES,
          ".kiwi/principals.yaml": SUITE_PRINCIPALS.replace(
            "admins: [alice]",
            "admins: [alice, dave]",
          ),
        });
        const other = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        await tool(harness, other.access_token, "kiwi_admin", {
          action: "deny",
          subject: `credential:${admin.access_token.split(":")[1] ?? ""}`,
          minutes: 60,
        });
        expect(await status()).toBe(403);
        // Denying the issuer stops it; so does revoking the issuer's own token it was issued with.
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const alice = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const personal = await tool(harness, alice.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:read", "kiwi:admin"],
          expires_in_days: 7,
        });
        const through = await tool(harness, String(personal.json?.token), "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 60,
        });
        const viaToken = () =>
          rpc(
            (r) => harness.fetch(r),
            harness.origin,
            String(through.json?.token),
            "tools/list",
          ).then((a) => a.status);
        expect(await viaToken()).toBe(200);
        await tool(harness, other.access_token, "kiwi_admin", {
          action: "deny",
          subject: "principal:alice",
          minutes: 5,
        });
        expect(await viaToken()).toBe(403);
        await tool(harness, other.access_token, "kiwi_admin", {
          action: "allow",
          subject: "principal:alice",
        });
        expect(await viaToken()).toBe(200);
        await tool(harness, other.access_token, "kiwi_admin", {
          action: "revoke_token",
          id: personal.json?.id,
        });
        // Revoked with the token it was issued through, for good.
        expect(await viaToken()).toBe(401);
      });

      it("lets an agent rotate its own token, with no person, at most once a day", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const issued = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
          client: CIMD_PUBLIC,
        });
        const old = String(issued.json?.token);
        const rotated = await tool(harness, old, "kiwi_token", { action: "rotate" });
        expect(rotated.isError).toBe(false);
        expect(rotated.json).toMatchObject({
          owner: "release-bot",
          kind: "agent",
          client: CIMD_PUBLIC,
          issuer: "alice",
          replaces: issued.json?.id,
        });
        expect(rotated.json?.scopes).toEqual(issued.json?.scopes);
        const days = (Date.parse(String(rotated.json?.expires_at)) - Date.now()) / 86_400_000;
        expect(Math.round(days)).toBe(90);
        const fresh = String(rotated.json?.token);
        expect(fresh).not.toBe(old);
        const status = (token: string) =>
          rpc((r) => harness.fetch(r), harness.origin, token, "tools/list").then((a) => a.status);
        expect(await status(fresh)).toBe(200);
        // The old token still works in flight, for a day.
        expect(await status(old)).toBe(200);
        // A token a rotation made waits a day before it rotates again.
        const again = await tool(harness, fresh, "kiwi_token", { action: "rotate" });
        expect(again.isError).toBe(true);
        expect(again.text).toContain("a day later at the earliest");
        const listed = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "list_tokens",
          owner: "release-bot",
        });
        expect(listed.json?.tokens).toHaveLength(2);
        expect(listed.json?.tokens).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: issued.json?.id, replaced_by: rotated.json?.id }),
            expect.objectContaining({ id: rotated.json?.id, issuer: "alice", replaced_by: null }),
          ]),
        );
      });

      it("revokes the whole family when a rotated token is rotated again, as a suspected theft", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const issued = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        const old = String(issued.json?.token);
        const lost = await tool(harness, old, "kiwi_token", { action: "rotate" });
        // The answer was lost and its token never used: rotating again supersedes it.
        const retried = await tool(harness, old, "kiwi_token", { action: "rotate" });
        expect(retried.isError).toBe(false);
        const fresh = String(retried.json?.token);
        const status = (token: string) =>
          rpc((r) => harness.fetch(r), harness.origin, token, "tools/list").then((a) => a.status);
        expect(await status(fresh)).toBe(200);
        // The superseded token never reached its holder: turning up, it revokes the family.
        expect(await status(String(lost.json?.token))).toBe(401);
        expect(await status(fresh)).toBe(401);
        expect(await status(old)).toBe(401);
        // A new family, used: its old token rotated again is a second holder.
        const second = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        const first = String(second.json?.token);
        const next = await tool(harness, first, "kiwi_token", { action: "rotate" });
        expect(await status(String(next.json?.token))).toBe(200);
        const reused = await tool(harness, first, "kiwi_token", { action: "rotate" });
        expect(reused.isError).toBe(true);
        expect(reused.text).toContain("suspected theft");
        expect(await status(String(next.json?.token))).toBe(401);
        expect(await status(first)).toBe(401);
        await harness.deliver();
        const events = harness.webhooks.posts
          .flatMap(
            (post) =>
              JSON.parse(post.body) as { type: string; data: { data: Record<string, unknown> } }[],
          )
          .filter((event) => event.type.startsWith("kiwi.token."));
        const types = events.map((event) => event.type);
        expect(types.filter((type) => type === "kiwi.token.rotated")).toHaveLength(3);
        expect(
          events.find(
            (event) =>
              event.type === "kiwi.token.rotated" && event.data.data.id === retried.json?.id,
          )?.data.data.superseded,
        ).toBe(lost.json?.id);
        expect(
          events
            .filter((event) => event.type === "kiwi.token.superseded_presented")
            .map((event) => event.data.data.severity),
        ).toEqual(["error"]);
        expect(
          events
            .filter((event) => event.type === "kiwi.token.reused")
            .map((event) => event.data.data.severity),
        ).toEqual(["error"]);
        // The two rotated tokens presented after their families went, each noted once.
        expect(types.filter((type) => type === "kiwi.token.retired_presented")).toHaveLength(2);
      });

      it("retires a rotated token a day later: refused, noted, and its family kept", async () => {
        const harness = await ready();
        if (harness.advance === null) {
          return;
        }
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const issued = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        const old = String(issued.json?.token);
        const rotated = await tool(harness, old, "kiwi_token", { action: "rotate" });
        const fresh = String(rotated.json?.token);
        const status = (token: string) =>
          rpc((r) => harness.fetch(r), harness.origin, token, "tools/list").then((a) => a.status);
        expect(await status(fresh)).toBe(200);
        await harness.advance(86_400_000 + 1_000);
        expect(await status(fresh)).toBe(200);
        // A day on, the rotated token is refused like an expired one, saying why; a stale
        // holder is no theft, so the token that replaced it keeps working.
        const refused = await harness.fetch(
          new Request(`${harness.origin}/mcp`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${old}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }),
        );
        expect(refused.status).toBe(401);
        expect(await refused.json()).toEqual({ error: "invalid_token", reason: "token_retired" });
        expect(await status(old)).toBe(401);
        expect(await status(fresh)).toBe(200);
        await harness.deliver();
        const notices = harness.webhooks.posts
          .flatMap((post) => JSON.parse(post.body) as { type: string }[])
          .filter((event) => event.type === "kiwi.token.retired_presented");
        expect(notices).toHaveLength(1);
      });

      it("revokes the family when a retired token is rotated after a thief went on with its chain", async () => {
        const harness = await ready();
        if (harness.advance === null) {
          return;
        }
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const issued = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        const held = String(issued.json?.token);
        // A thief with a copy rotates first and uses the new token.
        const stolen = String(
          (await tool(harness, held, "kiwi_token", { action: "rotate" })).json?.token,
        );
        const call = (token: string, method: string, params: Record<string, unknown> = {}) =>
          harness.fetch(
            new Request(`${harness.origin}/mcp`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            }),
          );
        expect((await call(stolen, "tools/list")).status).toBe(200);
        await harness.advance(86_400_000 + 1_000);
        // The holder's plain call is only refused; its rotation trips the reuse.
        expect(await (await call(held, "tools/list")).json()).toEqual({
          error: "invalid_token",
          reason: "token_retired",
        });
        expect((await call(stolen, "tools/list")).status).toBe(200);
        const rotate = await call(held, "tools/call", {
          name: "kiwi_token",
          arguments: { action: "rotate" },
        });
        expect(rotate.status).toBe(401);
        expect(await rotate.json()).toEqual({ error: "invalid_token", reason: "token_reused" });
        expect((await call(stolen, "tools/list")).status).toBe(401);
        await harness.deliver();
        const events = harness.webhooks.posts
          .flatMap(
            (post) =>
              JSON.parse(post.body) as { type: string; data: { data: Record<string, unknown> } }[],
          )
          .filter((event) => event.type.startsWith("kiwi.token."));
        expect(
          events.find((event) => event.type === "kiwi.token.retired_presented")?.data.data.severity,
        ).toBe("warning");
        expect(events.find((event) => event.type === "kiwi.token.reused")?.data.data).toMatchObject(
          { token: issued.json?.id, severity: "error" },
        );
      });

      it("rotates only an agent's token", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const session = await signIn(harness, CIMD);
        const personal = await tool(harness, session.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        for (const credential of [String(personal.json?.token), session.access_token]) {
          const refused = await tool(harness, credential, "kiwi_token", { action: "rotate" });
          expect(refused.isError).toBe(true);
          expect(refused.text).toContain("Only an agent's Kiwi token rotates");
        }
      });

      it("keeps a token issued before issuers were recorded, and rotates it under its agent's owner", async () => {
        const harness = await ready();
        const minted = mintToken(new SeededRandom(5));
        await harness.coordinator.putToken({
          id: minted.id,
          secretHash: minted.secretHash,
          owner: "release-bot",
          kind: "agent",
          scopes: ["kiwi:read", SCOPES.client(clientStamp(CIMD))],
          expiresAt: Date.now() + 29 * 86_400_000,
        });
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, minted.token, "tools/list")).status,
        ).toBe(200);
        const rotated = await tool(harness, minted.token, "kiwi_token", { action: "rotate" });
        expect(rotated.json).toMatchObject({ issuer: "alice", client: CIMD });
        // Alice, release-bot's owner, is no longer an admin: the new token stops.
        await harness.publish(fakeCommit("c2"), {
          ...SUITE_FILES,
          ".kiwi/principals.yaml": SUITE_PRINCIPALS.replace("admins: [alice]", "admins: [dave]"),
        });
        expect(
          (
            await rpc(
              (r) => harness.fetch(r),
              harness.origin,
              String(rotated.json?.token),
              "tools/list",
            )
          ).status,
        ).toBe(403);
      });

      it("gives an agent's token the admin's client unless named, and lets it issue nothing", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const agent = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        const token = String(agent.json?.token);
        // Without a client named, the agent's token keeps the admin's.
        expect(agent.json?.client).toBe(CIMD);
        const refused = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:admin"],
          expires_in_days: 7,
        });
        expect(refused.isError).toBe(true);
        expect(
          (
            await tool(harness, token, "kiwi_token", {
              action: "issue",
              scopes: ["kiwi:read"],
              expires_in_days: 1,
            })
          ).isError,
        ).toBe(true);
      });

      it("issues a personal token within the person's scopes, used on /mcp, revoked at once", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const session = await signIn(harness, CIMD);
        const broad = await tool(harness, session.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:admin"],
          expires_in_days: 30,
        });
        expect(broad.isError).toBe(true);
        const issued = await tool(harness, session.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:label:public", "kiwi:label:internal"],
          expires_in_days: 30,
        });
        const token = String(issued.json?.token);
        expect(token).toMatch(/^kiwi_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/);
        expect(
          ids((await tool(harness, token, "kiwi_search", { queries: ["budget"] })).json),
        ).toEqual(["runbooks/deploy", "vision"]);
        const listed = await tool(harness, session.access_token, "kiwi_token", { action: "list" });
        expect((listed.json?.tokens as unknown[]).length).toBe(1);
        const revoked = await tool(harness, session.access_token, "kiwi_token", {
          action: "revoke",
          id: issued.json?.id,
        });
        expect(revoked.isError).toBe(false);
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, token, "tools/list")).status,
        ).toBe(401);
      });

      it("lets an admin issue an agent token; others never see kiwi_admin", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const issued = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "issue_token",
          agent: "release-bot",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        const token = String(issued.json?.token);
        const listed = await rpc((r) => harness.fetch(r), harness.origin, token, "tools/list");
        expect(
          ((listed.result?.tools ?? []) as { name: string }[]).map((t) => t.name),
        ).not.toContain("kiwi_admin");
        // The token keeps the admin's client, which every label passes; the agent is in finance.
        expect(
          ids((await tool(harness, token, "kiwi_search", { queries: ["budget"] })).json),
        ).toEqual(["finance/budget", "runbooks/deploy", "vision"]);
        const self = await tool(harness, token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:read"],
          expires_in_days: 1,
        });
        expect(self.isError).toBe(true);
        const notAdmin = await tool(harness, token, "kiwi_admin", { action: "status" });
        expect(notAdmin.isError).toBe(true);
        const status = await tool(harness, admin.access_token, "kiwi_admin", { action: "status" });
        expect(status.json).toMatchObject({
          origin: harness.origin,
          corpus: { name: harness.corpus, snapshot: { commit: fakeCommit("c1") } },
          signin: "github",
          telemetry: { webhooks: [{ name: "siem", paused: false }] },
        });
      });

      it("stops a person's token once they may no longer sign in", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const session = await signIn(harness, CIMD);
        const issued = await tool(harness, session.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:read"],
          expires_in_days: 7,
        });
        const token = String(issued.json?.token);
        const status = () =>
          rpc((r) => harness.fetch(r), harness.origin, token, "tools/list").then((a) => a.status);
        expect(await status()).toBe(200);
        await harness.publish(fakeCommit("c2"), {
          ...SUITE_FILES,
          ".kiwi/principals.yaml": SUITE_PRINCIPALS.replace(
            "    name: Alice\n    groups: [finance]\n    sso: true",
            "    name: Alice\n    groups: [finance]\n    sso: false",
          ),
        });
        expect(await status()).toBe(403);
      });

      it("stops accepting a token once it expires", async () => {
        const harness = await ready();
        if (harness.advance === null) {
          return;
        }
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const session = await signIn(harness, CIMD);
        const issued = await tool(harness, session.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:read"],
          expires_in_days: 1,
        });
        const token = String(issued.json?.token);
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, token, "tools/list")).status,
        ).toBe(200);
        await harness.advance(86_400_000 + 1_000);
        expect(
          (await rpc((r) => harness.fetch(r), harness.origin, token, "tools/list")).status,
        ).toBe(401);
      });
    });

    describe("audit and telemetry", () => {
      it("audits every call, archives it, and posts signed CloudEvents in batches", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const session = await signIn(harness, CIMD);
        await tool(harness, session.access_token, "kiwi_search", { queries: ["budget"] });
        await tool(harness, session.access_token, "kiwi_read", { ids: ["vision"] });
        await harness.deliver();
        const events = harness.webhooks.posts.flatMap(
          (post) =>
            JSON.parse(post.body) as { type: string; data: Record<string, unknown>; id: string }[],
        );
        const calls = events
          .filter((event) => event.type === "kiwi.audit")
          .map((event) => event.data);
        expect(calls.map((call) => call.tool)).toEqual(["kiwi_search", "kiwi_read"]);
        expect(calls[0]).toMatchObject({
          principal: "alice",
          client: CIMD,
          credential: expect.stringMatching(/^grant:/) as unknown as string,
          status: "ok",
          snapshot: fakeCommit("c1"),
          ids: ["finance/budget", "runbooks/deploy", "vision"],
        });
        expect(calls[0]?.queries).toBeUndefined();
        const post = harness.webhooks.posts[0];
        if (post === undefined) {
          throw new Error("no webhook post");
        }
        expect(post.headers["content-type"]).toBe("application/cloudevents-batch+json");
        const secret = `whsec_${btoa("kiwi-test-webhook-secret-32bytes")}`;
        expect(post.headers["webhook-signature"]).toBe(
          await signWebhook(
            secret,
            post.headers["webhook-id"] ?? "",
            Number(post.headers["webhook-timestamp"]),
            post.body,
          ),
        );
        const archived = await harness.blobs.list(`telemetry/${harness.corpus}/0/`);
        expect(archived.keys.length).toBeGreaterThan(0);
        const first = await harness.blobs.get(archived.keys[0]?.key ?? "");
        expect(fromUtf8(first ?? new Uint8Array())).toContain('"kind":"call"');
      });

      it("records feedback with only the ids its caller may see", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 2002, login: "bob", email: "bob@acme.test" };
        const session = await signIn(harness, CIMD);
        const feedback = await tool(harness, session.access_token, "kiwi_feedback", {
          query: "budget",
          ids: ["finance/budget", "vision", "no/such-doc", "vision"],
          verdict: "useful",
        });
        expect(feedback.isError).toBe(false);
        await harness.deliver();
        const calls = harness.webhooks.posts
          .flatMap((post) => JSON.parse(post.body) as { type: string; data: { tool: string } }[])
          .filter((event) => event.type === "kiwi.audit")
          .map((event) => event.data);
        expect(calls.filter((call) => call.tool === "kiwi_feedback")).toEqual([
          expect.objectContaining({ principal: "bob", ids: ["vision"] }),
        ]);
      });

      it("retries a failing destination with backoff, then dead-letters to the blob store", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const session = await signIn(harness, CIMD);
        harness.webhooks.status = 503;
        await tool(harness, session.access_token, "kiwi_map", {});
        await harness.deliver();
        expect(harness.webhooks.posts.length).toBeGreaterThan(1);
        const letters = await harness.blobs.list("dead-letters/webhook.siem/");
        expect(letters.keys.length).toBeGreaterThan(0);
      });

      it("holds a paused destination's events until it resumes, and replays from a seq", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        const paused = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "telemetry",
          telemetry: "pause",
          destination: "siem",
        });
        expect(paused.isError).toBe(false);
        await tool(harness, admin.access_token, "kiwi_map", {});
        await harness.attempt();
        expect(harness.webhooks.posts).toEqual([]);
        await tool(harness, admin.access_token, "kiwi_admin", {
          action: "telemetry",
          telemetry: "resume",
          destination: "siem",
        });
        // Paused meant "later": what was held is delivered after the resume.
        await harness.deliver();
        const held = harness.webhooks.posts
          .flatMap((post) => JSON.parse(post.body) as { data: { tool?: string } }[])
          .map((event) => event.data.tool);
        expect(held).toContain("kiwi_map");
        harness.webhooks.posts.length = 0;
        const replay = await tool(harness, admin.access_token, "kiwi_admin", {
          action: "telemetry",
          telemetry: "replay",
          destination: "siem",
          from_seq: 1,
        });
        expect(replay.json?.records).toBeGreaterThan(0);
        await harness.deliver();
        const tools = harness.webhooks.posts
          .flatMap((post) => JSON.parse(post.body) as { data: { tool?: string } }[])
          .map((event) => event.data.tool);
        expect(tools).toContain("kiwi_map");
      });

      it("emits kiwi.token.expiring once for a token within a week of expiry", async () => {
        const harness = await ready();
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const session = await signIn(harness, CIMD);
        const issued = await tool(harness, session.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:read"],
          expires_in_days: 3,
        });
        await harness.tick("kiwi.tokens.expiring");
        await harness.tick("kiwi.tokens.expiring");
        await harness.deliver();
        const expiring = harness.webhooks.posts
          .flatMap(
            (post) => JSON.parse(post.body) as { type: string; data: { data: { id: string } } }[],
          )
          .filter((event) => event.type === "kiwi.token.expiring");
        expect(expiring.map((event) => event.data.data.id)).toEqual([issued.json?.id]);
      });

      it("expires a pause after 24 hours", async () => {
        const harness = await ready();
        if (harness.advance === null) {
          return;
        }
        harness.connect.user = { githubId: 1001, login: "alice", email: "alice@acme.test" };
        const admin = await signIn(harness, CIMD, "kiwi:read kiwi:admin");
        // OAuth access tokens live an hour; a Kiwi token outlives the clock's jump.
        const issued = await tool(harness, admin.access_token, "kiwi_token", {
          action: "issue",
          scopes: ["kiwi:read", "kiwi:admin"],
          expires_in_days: 30,
        });
        const token = String(issued.json?.token);
        await tool(harness, token, "kiwi_admin", {
          action: "telemetry",
          telemetry: "pause",
          destination: "siem",
        });
        await harness.advance(24 * 3_600_000 + 1_000);
        await tool(harness, token, "kiwi_map", {});
        await harness.deliver();
        expect(harness.webhooks.posts.length).toBeGreaterThan(0);
      });
    });

    describe("Kiwi Connect endpoints", () => {
      it("starts a build for a verified signal, once", async () => {
        const harness = await ready();
        const signal = {
          delivery: randomToken(16),
          kind: "push" as const,
          action: null,
          repository: { id: 1, name: "acme/kb" },
          ref: "refs/heads/main",
          sha: fakeCommit("c3"),
          before: fakeCommit("c1"),
          forced: false,
          pullRequest: null,
          baseRef: null,
          merged: null,
          repositoriesAdded: [],
          repositoriesRemoved: [],
        };
        const request = await harness.connect.signal(signal);
        const first = await harness.fetch(request.clone());
        expect(first.status).toBe(202);
        expect(await first.json()).toMatchObject({
          accepted: true,
          jobs: [{ id: `${harness.corpus}/${fakeCommit("c3")}` }],
        });
        expect((await harness.fetch(request)).status).toBe(409);
        const forged = await harness.fetch(
          new Request(`${harness.origin}/connect/signal`, { method: "POST", body: "not.a.jwt" }),
        );
        expect(forged.status).toBe(401);
      });

      it("answers a signal it cannot check for Connect's keys as retryable, then takes it", async () => {
        const harness = await ready();
        const request = await harness.connect.signal({
          delivery: randomToken(16),
          kind: "push",
          action: null,
          repository: { id: 1, name: "acme/kb" },
          ref: "refs/heads/main",
          sha: fakeCommit("c4"),
          before: fakeCommit("c1"),
          forced: false,
          pullRequest: null,
          baseRef: null,
          merged: null,
          repositoriesAdded: [],
          repositoriesRemoved: [],
        });
        harness.connect.keysDown = true;
        const outage = await harness.fetch(request.clone());
        expect(outage.status).toBe(503);
        expect(outage.headers.get("retry-after")).not.toBeNull();
        harness.connect.keysDown = false;
        const redelivered = await harness.fetch(request);
        expect(redelivered.status).toBe(202);
        expect(await redelivered.json()).toMatchObject({ accepted: true });
      });

      it("answers Connect's proof-of-control challenge for its installation only", async () => {
        const harness = await ready();
        const challenge = (installation: number) =>
          harness.fetch(
            new Request(`${harness.origin}/connect/verify`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ nonce: randomToken(32), installation_id: installation }),
            }),
          );
        const answer = await challenge(harness.connect.installationId);
        expect(answer.status).toBe(200);
        expect((await answer.text()).split(".")).toHaveLength(3);
        expect((await challenge(harness.connect.installationId + 1)).status).toBe(403);
      });
    });
  });
}
