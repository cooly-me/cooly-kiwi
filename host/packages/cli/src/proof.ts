import {
  VERIFY_PATH,
  VERIFY_TYP,
  randomToken,
  verifyClaimsSchema,
  type PublicJwk,
} from "@kiwi/connect-client";
import { importJWK, jwtVerify } from "jose";
import type { Io } from "./io.js";

export interface ProofTarget {
  /** The deployment's origin. */
  readonly origin: string;
  /** Kiwi Connect's issuer, the audience of the proof. */
  readonly connectIssuer: string;
  readonly installationId: number;
  /** The key being registered. */
  readonly publicJwk: PublicJwk;
}

/**
 * Asks the deployment the question Connect asks at registration (`POST /connect/verify` with
 * a fresh nonce) and checks the answer is signed with the key being registered. `false`
 * while the deployment does not serve that key for that installation yet.
 */
export async function provesKey(io: Io, target: ProofTarget): Promise<boolean> {
  const nonce = randomToken(32);
  let response: Response;
  try {
    response = await io.fetch(`${target.origin}${VERIFY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce, installation_id: target.installationId }),
      redirect: "manual",
    });
  } catch {
    return false;
  }
  if (response.status !== 200) {
    return false;
  }
  try {
    const { kty, crv, x, y } = target.publicJwk;
    const key = await importJWK({ kty, crv, x, y }, "ES256");
    const { payload } = await jwtVerify((await response.text()).trim(), key, {
      issuer: target.origin,
      audience: target.connectIssuer,
      typ: VERIFY_TYP,
      algorithms: ["ES256"],
      currentDate: new Date(io.now()),
    });
    const claims = verifyClaimsSchema.safeParse(payload);
    return (
      claims.success &&
      claims.data.nonce === nonce &&
      claims.data.installation_id === target.installationId
    );
  } catch {
    return false;
  }
}

/** Polls {@link provesKey} until it holds or `timeoutMs` passes. */
export async function waitForProof(
  io: Io,
  target: ProofTarget,
  timeoutMs: number,
  intervalMs = 5_000,
): Promise<boolean> {
  const deadline = io.now() + timeoutMs;
  for (;;) {
    if (await provesKey(io, target)) {
      return true;
    }
    if (io.now() + intervalMs > deadline) {
      return false;
    }
    await io.sleep(intervalMs);
  }
}
