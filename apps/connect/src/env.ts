import { z } from "zod";
import type { JWK } from "jose";
import {
  ConnectError,
  importRsaPrivateKey,
  importSigningKey,
  publicOf,
  type PublicJwk,
  type SigningKey,
} from "@kiwi/connect-client";
import type { ConnectDO } from "./connect-do.js";

/** The Worker's bindings, variables and secrets (README lists how each is created). */
export interface Env {
  CONNECT: DurableObjectNamespace<ConnectDO>;
  /** Every request but webhooks and discovery, per client IP. */
  RL_IP: RateLimit;
  /** Refusals an unauthenticated caller provokes, per client IP. */
  RL_AUTH_FAIL: RateLimit;
  /** Sign-ins started, per client IP. */
  RL_LOGIN: RateLimit;
  /** Registrations, per verified GitHub user. */
  RL_REGISTER: RateLimit;
  /** Connect's own https origin: the issuer of everything it signs. */
  CONNECT_ISSUER: string;
  /** The GitHub App's client id (also the App JWT issuer, as GitHub recommends). */
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** The App's private key as GitHub issues it (PKCS#1 PEM). */
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  /** JSON array of ES256 private JWKs; the first signs, all are published. */
  CONNECT_SIGNING_KEYS: string;
  /** Keys the HMAC that turns an installation id into an opaque Durable Object name. */
  DO_NAME_KEY: string;
}

const secret = z.string().min(1);

const configSchema = z.object({
  CONNECT_ISSUER: z
    .string()
    .url()
    .refine((value) => new URL(value).protocol === "https:" && new URL(value).origin === value, {
      message: "CONNECT_ISSUER must be an https origin",
    }),
  GITHUB_CLIENT_ID: secret,
  GITHUB_CLIENT_SECRET: secret,
  GITHUB_APP_PRIVATE_KEY: secret,
  GITHUB_WEBHOOK_SECRET: z.string().min(20),
  CONNECT_SIGNING_KEYS: secret,
  DO_NAME_KEY: z.string().min(32),
});

export type Config = z.infer<typeof configSchema>;

/** Reads the configuration, failing with the names of what is missing, never their values. */
export function readConfig(env: Env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new ConnectError("misconfigured", `Connect is misconfigured: ${names.join(", ")}`);
  }
  return parsed.data;
}

const privateJwkSchema = z
  .object({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: z.string(),
    y: z.string(),
    d: z.string(),
  })
  .passthrough();

const signingKeysSchema = z.array(privateJwkSchema).min(1).max(5);

export interface ConnectKeyring {
  signer: SigningKey;
  /** Every key's public half with its `kid`, as published in the JWKS. */
  published: (PublicJwk & { kid: string; alg: "ES256"; use: "sig" })[];
}

export async function loadKeyring(config: Config): Promise<ConnectKeyring> {
  let raw: unknown;
  try {
    raw = JSON.parse(config.CONNECT_SIGNING_KEYS);
  } catch {
    throw new ConnectError("misconfigured", "CONNECT_SIGNING_KEYS is not JSON");
  }
  const parsed = signingKeysSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConnectError("misconfigured", "CONNECT_SIGNING_KEYS is not a list of ES256 keys");
  }
  const keys: JWK[] = parsed.data;
  let signers: SigningKey[];
  try {
    signers = await Promise.all(keys.map((jwk) => importSigningKey(jwk)));
  } catch {
    throw new ConnectError(
      "misconfigured",
      "CONNECT_SIGNING_KEYS holds a key that cannot be imported",
    );
  }
  const published = keys.map((jwk, i) => ({
    ...publicOf(jwk),
    kid: signers[i]?.kid ?? "",
    alg: "ES256" as const,
    use: "sig" as const,
  }));
  const signer = signers[0];
  if (signer === undefined) throw new ConnectError("misconfigured", "no signing key");
  return { signer, published };
}

export async function loadAppKey(config: Config): Promise<CryptoKey> {
  try {
    return await importRsaPrivateKey(config.GITHUB_APP_PRIVATE_KEY);
  } catch {
    throw new ConnectError("misconfigured", "GITHUB_APP_PRIVATE_KEY is not an RSA private key");
  }
}
