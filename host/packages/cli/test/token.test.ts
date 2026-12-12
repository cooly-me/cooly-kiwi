import { pkceChallenge } from "@kiwi/connect-client";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/main.js";
import { CLI_CLIENT_ID } from "../src/oauth.js";
import { FakeIo, json, on } from "./fake-io.js";

const ORIGIN = "https://kiwi.acme.test";

function cli(io: FakeIo, args: string[]): Promise<number> {
  return runCli(io, args, {
    version: "0.3.0",
    runNode: () => Promise.reject(new Error("not served here")),
  });
}

/** The deployment's /mcp, answering kiwi_admin with `answer` (as JSON or one SSE event). */
function mcp(
  calls: Record<string, unknown>[],
  answer: (args: Record<string, unknown>) => { text: string; isError?: boolean },
  sse = false,
) {
  return on("POST", `${ORIGIN}/mcp`, async (request) => {
    expect(request.headers.get("authorization")).toMatch(/^Bearer /);
    const body = (await request.json()) as {
      method: string;
      params: { name: string; arguments: Record<string, unknown> };
    };
    expect(body.method).toBe("tools/call");
    expect(body.params.name).toBe("kiwi_admin");
    calls.push({
      ...body.params.arguments,
      credential: request.headers.get("authorization"),
    });
    const { text, isError } = answer(body.params.arguments);
    const message = {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text }], ...(isError ? { isError } : {}) },
    };
    return sse
      ? new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      : json(message);
  });
}

describe("kiwi token", () => {
  it("issues an agent's token with an admin credential and prints it once on stdout", async () => {
    const io = new FakeIo();
    io.env = { KIWI_ADMIN_TOKEN: "admin-access", KIWI_ORIGIN: ORIGIN };
    const calls: Record<string, unknown>[] = [];
    io.routes = [
      mcp(calls, () => ({
        text: JSON.stringify({
          id: "0123456789abcdef01234567",
          token: "kiwi_0123_secret",
          owner: "release-bot",
          kind: "agent",
          client: null,
          scopes: ["kiwi:propose", "kiwi:read"],
          expires_at: "2027-01-11T00:00:00.000Z",
        }),
      })),
    ];
    const code = await cli(io, [
      "token",
      "create",
      "--agent",
      "release-bot",
      "--scopes",
      "kiwi:read, kiwi:propose",
      "--days",
      "30",
    ]);
    expect(code).toBe(0);
    expect(calls).toEqual([
      {
        action: "issue_token",
        agent: "release-bot",
        scopes: ["kiwi:read", "kiwi:propose"],
        expires_in_days: 30,
        credential: "Bearer admin-access",
      },
    ]);
    expect(io.stdout).toEqual(["kiwi_0123_secret"]);
    expect(io.errors).toContain("Issued token 0123456789abcdef01234567 for release-bot");
    expect(io.errors).not.toContain("kiwi_0123_secret");
  });

  it("issues one token per agent in one sign-in, as `<agent> <token>` lines", async () => {
    const io = new FakeIo();
    io.env = { KIWI_ADMIN_TOKEN: "admin-access", KIWI_ORIGIN: ORIGIN };
    const calls: Record<string, unknown>[] = [];
    io.routes = [
      mcp(calls, (args) =>
        args.agent === "nobody"
          ? { text: "Name an agent (kind: agent) of principals.yaml.", isError: true }
          : {
              text: JSON.stringify({
                id: `${String(args.agent).length}`.padStart(24, "0"),
                token: `kiwi_${String(args.agent)}_secret`,
                owner: args.agent,
                kind: "agent",
                client: "xxcooly",
                scopes: ["kiwi:read"],
                expires_at: "2027-03-12T00:00:00.000Z",
              }),
            },
      ),
    ];
    const code = await cli(io, [
      "token",
      "create",
      "--agent",
      "song-tau,ong-nhom",
      "--agent",
      "nobody",
      "--agent",
      "la-ban, song-tau",
      "--scopes",
      "kiwi:read",
      "--days",
      "90",
    ]);
    // One agent refused: the others are issued and printed, and the command fails.
    expect(code).toBe(1);
    expect(calls.map((call) => call.agent)).toEqual(["song-tau", "ong-nhom", "nobody", "la-ban"]);
    expect(new Set(calls.map((call) => call.credential))).toEqual(new Set(["Bearer admin-access"]));
    expect(io.stdout).toEqual([
      "song-tau kiwi_song-tau_secret",
      "ong-nhom kiwi_ong-nhom_secret",
      "la-ban kiwi_la-ban_secret",
    ]);
    expect(io.errors).toContain("No token for nobody: Name an agent");
    expect(io.errors).not.toContain("_secret");
  });

  it("rotates an agent's token from standard input or KIWI_TOKEN, with no sign-in", async () => {
    const presented = `kiwi_${"a".repeat(24)}_${"b".repeat(43)}`;
    const answer = {
      id: "c".repeat(24),
      token: `kiwi_${"c".repeat(24)}_${"d".repeat(43)}`,
      owner: "song-tau",
      kind: "agent",
      client: "xxcooly",
      scopes: ["kiwi:client:x", "kiwi:read"],
      issuer: "owner",
      expires_at: "2027-03-12T00:00:00.000Z",
      replaces: "a".repeat(24),
      replaced_works_until: "2026-12-13T00:00:00.000Z",
    };
    const calls: { name: string; args: unknown; credential: string | null }[] = [];
    const route = on("POST", `${ORIGIN}/mcp`, async (request) => {
      const body = (await request.json()) as {
        params: { name: string; arguments: Record<string, unknown> };
      };
      calls.push({
        name: body.params.name,
        args: body.params.arguments,
        credential: request.headers.get("authorization"),
      });
      return json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: JSON.stringify(answer) }] },
      });
    });
    const io = new FakeIo();
    io.stdin = `${presented}\n`;
    io.routes = [route];
    // The token goes only to a deployment named on the command line or in KIWI_ORIGIN.
    io.files.set("/work/wrangler.jsonc", `{ "vars": { "KIWI_ORIGIN": "${ORIGIN}" } }`);
    expect(await cli(io, ["token", "rotate"])).toBe(2);
    expect(io.errors).toContain("the token goes only to a deployment you name");
    expect(io.requests).toEqual([]);
    expect(await cli(io, ["token", "rotate", "--origin", ORIGIN])).toBe(0);
    expect(io.stdout).toEqual([answer.token]);
    expect(io.opened).toEqual([]);
    expect(io.errors).toContain(`Rotated token ${"a".repeat(24)} into ${"c".repeat(24)}`);
    expect(io.errors).not.toContain("d".repeat(43));
    expect(io.errors).not.toContain("b".repeat(43));
    const viaEnv = new FakeIo();
    viaEnv.env = { KIWI_TOKEN: presented, KIWI_ORIGIN: ORIGIN };
    viaEnv.routes = [route];
    expect(await cli(viaEnv, ["token", "rotate"])).toBe(0);
    expect(viaEnv.stdout).toEqual([answer.token]);
    expect(calls).toEqual([
      { name: "kiwi_token", args: { action: "rotate" }, credential: `Bearer ${presented}` },
      { name: "kiwi_token", args: { action: "rotate" }, credential: `Bearer ${presented}` },
    ]);
  });

  it("passes on a refused rotation, printing no token", async () => {
    const io = new FakeIo();
    io.env = { KIWI_TOKEN: `kiwi_${"a".repeat(24)}_${"b".repeat(43)}`, KIWI_ORIGIN: ORIGIN };
    io.routes = [on("POST", `${ORIGIN}/mcp`, () => new Response(null, { status: 401 }))];
    expect(await cli(io, ["token", "rotate"])).toBe(1);
    expect(io.stdout).toEqual([]);
    expect(io.errors).toContain("was rotated already");
    expect(io.errors).not.toContain("b".repeat(43));
  });

  it("lists tokens from an event-stream answer, and revokes one", async () => {
    const io = new FakeIo();
    io.env = { KIWI_ADMIN_TOKEN: "admin-access" };
    io.files.set("/work/wrangler.jsonc", `{ "vars": { "KIWI_ORIGIN": "${ORIGIN}" } }`);
    const calls: Record<string, unknown>[] = [];
    io.routes = [
      mcp(
        calls,
        (args) =>
          args.action === "list_tokens"
            ? {
                text: JSON.stringify({
                  tokens: [
                    {
                      id: "0123456789abcdef01234567",
                      owner: "release-bot",
                      kind: "agent",
                      scopes: ["kiwi:read"],
                      created_at: "2026-12-01T00:00:00.000Z",
                      expires_at: "2027-01-01T00:00:00.000Z",
                      last_used_at: null,
                      revoked: false,
                    },
                  ],
                }),
              }
            : { text: JSON.stringify({ revoked: args.id }) },
        true,
      ),
    ];
    // The standing token never goes to an origin a configuration file names.
    expect(await cli(io, ["token", "list", "--owner", "release-bot"])).toBe(2);
    expect(io.errors).toContain("KIWI_ADMIN_TOKEN goes only to a deployment you name");
    expect(io.requests).toEqual([]);
    io.env = { ...io.env, KIWI_ORIGIN: ORIGIN };
    io.stdout.length = 0;
    expect(await cli(io, ["token", "list", "--owner", "release-bot"])).toBe(0);
    expect(io.stdout[1]).toBe(
      "0123456789abcdef01234567\trelease-bot\tagent\t2027-01-01T00:00:00.000Z\tnever\tactive\tkiwi:read",
    );
    expect(await cli(io, ["token", "revoke", "0123456789abcdef01234567"])).toBe(0);
    expect(io.stdout.at(-1)).toBe("Revoked 0123456789abcdef01234567.");
    expect(calls.map((call) => call.action)).toEqual(["list_tokens", "revoke_token"]);
    expect(calls[0]?.owner).toBe("release-bot");
  });

  it("passes on the deployment's refusal", async () => {
    const io = new FakeIo();
    io.env = { KIWI_ADMIN_TOKEN: "person-access", KIWI_ORIGIN: ORIGIN };
    io.routes = [
      mcp([], () => ({
        text: "kiwi_admin needs an admin of principals.yaml with the kiwi:admin scope.",
        isError: true,
      })),
    ];
    expect(await cli(io, ["token", "list"])).toBe(1);
    expect(io.errors).toContain("needs an admin of principals.yaml");
  });

  it("signs the admin in with OAuth (PKCE, a loopback redirect) when no credential is set", async () => {
    const io = new FakeIo();
    let authorize: URL | null = null;
    io.onBrowser = (url) => {
      authorize = url;
      const stray = new URL(url.searchParams.get("redirect_uri") ?? "");
      stray.searchParams.set("code", "someone-elses");
      stray.searchParams.set("state", "another-sign-in");
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "the-code");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return [stray, back];
    };
    const calls: Record<string, unknown>[] = [];
    io.routes = [
      on("GET", `${ORIGIN}/.well-known/oauth-authorization-server`, () =>
        json({
          issuer: ORIGIN,
          authorization_endpoint: `${ORIGIN}/authorize`,
          token_endpoint: `${ORIGIN}/oauth/token`,
        }),
      ),
      on("POST", `${ORIGIN}/oauth/token`, async (request) => {
        const form = new URLSearchParams(await request.text());
        const started = authorize as URL | null;
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("code")).toBe("the-code");
        expect(form.get("client_id")).toBe(CLI_CLIENT_ID);
        expect(form.get("redirect_uri")).toBe("http://127.0.0.1:53682/callback");
        expect(form.get("resource")).toBe(`${ORIGIN}/mcp`);
        expect(await pkceChallenge(form.get("code_verifier") ?? "")).toBe(
          started?.searchParams.get("code_challenge"),
        );
        return json({ access_token: "oauth-access", token_type: "bearer" });
      }),
      mcp(calls, () => ({ text: JSON.stringify({ tokens: [] }) })),
    ];
    expect(await cli(io, ["token", "list", "--origin", ORIGIN])).toBe(0);
    const started = authorize as URL | null;
    expect(started?.searchParams.get("scope")).toBe("kiwi:admin");
    expect(started?.searchParams.get("code_challenge_method")).toBe("S256");
    expect(calls[0]?.credential).toBe("Bearer oauth-access");
  });

  it("signs in for the scopes a new token holds as well as kiwi:admin", async () => {
    const io = new FakeIo();
    let authorize: URL | null = null;
    io.onBrowser = (url) => {
      authorize = url;
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "the-code");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return [back];
    };
    const calls: Record<string, unknown>[] = [];
    io.routes = [
      on("GET", `${ORIGIN}/.well-known/oauth-authorization-server`, () =>
        json({
          issuer: ORIGIN,
          authorization_endpoint: `${ORIGIN}/authorize`,
          token_endpoint: `${ORIGIN}/oauth/token`,
        }),
      ),
      on("POST", `${ORIGIN}/oauth/token`, () =>
        json({ access_token: "oauth-access", token_type: "bearer" }),
      ),
      mcp(calls, () => ({
        text: JSON.stringify({
          id: "0123456789abcdef01234567",
          token: "kiwi_0123_secret",
          owner: "release-bot",
          kind: "agent",
          client: null,
          scopes: ["kiwi:read", "kiwi:propose"],
          expires_at: "2027-01-11T00:00:00.000Z",
        }),
      })),
    ];
    const code = await cli(io, [
      "token",
      "create",
      "--origin",
      ORIGIN,
      "--agent",
      "release-bot",
      "--scopes",
      "kiwi:read,kiwi:propose",
      "--days",
      "30",
    ]);
    expect(code).toBe(0);
    const started = authorize as URL | null;
    expect(started?.searchParams.get("scope")).toBe("kiwi:admin kiwi:read kiwi:propose");
    expect(io.stdout).toEqual(["kiwi_0123_secret"]);
  });

  it("refuses OAuth metadata that sends the browser to another origin", async () => {
    const io = new FakeIo();
    io.files.set("/work/wrangler.jsonc", `{ "vars": { "KIWI_ORIGIN": "${ORIGIN}" } }`);
    io.routes = [
      on("GET", `${ORIGIN}/.well-known/oauth-authorization-server`, () =>
        json({
          issuer: ORIGIN,
          authorization_endpoint: "https://phish.example/authorize",
          token_endpoint: `${ORIGIN}/oauth/token`,
        }),
      ),
    ];
    expect(await cli(io, ["token", "list"])).toBe(1);
    expect(io.errors).toContain("names an endpoint elsewhere");
    expect(io.opened).toEqual([]);
  });

  it("refuses bad usage before calling anyone", async () => {
    const io = new FakeIo();
    io.env = { KIWI_ADMIN_TOKEN: "x", KIWI_ORIGIN: ORIGIN };
    expect(
      await cli(io, [
        "token",
        "create",
        "--agent",
        "bot",
        "--days",
        "400",
        "--scopes",
        "kiwi:read",
      ]),
    ).toBe(2);
    expect(await cli(io, ["token", "revoke", "not-an-id"])).toBe(2);
    expect(await cli(io, ["token", "rotate"])).toBe(2);
    expect(io.requests).toEqual([]);
  });
});
