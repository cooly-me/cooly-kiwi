import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importSPKI, jwtVerify } from "jose";
import {
  KIWI_TOKEN_PERMISSIONS,
  REQUEST_TYP,
  generateDeploymentKey,
  importSigningKey,
  randomToken,
  signJwt,
  type DeploymentKey,
} from "@kiwi/connect-client";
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
  type Deployment,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

async function signedRequest(
  deployment: Deployment,
  claims: Record<string, unknown> = {},
  options: { key?: DeploymentKey; kid?: string; typ?: string } = {},
): Promise<string> {
  const signer = await importSigningKey((options.key ?? deployment.key).privateJwk);
  const now = Math.floor(Date.now() / 1000);
  return signJwt({ key: signer.key, kid: options.kid ?? signer.kid }, options.typ ?? REQUEST_TYP, {
    iss: deployment.url,
    aud: ISSUER,
    iat: now,
    exp: now + 60,
    jti: randomToken(24),
    installation_id: deployment.installationId,
    htu: "/token",
    ...claims,
  });
}

function post(path: string, jwt: string): Promise<Response> {
  return connectFetch(`${ISSUER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/jwt" },
    body: jwt,
  });
}

describe("installation tokens", () => {
  it("mints a token with the App's permissions, signing the App JWT with the PKCS#1 key", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const token = await clientFor(deployment).installationToken();
    expect(token.repositories).toBe("all");
    const mint = fake.requests.find((r) => r.url.endsWith("/access_tokens"));
    expect(JSON.parse(mint?.body ?? "{}")).toEqual({ permissions: KIWI_TOKEN_PERMISSIONS });
    const appJwt = /^Bearer (.+)$/.exec(mint?.headers.get("authorization") ?? "")?.[1] ?? "";
    const { payload } = await jwtVerify(
      appJwt,
      await importSPKI(env.TEST_APP_PUBLIC_KEY, "RS256"),
      {
        issuer: env.GITHUB_CLIENT_ID,
      },
    );
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBeLessThanOrEqual(600);
  });

  it("narrows a token to the repositories and permissions asked for", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const token = await clientFor(deployment).installationToken({
      repositories: ["knowledge"],
      permissions: { contents: "read", metadata: "read" },
    });
    const mint = fake.requests.find((r) => r.url.endsWith("/access_tokens"));
    expect(JSON.parse(mint?.body ?? "{}")).toEqual({
      repositories: ["knowledge"],
      permissions: { contents: "read", metadata: "read" },
    });
    expect(token.permissions).toEqual({ contents: "read", metadata: "read" });
    expect(token.repositories).toEqual([{ id: 1000, name: `${deployment.owner.login}/knowledge` }]);
  });

  it("refuses a permission beyond the App's without calling GitHub", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    for (const permissions of [
      { administration: "write" },
      { metadata: "write" },
      { contents: "admin" },
    ]) {
      const response = await post("/token", await signedRequest(deployment, { permissions }));
      expect(response.status).toBe(400);
    }
    expect(fake.requests.filter((r) => r.url.endsWith("/access_tokens"))).toHaveLength(0);
  });

  it("records every mint for the deployment to read, never the token itself", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const client = clientFor(deployment);
    const minted = await client.installationToken({ repositories: ["knowledge"] });
    const audit = await client.audit();
    const mint = audit.entries.find((e) => e.kind === "mint");
    expect(mint?.actor).toBe(`${deployment.url}#${deployment.key.kid}`);
    expect(mint?.detail).toMatchObject({
      repositories: [{ id: 1000, name: `${deployment.owner.login}/knowledge` }],
      permissions: KIWI_TOKEN_PERMISSIONS,
    });
    expect(JSON.stringify(audit)).not.toContain(minted.token);
  });

  it("pages the audit", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const client = clientFor(deployment);
    await client.installationToken({ repositories: ["a"] });
    await client.installationToken({ repositories: ["b"] });
    const first = await client.audit({ limit: 2 });
    expect(first.entries).toHaveLength(2);
    expect(first.next).not.toBeNull();
    const rest = await client.audit({ after: first.next ?? 0 });
    expect(rest.entries).toHaveLength(1);
    expect(rest.next).toBeNull();
  });

  it("reuses a cached token until it nears expiry", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const client = clientFor(deployment);
    const a = await client.installationToken();
    const b = await client.installationToken();
    expect(b.token).toBe(a.token);
    expect(fake.requests.filter((r) => r.url.endsWith("/access_tokens"))).toHaveLength(1);
  });

  it("refuses a replayed request", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const jwt = await signedRequest(deployment);
    expect((await post("/token", jwt)).status).toBe(200);
    const replay = await post("/token", jwt);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ error: "replay" });
  });

  it.each([
    ["expired", { iat: -200, exp: -100 }, 401, "expired"],
    ["living longer than 60 s", { iat: 0, exp: 120 }, 400, "invalid_request"],
    ["issued in the future", { iat: 300, exp: 330 }, 400, "invalid_request"],
  ])("refuses a request %s", async (_name, offsets, status, error) => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const now = Math.floor(Date.now() / 1000);
    const response = await post(
      "/token",
      await signedRequest(deployment, { iat: now + offsets.iat, exp: now + offsets.exp }),
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error });
  });

  it("refuses a request for another audience, issuer or endpoint", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    expect(
      await (
        await post("/token", await signedRequest(deployment, { aud: "https://other.test" }))
      ).json(),
    ).toMatchObject({
      error: "wrong_audience",
    });
    expect(
      (await post("/token", await signedRequest(deployment, { iss: "https://evil.example.net" })))
        .status,
    ).toBe(400);
    expect((await post("/audit", await signedRequest(deployment, { htu: "/token" }))).status).toBe(
      400,
    );
    expect((await post("/token", await signedRequest(deployment, {}, { typ: "JWT" }))).status).toBe(
      400,
    );
  });

  it("refuses a request signed by any key but the registered one", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const stranger = await generateDeploymentKey();
    const unknown = await post("/token", await signedRequest(deployment, {}, { key: stranger }));
    expect(await unknown.json()).toMatchObject({ error: "unknown_key" });
    const forged = await post(
      "/token",
      await signedRequest(deployment, {}, { key: stranger, kid: deployment.key.kid }),
    );
    expect(await forged.json()).toMatchObject({ error: "bad_signature" });
  });

  it("refuses a deployment's request aimed at another installation", async () => {
    const fake = installFakeGitHub();
    const mine = await registeredDeployment(fake);
    const theirs = await registeredDeployment(fake);
    const response = await post(
      "/token",
      await signedRequest(mine, { installation_id: theirs.installationId }),
    );
    expect(response.status).toBe(401);
    expect(fake.requests.filter((r) => r.url.endsWith("/access_tokens"))).toHaveLength(0);
  });

  it("answers not_registered for an installation without a deployment", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const response = await post(
      "/token",
      await signedRequest(deployment, { installation_id: 2_000_000_002 }),
    );
    expect(response.status).toBe(404);
  });

  it("refuses a body that is not a JWT", async () => {
    installFakeGitHub();
    expect((await post("/token", "not a jwt")).status).toBe(400);
  });

  it("rate-limits token requests per installation", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    let last = 0;
    for (let i = 0; i < 61; i++)
      last = (await post("/token", await signedRequest(deployment))).status;
    expect(last).toBe(429);
  });

  it("never spends an installation's bucket on unauthenticated requests", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const stranger = await generateDeploymentKey();
    for (let i = 0; i < 70; i++) {
      if (i % 10 === 0) newCallerIp();
      const response = await post("/token", await signedRequest(deployment, {}, { key: stranger }));
      expect(response.status).toBe(401);
    }
    newCallerIp();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++)
      statuses.push((await post("/token", await signedRequest(deployment))).status);
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  it("limits unauthenticated failures per client IP", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const stranger = await generateDeploymentKey();
    const statuses = await untilLimited(30, async () => {
      return (await post("/token", await signedRequest(deployment, {}, { key: stranger }))).status;
    });
    expectLimitedAfter(statuses, 30, 401);
    newCallerIp();
    expect((await post("/token", await signedRequest(deployment))).status).toBe(200);
  });

  it("limits every caller per IP before routing", async () => {
    installFakeGitHub();
    const statuses = await untilLimited(300, async () => {
      return (await connectFetch(`${ISSUER}/nothing-here`)).status;
    });
    expectLimitedAfter(statuses, 300, 404);
    newCallerIp();
    expect((await connectFetch(`${ISSUER}/nothing-here`)).status).toBe(404);
  }, 60_000);

  it("stores nothing for a request about an installation nobody registered", async () => {
    const fake = installFakeGitHub();
    const deployment = await registeredDeployment(fake);
    const unknown = freshInstallationId();
    expect(
      (await post("/token", await signedRequest(deployment, { installation_id: unknown }))).status,
    ).toBe(404);
    const tables = await runInDurableObject(await installationStub(unknown), (_i, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
    );
    expect(tables).toEqual([]);
  });
});
