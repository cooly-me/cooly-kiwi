import { describe, expect, it } from "vitest";
import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { VERIFY_TYP, answerVerification, generateDeploymentKey } from "../src/index.js";

const nonce = "n".repeat(43);

function challenge(body: unknown, method = "POST"): Request {
  return new Request("https://kiwi.example.com/connect/verify", {
    method,
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}

describe("answerVerification", () => {
  it("signs Connect's nonce and installation with the deployment's key", async () => {
    const key = await generateDeploymentKey();
    const response = await answerVerification(challenge({ nonce, installation_id: 7 }), {
      connectUrl: "https://connect.example.org",
      deploymentUrl: "https://kiwi.example.com",
      privateJwk: key.privateJwk,
      installationIds: [7],
    });
    expect(response.status).toBe(200);
    const jwt = await response.text();
    expect(decodeProtectedHeader(jwt)).toMatchObject({ kid: key.kid, typ: VERIFY_TYP });
    const { payload } = await jwtVerify(
      jwt,
      await importJWK({ kty: "EC", crv: "P-256", x: key.publicJwk.x, y: key.publicJwk.y }, "ES256"),
      {
        issuer: "https://kiwi.example.com",
        audience: "https://connect.example.org",
      },
    );
    expect(payload).toMatchObject({ nonce, installation_id: 7 });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(60);
  });

  it("answers only for installations it serves, and only a well-formed challenge", async () => {
    const key = await generateDeploymentKey();
    const options = {
      connectUrl: "https://connect.example.org",
      deploymentUrl: "https://kiwi.example.com",
      privateJwk: key.privateJwk,
      installationIds: [7],
    };
    expect(
      (await answerVerification(challenge({ nonce, installation_id: 8 }), options)).status,
    ).toBe(403);
    expect(
      (await answerVerification(challenge({ nonce: "short", installation_id: 7 }), options)).status,
    ).toBe(400);
    expect(
      (await answerVerification(challenge({ nonce, installation_id: 7, extra: 1 }), options))
        .status,
    ).toBe(400);
    expect((await answerVerification(challenge(null, "GET"), options)).status).toBe(405);
  });
});
