import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeJwt } from "jose";
import { sha256Base64Url } from "@kiwi/connect-client";
import type { FakeGitHub, FakeUser } from "./fake-github.js";
import {
  clientFor,
  connectFetch,
  expectLimitedAfter,
  untilLimited,
  freshInstallationId,
  installationStub,
  newCallerIp,
  installFakeGitHub,
  ISSUER,
  registeredDeployment,
  user,
  type Deployment,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

/** Runs a whole sign-in: deployment → /login → GitHub → /callback → deployment. */
async function signIn(fake: FakeGitHub, deployment: Deployment, person: FakeUser) {
  const client = clientFor(deployment);
  const start = await client.beginSignIn(deployment.registration.redirect_uris[0] ?? "");
  const login = await connectFetch(start.url, { redirect: "manual" });
  expect(login.status).toBe(302);
  const authorize = login.headers.get("location") ?? "";
  const { code, state } = await fake.authorize(person, authorize);
  const callback = await connectFetch(
    `${ISSUER}/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    { redirect: "manual" },
  );
  return { client, start, authorize, state, callback };
}

describe("sign-in", () => {
  it("sends the person to GitHub with Connect's own PKCE and callback", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const { authorize } = await signIn(fake, deployment, user(1, "ada"));
    const url = new URL(authorize);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("Iv1.testclient");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ISSUER}/callback`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toMatch(new RegExp(`^${deployment.installationId}\\.`));
  });

  it("returns a signed assertion of the GitHub id and verified email to the registered redirect", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const ada = user(4242, "ada");
    const { client, start, callback } = await signIn(fake, deployment, ada);
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(deployment.registration.redirect_uris[0]);
    expect(location.searchParams.get("state")).toBe(start.session.state);
    const claims = decodeJwt(location.searchParams.get("assertion") ?? "");
    expect(claims).toMatchObject({
      iss: ISSUER,
      aud: deployment.url,
      sub: "4242",
      email: "ada@example.com",
    });
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(300);
    const identity = await client.completeSignIn(location, start.session);
    expect(identity).toEqual({ githubId: 4242, login: "ada", email: "ada@example.com" });
    const exchange = fake.requests.find(
      (r) => r.url === "https://github.com/login/oauth/access_token",
    );
    expect(JSON.parse(exchange?.body ?? "{}")).toMatchObject({
      client_secret: "test-client-secret",
    });
    // Only the registration's device-flow token was revoked: the person's sign-in token is
    // left to expire, so GitHub keeps their authorization and does not ask again.
    expect(fake.revoked.size).toBe(1);
    expect(
      fake.requests.filter(
        (r) => r.method === "DELETE" && r.url.endsWith("/applications/Iv1.testclient/token"),
      ),
    ).toHaveLength(1);
  });

  it("refuses an assertion replayed, taken to another session, or past its five minutes", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const { client, start, callback } = await signIn(fake, deployment, user(7, "bo"));
    const location = new URL(callback.headers.get("location") ?? "");

    const otherSession = await client.beginSignIn(start.session.redirectUri);
    await expect(
      client.completeSignIn(location, { ...otherSession.session, state: start.session.state }),
    ).rejects.toMatchObject({ code: "sign_in_failed" });
    await expect(client.completeSignIn(location, otherSession.session)).rejects.toMatchObject({
      code: "sign_in_failed",
    });

    const late = clientFor(deployment, { clock: { now: () => Date.now() + 6 * 60_000 } });
    await expect(late.completeSignIn(location, start.session)).rejects.toMatchObject({
      code: "expired",
    });

    await client.completeSignIn(location, start.session);
    await expect(client.completeSignIn(location, start.session)).rejects.toMatchObject({
      code: "replay",
    });
  });

  it("refuses an assertion meant for another deployment", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const { start, callback } = await signIn(fake, deployment, user(8, "cy"));
    const location = new URL(callback.headers.get("location") ?? "");
    const other = clientFor(deployment, { deploymentUrl: "https://other.example.com" });
    await expect(other.completeSignIn(location, start.session)).rejects.toMatchObject({
      code: "wrong_audience",
    });
  });

  it("uses a sign-in transaction once", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const { state } = await signIn(fake, deployment, user(9, "di"));
    const again = await connectFetch(
      `${ISSUER}/callback?code=x&state=${encodeURIComponent(state)}`,
      {
        redirect: "manual",
      },
    );
    expect(again.status).toBe(400);
    expect(again.headers.get("location")).toBeNull();
  });

  it("never redirects for an unknown transaction", async () => {
    installFakeGitHub();
    for (const state of ["", "1.abc", `1.${"a".repeat(43)}`, "../evil"]) {
      const response = await connectFetch(
        `${ISSUER}/callback?code=x&state=${encodeURIComponent(state)}`,
        {
          redirect: "manual",
        },
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  it.each([
    ["an unregistered redirect", () => "https://evil.example.net/cb"],
    ["a sibling path on the registered origin", (url: string) => `${url}/other`],
    [
      "a registered redirect with an extra query",
      (url: string) => `${url}/oauth/callback?next=https://evil.example.net`,
    ],
  ])("refuses %s without redirecting", async (_name, redirectFor) => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const client = clientFor(deployment);
    const start = await client.beginSignIn(redirectFor(deployment.url));
    const response = await connectFetch(start.url, { redirect: "manual" });
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  it("refuses a sign-in without S256 PKCE or state", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const redirect = encodeURIComponent(deployment.registration.redirect_uris[0] ?? "");
    const challenge = await sha256Base64Url("verifier-verifier-verifier-verifier-verifier");
    const base = `${ISSUER}/login?installation_id=${deployment.installationId}&redirect_uri=${redirect}`;
    for (const query of [
      `&state=${"s".repeat(32)}&code_challenge=${challenge}&code_challenge_method=plain`,
      `&state=${"s".repeat(32)}`,
      `&code_challenge=${challenge}&code_challenge_method=S256`,
    ]) {
      const response = await connectFetch(base + query, { redirect: "manual" });
      expect(response.status).toBe(400);
    }
  });

  it("returns GitHub's denial to the deployment, and refuses an account without a verified email", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const client = clientFor(deployment);
    const start = await client.beginSignIn(deployment.registration.redirect_uris[0] ?? "");
    const login = await connectFetch(start.url, { redirect: "manual" });
    const state = new URL(login.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const denied = await connectFetch(
      `${ISSUER}/callback?error=access_denied&state=${encodeURIComponent(state)}`,
      {
        redirect: "manual",
      },
    );
    const deniedAt = new URL(denied.headers.get("location") ?? "");
    expect(deniedAt.searchParams.get("error")).toBe("access_denied");
    await expect(client.completeSignIn(deniedAt, start.session)).rejects.toMatchObject({
      code: "sign_in_failed",
    });

    const { callback } = await signIn(fake, deployment, user(11, "eve", false));
    expect(new URL(callback.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "unverified_email",
    );
  });

  it("refuses a sign-in for an installation without a deployment", async () => {
    installFakeGitHub();
    const challenge = await sha256Base64Url("x");
    const response = await connectFetch(
      `${ISSUER}/login?installation_id=2000000001&redirect_uri=https%3A%2F%2Fa.example.com%2Fcb&state=${"s".repeat(32)}&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(404);
  });

  it("limits sign-ins per client IP, not per installation", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const client = clientFor(deployment);
    const redirectUri = deployment.registration.redirect_uris[0] ?? "";
    const statuses = await untilLimited(30, async () => {
      const start = await client.beginSignIn(redirectUri);
      return (await connectFetch(start.url, { redirect: "manual" })).status;
    });
    expectLimitedAfter(statuses, 30, 302);
    newCallerIp();
    const start = await client.beginSignIn(redirectUri);
    expect((await connectFetch(start.url, { redirect: "manual" })).status).toBe(302);
  }, 30_000);

  it("refuses an assertion issued for another installation of the same deployment", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const { start, callback } = await signIn(fake, deployment, user(12, "fay"));
    const location = new URL(callback.headers.get("location") ?? "");
    expect(decodeJwt(location.searchParams.get("assertion") ?? "")).toMatchObject({
      installation_id: deployment.installationId,
    });
    const other = clientFor(deployment, { installationId: deployment.installationId + 1 });
    await expect(other.completeSignIn(location, start.session)).rejects.toMatchObject({
      code: "sign_in_failed",
    });
  });

  it("remembers a used assertion for as long as it would still verify", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const { start, callback } = await signIn(fake, deployment, user(13, "gus"));
    const location = new URL(callback.headers.get("location") ?? "");
    const exp = decodeJwt(location.searchParams.get("assertion") ?? "").exp ?? 0;
    let now = Date.now();
    const client = clientFor(deployment, { clock: { now: () => now } });
    await client.completeSignIn(location, start.session);
    now = (exp + 20) * 1000;
    await expect(client.completeSignIn(location, start.session)).rejects.toMatchObject({
      code: "replay",
    });
  });

  it("stores nothing for a sign-in naming an installation nobody registered", async () => {
    installFakeGitHub();
    const unknown = freshInstallationId();
    const challenge = await sha256Base64Url("x");
    const login = await connectFetch(
      `${ISSUER}/login?installation_id=${unknown}&redirect_uri=https%3A%2F%2Fa.example.com%2Fcb&state=${"s".repeat(32)}&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    expect(login.status).toBe(404);
    const callback = await connectFetch(
      `${ISSUER}/callback?code=x&state=${unknown}.${"a".repeat(43)}`,
      {
        redirect: "manual",
      },
    );
    expect(callback.status).toBe(400);
    const tables = await runInDurableObject(await installationStub(unknown), (_i, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
    );
    expect(tables).toEqual([]);
  });
});
