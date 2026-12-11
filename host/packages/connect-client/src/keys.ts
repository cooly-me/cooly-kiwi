import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
  SignJWT,
  type JWK,
} from "jose";
import { ConnectError } from "./errors.js";
import { publicJwkSchema, type PublicJwk } from "./protocol.js";

export interface DeploymentKey {
  /** Kept by the deployment as a secret; never sent anywhere. */
  privateJwk: JWK;
  /** Registered with Connect. */
  publicJwk: PublicJwk;
  /** The RFC 7638 thumbprint of the public key, used as `kid`. */
  kid: string;
}

export function jwkThumbprint(jwk: PublicJwk): Promise<string> {
  return calculateJwkThumbprint({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, "sha256");
}

/** A new ES256 key pair for a deployment. */
export async function generateDeploymentKey(): Promise<DeploymentKey> {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = await exportJWK(pair.privateKey);
  const exported = await exportJWK(pair.publicKey);
  const publicJwk = publicJwkSchema.parse({
    kty: exported.kty,
    crv: exported.crv,
    x: exported.x,
    y: exported.y,
  });
  const kid = await jwkThumbprint(publicJwk);
  return {
    privateJwk: { ...privateJwk, kid, alg: "ES256" },
    publicJwk: { ...publicJwk, kid, alg: "ES256", use: "sig" },
    kid,
  };
}

/** The public half of a private ES256 JWK. */
export function publicOf(privateJwk: JWK): PublicJwk {
  const parsed = publicJwkSchema.safeParse({
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  });
  if (!parsed.success) throw new ConnectError("invalid_request", "the key is not an ES256 JWK");
  return parsed.data;
}

export interface SigningKey {
  key: CryptoKey;
  kid: string;
}

export async function importSigningKey(privateJwk: JWK): Promise<SigningKey> {
  if (typeof privateJwk.d !== "string") {
    throw new ConnectError("invalid_request", "the signing key has no private part");
  }
  const kid = await jwkThumbprint(publicOf(privateJwk));
  const key = await importJWK({ ...privateJwk, alg: "ES256" }, "ES256");
  if (!(key instanceof CryptoKey)) {
    throw new ConnectError("invalid_request", "the signing key is not an ES256 key");
  }
  return { key, kid };
}

/** Signs claims as a compact ES256 JWS with the given `typ`. */
export function signJwt(
  signer: SigningKey,
  typ: string,
  claims: Record<string, unknown>,
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256", kid: signer.kid, typ })
    .sign(signer.key);
}
