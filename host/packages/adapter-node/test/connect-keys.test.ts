import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERIFY_TYP, generateDeploymentKey, randomToken } from "@kiwi/connect-client";
import { uniqueName } from "@kiwi/ports/testing";
import { fakeComponents } from "@kiwi/server/testing";
import { importJWK, jwtVerify } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { KiwiNode } from "../src/index.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-keys-"));
const stops: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const stop of stops) await stop();
  rmSync(root, { recursive: true, force: true });
});

const ORIGIN = "https://kiwi.example.com";
const CONNECT = "https://connect.example";

async function deployment(): Promise<{ node: KiwiNode; secrets: string }> {
  const corpus = uniqueName("corpus");
  const dataDir = mkdtempSync(join(root, "data-"));
  const secrets = join(dataDir, "secrets");
  mkdirSync(secrets, { recursive: true });
  const node = await KiwiNode.create({
    env: {
      KIWI_ORIGIN: ORIGIN,
      KIWI_CORPUS_NAME: corpus,
      KIWI_FORGE: "connect",
      KIWI_CONNECT_URL: CONNECT,
      KIWI_INSTALLATION_ID: "42",
    },
    dataDir,
    components: fakeComponents(corpus),
    fetch: async () => new Response(null, { status: 404 }),
  });
  stops.push(() => node.stop());
  return { node, secrets };
}

/** Whether `/connect/verify` answers with a proof signed by `key`. */
async function provenWith(node: KiwiNode, key: Awaited<ReturnType<typeof generateDeploymentKey>>) {
  const answer = await node.fetch(
    new Request(`${ORIGIN}/connect/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomToken(32), installation_id: 42 }),
    }),
  );
  expect(answer.status).toBe(200);
  const { kty, crv, x, y } = key.publicJwk;
  try {
    await jwtVerify(await answer.text(), await importJWK({ kty, crv, x, y }, "ES256"), {
      issuer: ORIGIN,
      audience: CONNECT,
      typ: VERIFY_TYP,
    });
    return true;
  } catch {
    return false;
  }
}

describe("the Connect keys of a Node deployment", () => {
  it("proves the key being registered while it is set, the registered one otherwise", async () => {
    const { node, secrets } = await deployment();
    const current = await generateDeploymentKey();
    const next = await generateDeploymentKey();
    writeFileSync(join(secrets, "KIWI_CONNECT_KEY"), JSON.stringify(current.privateJwk));
    expect(await provenWith(node, current)).toBe(true);
    // kiwi connect writes the next key; the running process serves it without a restart.
    writeFileSync(join(secrets, "KIWI_CONNECT_KEY_NEXT"), JSON.stringify(next.privateJwk));
    expect(await provenWith(node, next)).toBe(true);
    expect(await provenWith(node, current)).toBe(false);
    // Promoted: a NEXT left equal to the registered key is no registration under way.
    writeFileSync(
      join(secrets, "KIWI_CONNECT_KEY"),
      `${JSON.stringify(next.privateJwk, null, 2)}\n`,
    );
    expect(await provenWith(node, next)).toBe(true);
  });
});
