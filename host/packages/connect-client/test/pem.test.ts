import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { importRsaPrivateKey } from "../src/index.js";

describe("importRsaPrivateKey", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const data = new TextEncoder().encode("signed by the App");

  it.each([
    [
      "PKCS#1, as GitHub issues App keys",
      pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    ],
    ["PKCS#8", pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()],
  ])("imports %s for RS256", async (_name, pem) => {
    const key = await importRsaPrivateKey(pem);
    const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, data));
    expect(verify("sha256", data, pair.publicKey, signature)).toBe(true);
  });

  it("refuses something that is not a PEM key", async () => {
    await expect(importRsaPrivateKey("not a key")).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(
      importRsaPrivateKey("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----"),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });
});
