import { env } from "cloudflare:test";
import { vi } from "vitest";
import {
  ConnectForgeCredentials,
  MemoryReplayGuard,
  generateDeploymentKey,
  type Clock,
  type DeploymentKey,
  type Registration,
  utf8Bytes,
} from "@kiwi/connect-client";
import type { ConnectDO } from "../src/connect-do.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { FakeGitHub, type FakeUser } from "./fake-github.js";
import { countingRateLimits } from "./rate-limit.js";

export const ISSUER = "https://connect.test";

/**
 * A random installation id per test: every test file shares one runtime and its storage,
 * so tests must never meet on an installation.
 */
export function freshInstallationId(): number {
  return 1_000 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 1_000_000_000);
}

let callerIp = "198.51.100.1";

/** The environment the Worker runs with: the test bindings, with deterministic limiters. */
let workerEnv: Env = { ...env, ...countingRateLimits(env.TEST_RATE_LIMITS) };

/** A fresh documentation-range address, as if the next requests came from elsewhere. */
export function newCallerIp(): string {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint8Array(2));
  callerIp = `10.${a}.${b}.${1 + (a % 250)}`;
  return callerIp;
}

/**
 * Each test starts from its own address and fresh rate limiters, so no limit carries
 * across tests.
 */
export function installFakeGitHub(): FakeGitHub {
  newCallerIp();
  workerEnv = { ...env, ...countingRateLimits(env.TEST_RATE_LIMITS) };
  const fake = new FakeGitHub(
    env.TEST_APP_PUBLIC_KEY,
    env.GITHUB_CLIENT_ID,
    env.GITHUB_CLIENT_SECRET,
  );
  vi.spyOn(globalThis, "fetch").mockImplementation(fake.fetch);
  return fake;
}

/**
 * Calls the Worker under test the way a deployment or GitHub would. The handler is called
 * directly, as Cloudflare would call it, with the deterministic rate limiters in its
 * environment (test/rate-limit.ts); the Durable Objects are the runtime's own.
 */
export function connectFetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (!request.headers.has("cf-connecting-ip")) request.headers.set("cf-connecting-ip", callerIp);
  // A request made here has no `cf` properties; Connect reads none.
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], workerEnv);
}

export function user(id: number, login: string, verified = true): FakeUser {
  return { id, login, emails: [{ email: `${login}@example.com`, primary: true, verified }] };
}

export interface Deployment {
  installationId: number;
  url: string;
  key: DeploymentKey;
  registration: Registration;
}

export async function register(
  fake: FakeGitHub,
  options: {
    installationId: number;
    admin: FakeUser;
    url?: string;
    redirectUris?: string[];
    key?: DeploymentKey;
    /** `false` when the deployment at `url` should not be set up to answer for this key. */
    serve?: boolean;
  },
): Promise<{ response: Response; deployment: Deployment | null }> {
  const url = options.url ?? `https://kiwi-${options.installationId}.example.com`;
  const key = options.key ?? (await generateDeploymentKey());
  if (options.serve !== false) {
    // The deployment at `url` holds the key being registered and serves this installation.
    const origin = new URL(url).origin;
    const served = fake.deployments.get(origin)?.installationIds ?? [];
    fake.deployments.set(origin, { key, installationIds: [...served, options.installationId] });
  }
  const response = await connectFetch(`${ISSUER}/register`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${fake.issueToken(options.admin)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      installation_id: options.installationId,
      url,
      jwk: key.publicJwk,
      redirect_uris: options.redirectUris ?? [`${url}/oauth/callback`],
    }),
  });
  if (response.status !== 201) return { response, deployment: null };
  const registration = (await response.clone().json()) as Registration;
  return {
    response,
    deployment: { installationId: options.installationId, url, key, registration },
  };
}

/** A user-account installation with its owner, registered. */
export async function registeredDeployment(
  fake: FakeGitHub,
): Promise<Deployment & { owner: FakeUser }> {
  const installationId = freshInstallationId();
  const owner = user(installationId * 10, `owner${installationId}`);
  fake.addInstallation(installationId, { id: owner.id, login: owner.login, type: "User" });
  const { deployment } = await register(fake, { installationId, admin: owner });
  if (deployment === null) throw new Error("registration failed");
  return { ...deployment, owner };
}

export function clientFor(
  deployment: Deployment,
  overrides: {
    deploymentUrl?: string;
    clock?: Clock;
    privateJwk?: DeploymentKey["privateJwk"];
    installationId?: number;
  } = {},
): ConnectForgeCredentials {
  return new ConnectForgeCredentials({
    connectUrl: ISSUER,
    installationId: overrides.installationId ?? deployment.installationId,
    deploymentUrl: overrides.deploymentUrl ?? deployment.url,
    privateJwk: overrides.privateJwk ?? deployment.key.privateJwk,
    replayGuard: new MemoryReplayGuard(),
    fetch: connectFetch,
    ...(overrides.clock !== undefined ? { clock: overrides.clock } : {}),
  });
}

/** The value, or a failed test when there is none. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

/** The installation's object, found the way Connect names it. */
export async function installationStub(
  installationId: number,
): Promise<DurableObjectStub<ConnectDO>> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(env.DO_NAME_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, utf8Bytes(`installation:${installationId}`)),
  );
  const name = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return env.CONNECT.get(env.CONNECT.idFromName(name));
}

/**
 * Sends until refused with 429 and answers the statuses before the refusal. The test
 * limiters never roll their window over, so the refusal comes at request `limit + 1`;
 * sending stops one request past it.
 */
export async function untilLimited(limit: number, send: () => Promise<number>): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i <= limit + 1; i++) {
    const status = await send();
    if (status === 429) return statuses;
    statuses.push(status);
  }
  throw new Error(`no 429 within ${limit + 2} requests`);
}

export function expectLimitedAfter(statuses: number[], limit: number, expected: number): void {
  if (statuses.length !== limit) {
    throw new Error(`refused after ${statuses.length} requests, expected exactly ${limit}`);
  }
  if (!statuses.every((status) => status === expected)) {
    throw new Error(
      `expected every status before the refusal to be ${expected}: ${statuses.join(",")}`,
    );
  }
}
