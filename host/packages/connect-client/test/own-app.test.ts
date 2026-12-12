import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { importSPKI, jwtVerify } from "jose";
import {
  GitHubAppForgeCredentials,
  KIWI_TOKEN_PERMISSIONS,
  MemoryReplayGuard,
} from "../src/index.js";

const appKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const webhookSecret = "own-app-webhook-secret-123456";

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}

function fakeGitHub(options: { verified?: boolean; exchangeError?: string } = {}) {
  const seen: Seen[] = [];
  const challenges = new Map<string, string>();
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.method === "GET" ? "" : await request.text();
    seen.push({ method: request.method, url: request.url, headers: request.headers, body });
    const path = new URL(request.url).pathname;
    if (path === "/app/installations/42/access_tokens") {
      const asked = JSON.parse(body) as {
        permissions: Record<string, string>;
        repositories?: string[];
      };
      return Response.json(
        {
          token: "ghs_own",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: asked.permissions,
          ...(asked.repositories
            ? { repositories: asked.repositories.map((n, i) => ({ id: i, full_name: `me/${n}` })) }
            : {}),
        },
        { status: 201 },
      );
    }
    if (path === "/login/oauth/access_token") {
      const params = JSON.parse(body) as Record<string, string>;
      const verifierHash = createHash("sha256")
        .update(params.code_verifier ?? "")
        .digest("base64url");
      if (
        options.exchangeError !== undefined ||
        challenges.get(params.code ?? "") !== verifierHash
      ) {
        return Response.json({ error: options.exchangeError ?? "bad_verification_code" });
      }
      return Response.json({ access_token: "ghu_person" });
    }
    if (path === "/user") return Response.json({ id: 99, login: "ada" });
    if (path === "/user/emails") {
      return Response.json([
        { email: "old@example.com", primary: false, verified: true },
        { email: "ada@example.com", primary: true, verified: options.verified ?? true },
      ]);
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetch, seen, challenges };
}

function credentials(fetch: ReturnType<typeof fakeGitHub>["fetch"]) {
  return new GitHubAppForgeCredentials({
    appId: "Iv1.own",
    privateKeyPem: appKey.privateKey,
    clientId: "Iv1.own",
    clientSecret: "own-secret",
    webhookSecret,
    installationId: 42,
    replayGuard: new MemoryReplayGuard(),
    fetch,
  });
}

function webhook(
  event: string,
  payload: unknown,
  delivery = "del-1",
  secret = webhookSecret,
): Request {
  const body = JSON.stringify(payload);
  return new Request("https://kiwi.example.com/github/webhook", {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  });
}

const push = (installation: number) => ({
  ref: "refs/heads/main",
  before: "0".repeat(40),
  after: "1".repeat(40),
  repository: { id: 1, full_name: "me/kb" },
  installation: { id: installation },
});

describe("own GitHub App: installation tokens", () => {
  it("signs an App JWT with the PKCS#1 key and mints with the App's permissions", async () => {
    const gh = fakeGitHub();
    const token = await credentials(gh.fetch).installationToken();
    expect(token).toMatchObject({
      token: "ghs_own",
      repositories: "all",
      permissions: KIWI_TOKEN_PERMISSIONS,
    });
    const mint = gh.seen[0];
    const jwt = mint?.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    const { payload } = await jwtVerify(jwt, await importSPKI(appKey.publicKey, "RS256"), {
      issuer: "Iv1.own",
    });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(600);
  });

  it("narrows to repositories and permissions, and caches per request", async () => {
    const gh = fakeGitHub();
    const creds = credentials(gh.fetch);
    const narrowed = await creds.installationToken({
      repositories: ["kb"],
      permissions: { contents: "read" },
    });
    expect(JSON.parse(gh.seen[0]?.body ?? "")).toEqual({
      repositories: ["kb"],
      permissions: { contents: "read" },
    });
    expect(narrowed.repositories).toEqual([{ id: 0, name: "me/kb" }]);
    await creds.installationToken({ repositories: ["kb"], permissions: { contents: "read" } });
    expect(gh.seen).toHaveLength(1);
  });

  it("refuses an invalid request before calling GitHub", async () => {
    const gh = fakeGitHub();
    await expect(
      credentials(gh.fetch).installationToken({ repositories: ["../etc"] }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(gh.seen).toHaveLength(0);
  });
});

describe("own GitHub App: webhooks", () => {
  it("verifies and reduces a webhook to a signal, once per delivery", async () => {
    const creds = credentials(fakeGitHub().fetch);
    expect(await creds.verifySignal(webhook("push", push(42)))).toMatchObject({
      kind: "push",
      sha: "1".repeat(40),
    });
    await expect(creds.verifySignal(webhook("push", push(42)))).rejects.toMatchObject({
      code: "replay",
    });
  });

  it("claims a delivery only once its work started, so GitHub's redelivery is taken", async () => {
    const creds = credentials(fakeGitHub().fetch);
    await expect(
      creds.verifySignal(webhook("push", push(42), "del-9"), async () => {
        throw new Error("the job store is unavailable");
      }),
    ).rejects.toThrow("the job store is unavailable");
    expect(
      await creds.verifySignal(webhook("push", push(42), "del-9"), async () => {}),
    ).toMatchObject({ kind: "push" });
    await expect(creds.verifySignal(webhook("push", push(42), "del-9"))).rejects.toMatchObject({
      code: "replay",
    });
  });

  it("refuses a bad signature and ignores other installations and events", async () => {
    const creds = credentials(fakeGitHub().fetch);
    await expect(
      creds.verifySignal(webhook("push", push(42), "del-2", "not-the-webhook-secret")),
    ).rejects.toMatchObject({ code: "bad_signature" });
    expect(await creds.verifySignal(webhook("push", push(43), "del-3"))).toBeNull();
    expect(
      await creds.verifySignal(webhook("issues", { installation: { id: 42 } }, "del-4")),
    ).toBeNull();
  });
});

describe("own GitHub App: sign-in", () => {
  async function begin(gh: ReturnType<typeof fakeGitHub>) {
    const creds = credentials(gh.fetch);
    const start = await creds.beginSignIn("https://kiwi.example.com/oauth/callback");
    const url = new URL(start.url);
    gh.challenges.set("the-code", url.searchParams.get("code_challenge") ?? "");
    return { creds, start, url };
  }

  it("sends the person to GitHub with PKCE and reads the verified primary email", async () => {
    const gh = fakeGitHub();
    const { creds, start, url } = await begin(gh);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("Iv1.own");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const identity = await creds.completeSignIn(
      `https://kiwi.example.com/oauth/callback?code=the-code&state=${start.session.state}`,
      start.session,
    );
    expect(identity).toEqual({ githubId: 99, login: "ada", email: "ada@example.com" });
    // The person's token is left to expire: revoking it would make GitHub ask again next time.
    expect(gh.seen.some((s) => s.method === "DELETE")).toBe(false);
  });

  it("uses the state and verifier a caller holds, and refuses malformed ones", async () => {
    const creds = credentials(fakeGitHub().fetch);
    const state = "s".repeat(43);
    const verifier = "v".repeat(43);
    const start = await creds.beginSignIn("https://kiwi.example.com/oauth/callback", {
      state,
      verifier,
    });
    expect(start.session).toEqual({
      state,
      verifier,
      redirectUri: "https://kiwi.example.com/oauth/callback",
    });
    expect(new URL(start.url).searchParams.get("state")).toBe(state);
    await expect(
      creds.beginSignIn("https://kiwi.example.com/oauth/callback", { state: "short" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("refuses a foreign state, a failed exchange and an unverified email", async () => {
    const forged = await begin(fakeGitHub());
    await expect(
      forged.creds.completeSignIn(
        "https://kiwi.example.com/oauth/callback?code=the-code&state=forged",
        forged.start.session,
      ),
    ).rejects.toMatchObject({ code: "sign_in_failed" });

    const failing = await begin(fakeGitHub({ exchangeError: "bad_verification_code" }));
    await expect(
      failing.creds.completeSignIn(
        `https://kiwi.example.com/oauth/callback?code=the-code&state=${failing.start.session.state}`,
        failing.start.session,
      ),
    ).rejects.toMatchObject({ code: "sign_in_failed" });

    const unverified = await begin(fakeGitHub({ verified: false }));
    await expect(
      unverified.creds.completeSignIn(
        `https://kiwi.example.com/oauth/callback?code=the-code&state=${unverified.start.session.state}`,
        unverified.start.session,
      ),
    ).rejects.toMatchObject({ code: "sign_in_failed" });
  });
});
