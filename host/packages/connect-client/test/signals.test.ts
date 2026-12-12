import { describe, expect, it } from "vitest";
import {
  ConnectForgeCredentials,
  MemoryReplayGuard,
  SIGNAL_LIFETIME_SECONDS,
  SIGNAL_TYP,
  generateDeploymentKey,
  importSigningKey,
  signJwt,
  type ForgeSignal,
} from "../src/index.js";

const CONNECT = "https://connect.kiwi.dev";
const DEPLOYMENT = "https://kiwi.acme.dev";

const SIGNAL: ForgeSignal = {
  delivery: "delivery-1",
  kind: "push",
  action: null,
  installationId: 42,
  repository: { id: 1, name: "acme/kb" },
  ref: "refs/heads/main",
  sha: "1".repeat(40),
  before: "0".repeat(40),
  forced: false,
  pullRequest: null,
  baseRef: null,
  merged: null,
  repositoriesAdded: [],
  repositoriesRemoved: [],
};

/** Connect's JWKS (answering `jwks` while it is up) and a signal it signed. */
async function connect() {
  const key = await generateDeploymentKey();
  const state = { up: true, fetches: 0 };
  const fetch = async (input: Request | string | URL): Promise<Response> => {
    state.fetches += 1;
    const url = input instanceof Request ? input.url : String(input);
    if (!state.up) {
      throw new TypeError("fetch failed");
    }
    expect(url).toBe(`${CONNECT}/.well-known/jwks.json`);
    return Response.json({ keys: [key.publicJwk] });
  };
  const credentials = new ConnectForgeCredentials({
    connectUrl: CONNECT,
    installationId: 42,
    deploymentUrl: DEPLOYMENT,
    privateJwk: key.privateJwk,
    replayGuard: new MemoryReplayGuard(),
    fetch,
  });
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signJwt(await importSigningKey(key.privateJwk), SIGNAL_TYP, {
    iss: CONNECT,
    aud: DEPLOYMENT,
    iat: now,
    exp: now + SIGNAL_LIFETIME_SECONDS,
    jti: SIGNAL.delivery,
    signal: SIGNAL,
  });
  const request = () => new Request(`${DEPLOYMENT}/connect/signal`, { method: "POST", body: jwt });
  return { credentials, request, state };
}

describe("Connect signals", () => {
  it("are claimed only once their work started, so a redelivery after a failure is taken", async () => {
    const { credentials, request } = await connect();
    const failing = async () => {
      throw new Error("the job store is unavailable");
    };
    await expect(credentials.verifySignal(request(), failing)).rejects.toThrow(
      "the job store is unavailable",
    );
    const started: string[] = [];
    const start = async (signal: ForgeSignal) => {
      started.push(signal.delivery);
    };
    expect(await credentials.verifySignal(request(), start)).toMatchObject({ sha: SIGNAL.sha });
    expect(started).toEqual([SIGNAL.delivery]);
    await expect(credentials.verifySignal(request(), start)).rejects.toMatchObject({
      code: "replay",
    });
  });

  it("report Connect's keys out of reach as upstream, never as a bad signature", async () => {
    const { credentials, request, state } = await connect();
    state.up = false;
    await expect(credentials.verifySignal(request())).rejects.toMatchObject({ code: "upstream" });
    state.up = true;
    expect(await credentials.verifySignal(request())).toMatchObject({ kind: "push" });
  });
});
