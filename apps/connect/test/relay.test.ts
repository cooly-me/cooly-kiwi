import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeJwt } from "jose";
import { utf8Bytes } from "@kiwi/connect-client";
import { SIGNAL_MAX_ATTEMPTS, signalBackoffMs } from "../src/connect-do.js";
import type { FakeGitHub } from "./fake-github.js";
import {
  clientFor,
  connectFetch,
  installFakeGitHub,
  ISSUER,
  freshInstallationId,
  installationStub,
  registeredDeployment,
  type Deployment,
  must,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

async function hmac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8Bytes(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function pushPayload(installationId: number) {
  return {
    ref: "refs/heads/main",
    before: "a".repeat(40),
    after: "b".repeat(40),
    forced: false,
    repository: { id: 77, full_name: "acme/knowledge", private: true },
    installation: { id: installationId },
    head_commit: {
      message: "secret plans in a commit message",
      author: { email: "ceo@acme.test" },
    },
    commits: [{ message: "secret plans in a commit message", added: ["docs/secret.md"] }],
  };
}

let nextDelivery = 0;

async function deliver(
  event: string,
  payload: unknown,
  options: { delivery?: string; signature?: string; body?: string } = {},
): Promise<Response> {
  const body = options.body ?? JSON.stringify(payload);
  nextDelivery += 1;
  return connectFetch(`${ISSUER}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": options.delivery ?? `0000-delivery-${nextDelivery}`,
      "x-hub-signature-256": options.signature ?? (await hmac(env.GITHUB_WEBHOOK_SECRET, body)),
    },
    body,
  });
}

const objectOf = installationStub;

async function signalRow(deployment: Deployment, delivery: string) {
  return runInDurableObject(
    await objectOf(deployment.installationId),
    (_instance, state) =>
      state.storage.sql
        .exec<{ status: string; attempts: number; next_at: number }>(
          "SELECT status, attempts, next_at FROM signals WHERE delivery = ?",
          delivery,
        )
        .toArray()[0],
  );
}

/**
 * Runs the installation's alarm until the delivery has been attempted `attempts` times. The
 * alarm Connect sets may also fire on its own, so this waits on the outcome, not the call.
 */
async function settle(deployment: Deployment, delivery: string, attempts = 1): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await runDurableObjectAlarm(await objectOf(deployment.installationId));
    const row = await signalRow(deployment, delivery);
    if (row !== undefined && row.attempts >= attempts) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`delivery ${delivery} was not attempted ${attempts} times`);
}

function sentTo(fake: FakeGitHub, deployment: Deployment) {
  return fake.signals.filter((s) => s.url === `${deployment.url}/connect/signal`);
}

async function setup(): Promise<{ fake: FakeGitHub; deployment: Deployment }> {
  const fake = installFakeGitHub();
  return { fake, deployment: await registeredDeployment(fake) };
}

describe("webhook verification", () => {
  it("refuses a missing, malformed or wrong signature, and a tampered body", async () => {
    const { deployment } = await setup();
    const payload = pushPayload(deployment.installationId);
    const body = JSON.stringify(payload);
    const good = await hmac(env.GITHUB_WEBHOOK_SECRET, body);
    for (const signature of [
      "",
      "sha1=abc",
      "sha256=zz",
      `sha256=${"0".repeat(64)}`,
      await hmac("another-secret-entirely", body),
    ]) {
      expect((await deliver("push", payload, { signature })).status).toBe(401);
    }
    expect(
      (await deliver("push", payload, { signature: good, body: body.replace("main", "evil") }))
        .status,
    ).toBe(401);
    expect(
      (await deliver("push", payload, { signature: good, body, delivery: "sig-ok" })).status,
    ).toBe(202);
    await settle(deployment, "sig-ok");
  });

  it("acknowledges events Kiwi does not use without relaying them", async () => {
    const { fake, deployment } = await setup();
    const response = await deliver("issues", { installation: { id: deployment.installationId } });
    expect(await response.json()).toEqual({ relayed: false });
    expect(sentTo(fake, deployment)).toHaveLength(0);
  });

  it("drops signals for an installation nobody registered", async () => {
    installFakeGitHub();
    const response = await deliver("push", pushPayload(2_000_000_003));
    expect(await response.json()).toMatchObject({ relayed: false });
  });

  it("refuses a recognised event with a malformed payload", async () => {
    const { deployment } = await setup();
    const response = await deliver("push", { installation: { id: deployment.installationId } });
    expect(response.status).toBe(400);
  });
});

describe("webhook reading", () => {
  it("refuses a relayed event larger than 1 MiB before verifying it", async () => {
    const { deployment } = await setup();
    const payload = {
      ...pushPayload(deployment.installationId),
      padding: "x".repeat(1024 * 1024),
    };
    const response = await deliver("push", payload, { delivery: "huge-1" });
    expect(response.status).toBe(413);
    expect(await signalRow(deployment, "huge-1")).toBeUndefined();
  });

  it("stores nothing for a signal about an installation nobody registered", async () => {
    installFakeGitHub();
    const unknown = freshInstallationId();
    await deliver("push", pushPayload(unknown), { delivery: "nobody-1" });
    const tables = await runInDurableObject(await objectOf(unknown), (_i, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
    );
    expect(tables).toEqual([]);
  });
});

describe("signal relay", () => {
  it("relays a minimal signed signal with no content or commit message", async () => {
    const { fake, deployment } = await setup();
    const response = await deliver("push", pushPayload(deployment.installationId), {
      delivery: "push-1",
    });
    expect(await response.json()).toEqual({ relayed: true, duplicate: false });
    await settle(deployment, "push-1");
    expect(sentTo(fake, deployment)).toHaveLength(1);
    const sent = must(sentTo(fake, deployment)[0]);
    expect(sent.url).toBe(`${deployment.url}/connect/signal`);
    expect(sent.body).not.toContain("secret");
    expect(JSON.stringify(decodeJwt(sent.body))).not.toContain("secret");

    const signal = await clientFor(deployment).verifySignal(
      new Request(sent.url, { method: "POST", headers: sent.headers, body: sent.body }),
    );
    expect(signal).toEqual({
      delivery: "push-1",
      kind: "push",
      action: null,
      installationId: deployment.installationId,
      repository: { id: 77, name: "acme/knowledge" },
      ref: "refs/heads/main",
      sha: "b".repeat(40),
      before: "a".repeat(40),
      forced: false,
      pullRequest: null,
      baseRef: null,
      merged: null,
      repositoriesAdded: [],
      repositoriesRemoved: [],
    });
    expect((await signalRow(deployment, "push-1"))?.status).toBe("delivered");
  });

  it("relays pull requests and installation changes", async () => {
    const { fake, deployment } = await setup();
    const installation = { id: deployment.installationId };
    await deliver(
      "pull_request",
      {
        action: "synchronize",
        number: 12,
        pull_request: {
          head: { sha: "c".repeat(40), ref: "feature" },
          base: { ref: "main" },
          merged: false,
          body: "x",
        },
        repository: { id: 77, full_name: "acme/knowledge" },
        installation,
      },
      { delivery: "pr-1" },
    );
    await deliver(
      "installation_repositories",
      {
        action: "added",
        installation,
        repositories_added: [{ id: 78, full_name: "acme/more" }],
        repositories_removed: [],
      },
      { delivery: "repos-1" },
    );
    await settle(deployment, "pr-1");
    await settle(deployment, "repos-1");
    const client = clientFor(deployment);
    const signals = await Promise.all(
      sentTo(fake, deployment).map((s) =>
        client.verifySignal(new Request(s.url, { method: "POST", body: s.body })),
      ),
    );
    const byDelivery = new Map(signals.map((s) => [s.delivery, s]));
    expect(byDelivery.get("pr-1")).toMatchObject({
      kind: "pull_request",
      action: "synchronize",
      pullRequest: 12,
      sha: "c".repeat(40),
      baseRef: "main",
    });
    expect(byDelivery.get("repos-1")).toMatchObject({
      kind: "installation_repositories",
      repositoriesAdded: [{ id: 78, name: "acme/more" }],
    });
  });

  it("relays a delivery once, however often GitHub sends it", async () => {
    const { fake, deployment } = await setup();
    const payload = pushPayload(deployment.installationId);
    expect(await (await deliver("push", payload, { delivery: "dup-1" })).json()).toMatchObject({
      duplicate: false,
    });
    expect(await (await deliver("push", payload, { delivery: "dup-1" })).json()).toMatchObject({
      duplicate: true,
    });
    await settle(deployment, "dup-1");
    await deliver("push", payload, { delivery: "dup-1" });
    await runDurableObjectAlarm(await objectOf(deployment.installationId));
    expect(sentTo(fake, deployment)).toHaveLength(1);
  });

  it("retries a failed delivery with backoff, then delivers", async () => {
    const { fake, deployment } = await setup();
    fake.signalStatuses.set(deployment.url, [503, 500]);
    await deliver("push", pushPayload(deployment.installationId), { delivery: "retry-1" });
    const before = Date.now();
    await settle(deployment, "retry-1", 1);
    const first = await signalRow(deployment, "retry-1");
    expect(first).toMatchObject({ status: "pending", attempts: 1 });
    expect(must(first).next_at).toBeGreaterThanOrEqual(before + signalBackoffMs(1));
    await runInDurableObject(await objectOf(deployment.installationId), (_i, state) => {
      state.storage.sql.exec("UPDATE signals SET next_at = 0 WHERE delivery = 'retry-1'");
    });
    await settle(deployment, "retry-1", 2);
    expect(await signalRow(deployment, "retry-1")).toMatchObject({
      status: "pending",
      attempts: 2,
    });
    await runInDurableObject(await objectOf(deployment.installationId), (_i, state) => {
      state.storage.sql.exec("UPDATE signals SET next_at = 0 WHERE delivery = 'retry-1'");
    });
    await settle(deployment, "retry-1", 3);
    expect(await signalRow(deployment, "retry-1")).toMatchObject({
      status: "delivered",
      attempts: 3,
    });
    expect(new Set(sentTo(fake, deployment).map((s) => decodeJwt(s.body).jti))).toEqual(
      new Set(["retry-1"]),
    );
  });

  it("gives up on a refused delivery and after the last attempt", async () => {
    const { fake, deployment } = await setup();
    fake.signalStatuses.set(deployment.url, [410, 503, 503]);
    await deliver("push", pushPayload(deployment.installationId), { delivery: "gone-1" });
    await settle(deployment, "gone-1");
    expect(await signalRow(deployment, "gone-1")).toMatchObject({ status: "failed", attempts: 1 });

    await deliver("push", pushPayload(deployment.installationId), { delivery: "last-1" });
    await settle(deployment, "last-1");
    expect(await signalRow(deployment, "last-1")).toMatchObject({ status: "pending", attempts: 1 });
    await runInDurableObject(await objectOf(deployment.installationId), (_i, state) => {
      state.storage.sql.exec(
        `UPDATE signals SET attempts = ${SIGNAL_MAX_ATTEMPTS - 1}, next_at = 0 WHERE delivery = 'last-1'`,
      );
    });
    await settle(deployment, "last-1", SIGNAL_MAX_ATTEMPTS);
    expect(await signalRow(deployment, "last-1")).toMatchObject({ status: "failed" });
  });

  it("backs off exponentially up to an hour", () => {
    expect([1, 2, 3, 12].map(signalBackoffMs)).toEqual([30_000, 60_000, 120_000, 3_600_000]);
  });

  it("lets the deployment refuse a signal replayed or meant for another deployment", async () => {
    const { fake, deployment } = await setup();
    await deliver("push", pushPayload(deployment.installationId), { delivery: "rp-1" });
    await settle(deployment, "rp-1");
    const sent = must(sentTo(fake, deployment)[0]);
    const client = clientFor(deployment);
    const request = () => new Request(sent.url, { method: "POST", body: sent.body });
    await client.verifySignal(request());
    await expect(client.verifySignal(request())).rejects.toMatchObject({ code: "replay" });
    const other = clientFor(deployment, { deploymentUrl: "https://other.example.com" });
    await expect(other.verifySignal(request())).rejects.toMatchObject({ code: "wrong_audience" });
    const tampered = sent.body.slice(0, -4) + (sent.body.endsWith("AAAA") ? "BBBB" : "AAAA");
    await expect(
      client.verifySignal(new Request(sent.url, { method: "POST", body: tampered })),
    ).rejects.toMatchObject({
      code: "bad_signature",
    });
  });
});

describe("discovery", () => {
  it("publishes Connect's metadata and the public half of its keys", async () => {
    installFakeGitHub();
    const metadata = await (await connectFetch(`${ISSUER}/.well-known/kiwi-connect`)).json();
    expect(metadata).toMatchObject({
      issuer: ISSUER,
      client_id: "Iv1.testclient",
      signal_path: "/connect/signal",
    });
    const jwks = (await (await connectFetch(`${ISSUER}/.well-known/jwks.json`)).json()) as {
      keys: Record<string, unknown>[];
    };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", use: "sig" });
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });

  it("answers unknown paths and wrong methods without detail", async () => {
    installFakeGitHub();
    expect((await connectFetch(`${ISSUER}/nope`)).status).toBe(404);
    expect((await connectFetch(`${ISSUER}/token`)).status).toBe(405);
  });
});
