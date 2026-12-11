import { SELF, env } from "cloudflare:test";
import { vi } from "vitest";
import {
  ConnectForgeCredentials,
  MemoryReplayGuard,
  generateDeploymentKey,
  type Clock,
  type DeploymentKey,
  type Registration,
} from "@kiwi/connect-client";
import { FakeGitHub, type FakeUser } from "./fake-github.js";

export const ISSUER = "https://connect.test";

/**
 * A random installation id per test: every test file shares one runtime and its storage,
 * so tests must never meet on an installation.
 */
export function freshInstallationId(): number {
  return 1_000 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 1_000_000_000);
}

export function installFakeGitHub(): FakeGitHub {
  const fake = new FakeGitHub(
    env.TEST_APP_PUBLIC_KEY,
    env.GITHUB_CLIENT_ID,
    env.GITHUB_CLIENT_SECRET,
  );
  vi.spyOn(globalThis, "fetch").mockImplementation(fake.fetch);
  return fake;
}

/** Calls the Worker under test the way a deployment or GitHub would. */
export function connectFetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  return SELF.fetch(new Request(input, init));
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
  },
): Promise<{ response: Response; deployment: Deployment | null }> {
  const url = options.url ?? `https://kiwi-${options.installationId}.example.com`;
  const key = options.key ?? (await generateDeploymentKey());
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
  } = {},
): ConnectForgeCredentials {
  return new ConnectForgeCredentials({
    connectUrl: ISSUER,
    installationId: deployment.installationId,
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
