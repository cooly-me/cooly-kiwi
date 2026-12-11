import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateDeploymentKey } from "@kiwi/connect-client";
import {
  clientFor,
  connectFetch,
  freshInstallationId,
  installFakeGitHub,
  ISSUER,
  expectLimitedAfter,
  installationStub,
  must,
  untilLimited,
  newCallerIp,
  register,
  user,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

function orgInstallation(fake: ReturnType<typeof installFakeGitHub>) {
  const installationId = freshInstallationId();
  const org = {
    id: installationId * 7,
    login: `org${installationId}`,
    type: "Organization" as const,
  };
  fake.addInstallation(installationId, org);
  const owner = user(installationId * 10 + 1, `owner${installationId}`);
  const secondOwner = user(installationId * 10 + 2, `second${installationId}`);
  const member = user(installationId * 10 + 3, `member${installationId}`);
  fake.orgRoles.set(
    org.login,
    new Map([
      [owner.id, "admin"],
      [secondOwner.id, "admin"],
      [member.id, "member"],
    ]),
  );
  return { installationId, org, owner, secondOwner, member };
}

describe("registration", () => {
  it("registers a deployment for the owner of a user-account installation and revokes the user token", async () => {
    const fake = installFakeGitHub();
    const installationId = freshInstallationId();
    const owner = user(installationId, `solo${installationId}`);
    fake.addInstallation(installationId, { id: owner.id, login: owner.login, type: "User" });
    const { response, deployment } = await register(fake, { installationId, admin: owner });
    expect(response.status).toBe(201);
    expect(deployment?.registration).toMatchObject({
      installation_id: installationId,
      kid: deployment?.key.kid,
      registered_by: { id: owner.id, login: owner.login },
      account: { login: owner.login, type: "User" },
    });
    expect(fake.revoked.size).toBe(1);
    const audit = await clientFor(must(deployment)).audit();
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({
      kind: "register",
      actor: `github:${owner.id}:${owner.login}`,
    });
    expect(audit.entries[0]?.detail).toMatchObject({ previous: null, kid: deployment?.key.kid });
  });

  it("registers for an organisation owner and refuses a plain member", async () => {
    const fake = installFakeGitHub();
    const { installationId, owner, member } = orgInstallation(fake);
    const refused = await register(fake, { installationId, admin: member });
    expect(refused.response.status).toBe(403);
    expect(await refused.response.json()).toMatchObject({ error: "forbidden" });
    const accepted = await register(fake, { installationId, admin: owner });
    expect(accepted.response.status).toBe(201);
  });

  it("refuses someone else's user account and a stranger to the organisation", async () => {
    const fake = installFakeGitHub();
    const installationId = freshInstallationId();
    const owner = user(installationId, `solo${installationId}`);
    fake.addInstallation(installationId, { id: owner.id, login: owner.login, type: "User" });
    const intruder = user(installationId + 500_000, "intruder");
    expect((await register(fake, { installationId, admin: intruder })).response.status).toBe(403);
    const org = orgInstallation(fake);
    expect(
      (await register(fake, { installationId: org.installationId, admin: intruder })).response
        .status,
    ).toBe(403);
  });

  it("refuses a token that was not issued to the Kiwi App, even an admin's", async () => {
    const fake = installFakeGitHub();
    const { installationId, owner } = orgInstallation(fake);
    const key = await generateDeploymentKey();
    const foreignToken = fake.issueToken(owner, false);
    const response = await connectFetch(`${ISSUER}/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${foreignToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        installation_id: installationId,
        url: "https://kiwi.example.com",
        jwk: key.publicJwk,
        redirect_uris: ["https://kiwi.example.com/cb"],
      }),
    });
    expect(response.status).toBe(403);
  });

  it("keeps the registration when someone without admin rights tries to take it over", async () => {
    const fake = installFakeGitHub();
    const { installationId, owner, member } = orgInstallation(fake);
    const { deployment } = await register(fake, { installationId, admin: owner });
    const takeover = await register(fake, {
      installationId,
      admin: member,
      url: "https://attacker.example.net",
    });
    expect(takeover.response.status).toBe(403);
    const token = await clientFor(must(deployment)).installationToken();
    expect(token.token).toMatch(/^ghs_/);
  });

  it("lets another administrator re-register, records the change, and retires the old key", async () => {
    const fake = installFakeGitHub();
    const { installationId, owner, secondOwner } = orgInstallation(fake);
    const first = must((await register(fake, { installationId, admin: owner })).deployment);
    const second = must(
      (
        await register(fake, {
          installationId,
          admin: secondOwner,
          url: "https://kiwi-new.example.com",
        })
      ).deployment,
    );
    expect(second.registration.registered_by.id).toBe(secondOwner.id);
    await expect(clientFor(first).installationToken()).rejects.toMatchObject({
      code: "unknown_key",
    });
    const audit = await clientFor(second).audit();
    const changes = audit.entries.filter((e) => e.kind === "register");
    expect(changes).toHaveLength(2);
    expect(changes[1]?.detail).toMatchObject({
      url: "https://kiwi-new.example.com",
      previous: { url: first.url, kid: first.key.kid },
    });
  });

  it("refuses a suspended or unknown installation", async () => {
    const fake = installFakeGitHub();
    const installationId = freshInstallationId();
    const owner = user(installationId, `solo${installationId}`);
    fake.addInstallation(installationId, { id: owner.id, login: owner.login, type: "User" }, true);
    expect((await register(fake, { installationId, admin: owner })).response.status).toBe(403);
    expect(
      (await register(fake, { installationId: freshInstallationId(), admin: owner })).response
        .status,
    ).toBe(403);
  });

  it.each<[string, { url?: string; redirectUris?: string[] }]>([
    ["http URL", { url: "http://kiwi.example.com" }],
    ["IP literal", { url: "https://203.0.113.7" }],
    ["localhost", { url: "https://localhost" }],
    ["trailing-dot localhost", { url: "https://localhost." }],
    ["trailing-dot host", { url: "https://kiwi.example.com." }],
    ["non-default port", { url: "https://kiwi.example.com:8443" }],
    ["URL with a path", { url: "https://kiwi.example.com/app" }],
    ["redirect on another origin", { redirectUris: ["https://evil.example.net/cb"] }],
    ["redirect over http", { redirectUris: ["http://kiwi-x.example.com/cb"] }],
    ["redirect with a fragment", { redirectUris: ["https://kiwi-x.example.com/cb#x"] }],
  ])("refuses a registration with a %s", async (_name, override) => {
    const fake = installFakeGitHub();
    const installationId = freshInstallationId();
    const owner = user(installationId, `solo${installationId}`);
    fake.addInstallation(installationId, { id: owner.id, login: owner.login, type: "User" });
    const { response } = await register(fake, {
      installationId,
      admin: owner,
      url: override.url ?? "https://kiwi-x.example.com",
      ...(override.redirectUris !== undefined ? { redirectUris: override.redirectUris } : {}),
    });
    expect(response.status).toBe(400);
  });

  it("refuses a private key sent as the deployment's JWK", async () => {
    const fake = installFakeGitHub();
    const installationId = freshInstallationId();
    const owner = user(installationId, `solo${installationId}`);
    fake.addInstallation(installationId, { id: owner.id, login: owner.login, type: "User" });
    const key = await generateDeploymentKey();
    const response = await connectFetch(`${ISSUER}/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fake.issueToken(owner)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        installation_id: installationId,
        url: "https://kiwi.example.com",
        jwk: key.privateJwk,
        redirect_uris: ["https://kiwi.example.com/cb"],
      }),
    });
    expect(response.status).toBe(400);
  });

  it("refuses a request without a GitHub token", async () => {
    installFakeGitHub();
    const response = await connectFetch(`${ISSUER}/register`, { method: "POST", body: "{}" });
    expect(response.status).toBe(403);
  });

  it("limits registrations per verified user, and unverified tokens never spend that limit", async () => {
    const fake = installFakeGitHub();
    const { installationId, member, owner } = orgInstallation(fake);
    for (let i = 0; i < 10; i++) {
      newCallerIp();
      const forged = await connectFetch(`${ISSUER}/register`, {
        method: "POST",
        headers: {
          authorization: `Bearer ghu_forged${"x".repeat(30)}${i}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          installation_id: installationId,
          url: "https://kiwi.example.com",
          jwk: (await generateDeploymentKey()).publicJwk,
          redirect_uris: ["https://kiwi.example.com/cb"],
        }),
      });
      expect(forged.status).toBe(403);
    }
    expect((await register(fake, { installationId, admin: owner })).response.status).toBe(201);
    const statuses = await untilLimited(5, async () => {
      return (await register(fake, { installationId, admin: member })).response.status;
    });
    expectLimitedAfter(statuses, 5, 403);
  });

  it("answers misconfigured, not 'not an owner', when GitHub refuses the membership check", async () => {
    const fake = installFakeGitHub();
    fake.appPermissions.delete("members");
    const { installationId, owner } = orgInstallation(fake);
    const { response } = await register(fake, { installationId, admin: owner });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "misconfigured" });
  });

  it("refuses a URL whose deployment does not prove it holds the key", async () => {
    const fake = installFakeGitHub();
    const installationId = freshInstallationId();
    const owner = user(installationId, `solo${installationId}`);
    fake.addInstallation(installationId, { id: owner.id, login: owner.login, type: "User" });
    const victim = "https://victim.example.com";

    // Nothing answers at the origin.
    expect(
      (await register(fake, { installationId, admin: owner, url: victim, serve: false })).response
        .status,
    ).toBe(403);

    // The origin answers with another key: registering someone else's site with one's own key.
    fake.deployments.set(victim, {
      key: await generateDeploymentKey(),
      installationIds: [installationId],
    });
    expect(
      (await register(fake, { installationId, admin: owner, url: victim, serve: false })).response
        .status,
    ).toBe(403);

    // The origin holds the key but does not serve this installation.
    const key = await generateDeploymentKey();
    fake.deployments.set(victim, { key, installationIds: [installationId + 1] });
    expect(
      (await register(fake, { installationId, admin: owner, url: victim, key, serve: false }))
        .response.status,
    ).toBe(403);

    // The origin redirects the challenge elsewhere.
    fake.verifyOverrides.set(victim, () =>
      Response.redirect("https://attacker.example.net/connect/verify", 302),
    );
    expect(
      (await register(fake, { installationId, admin: owner, url: victim })).response.status,
    ).toBe(403);
    fake.verifyOverrides.delete(victim);

    expect(
      (await register(fake, { installationId, admin: owner, url: victim })).response.status,
    ).toBe(201);
    const challenge = JSON.parse(fake.verifications.at(-1)?.body ?? "{}") as {
      installation_id?: number;
    };
    expect(challenge.installation_id).toBe(installationId);
  });

  it("stores nothing for an installation nobody registered", async () => {
    const fake = installFakeGitHub();
    const owner = user(77, "nobody");
    const unknown = freshInstallationId();
    expect((await register(fake, { installationId: unknown, admin: owner })).response.status).toBe(
      403,
    );
    const tables = await runInDurableObject(await installationStub(unknown), (_instance, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
    );
    expect(tables).toEqual([]);
  });
});
