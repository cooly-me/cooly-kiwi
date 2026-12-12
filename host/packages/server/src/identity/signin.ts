import {
  ConnectForgeCredentials,
  GitHubAppForgeCredentials,
  pkceChallenge,
  sha256Base64Url,
  type ForgeCredentials,
  type ReplayGuard,
} from "@kiwi/connect-client";
import type { Clock, CorpusClient, Secrets } from "@kiwi/ports";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { z } from "zod";
import { FORGE_SECRETS, type DeploymentConfig } from "../config.js";
import type { OidcSettings } from "../settings.js";
import type { UpstreamIdentity } from "./caller.js";

/** What a sign-in keeps between sending a person upstream and their return. */
export interface SignInSecrets {
  /** The OAuth library's browser-bound transaction handle, sent upstream as `state`. */
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
}

/** An upstream identity provider: GitHub (through the forge) or an OIDC provider. */
export interface SignInProvider {
  readonly name: "github" | "oidc";
  /** The URL to send the person to. */
  begin(secrets: SignInSecrets): Promise<string>;
  /** Verifies the callback and returns who signed in; throws {@link SignInFailed}. */
  complete(callbackUrl: string, secrets: SignInSecrets): Promise<UpstreamIdentity>;
}

export class SignInFailed extends Error {
  override readonly name = "SignInFailed";
}

/**
 * A replay guard on the corpus coordinator: a signal delivery or an assertion id is accepted
 * once across every isolate and process.
 */
export class CoordinatorReplayGuard implements ReplayGuard {
  constructor(readonly coordinator: CorpusClient) {}

  claim(id: string, expiresAtSeconds: number): Promise<boolean> {
    return this.coordinator.claim(`replay:${id}`, expiresAtSeconds * 1000);
  }
}

/** The forge credentials the configuration names, or `null` without a forge. */
export async function forgeCredentials(
  config: DeploymentConfig,
  secrets: Secrets,
  replayGuard: ReplayGuard,
  fetch: typeof globalThis.fetch,
  clock: Clock,
): Promise<ForgeCredentials | null> {
  const forge = config.forge;
  switch (forge.kind) {
    case "none":
      return null;
    case "connect": {
      const key = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(await secrets.require(FORGE_SECRETS.connectKey)));
      return new ConnectForgeCredentials({
        connectUrl: forge.connectUrl,
        installationId: forge.installationId,
        deploymentUrl: config.origin,
        privateJwk: key,
        replayGuard,
        fetch,
        clock,
      });
    }
    case "github-app":
      return new GitHubAppForgeCredentials({
        appId: forge.appId,
        clientId: forge.clientId,
        privateKeyPem: await secrets.require(FORGE_SECRETS.appKey),
        clientSecret: await secrets.require(FORGE_SECRETS.clientSecret),
        webhookSecret: await secrets.require(FORGE_SECRETS.webhookSecret),
        installationId: forge.installationId,
        replayGuard,
        fetch,
        clock,
      });
  }
}

/** GitHub sign-in through the forge (Kiwi Connect, or the deployment's own App). */
export class ForgeSignIn implements SignInProvider {
  readonly name = "github";

  constructor(readonly forge: ForgeCredentials) {}

  async begin(secrets: SignInSecrets): Promise<string> {
    const start = await this.forge.beginSignIn(secrets.redirectUri, {
      state: secrets.state,
      verifier: secrets.verifier,
    });
    return start.url;
  }

  async complete(callbackUrl: string, secrets: SignInSecrets): Promise<UpstreamIdentity> {
    try {
      const identity = await this.forge.completeSignIn(callbackUrl, secrets);
      return {
        provider: "github",
        subject: String(identity.githubId),
        email: identity.email.toLowerCase(),
      };
    } catch (error) {
      throw new SignInFailed(error instanceof Error ? error.message : "GitHub sign-in failed");
    }
  }
}

const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  jwks_uri: z.url(),
});

const tokenResponseSchema = z.object({ id_token: z.string().min(1) });

const OIDC_MAX_BYTES = 256 * 1024;

/**
 * Sign-in with any OpenID Connect provider (`[signin.oidc]` in kiwi.toml): the
 * authorization code flow with PKCE and a nonce, the ID token verified against the
 * provider's keys, the person matched by a verified e-mail address.
 */
export class OidcSignIn implements SignInProvider {
  readonly name = "oidc";

  constructor(
    readonly settings: OidcSettings,
    readonly clientSecret: string | null,
    readonly fetch: typeof globalThis.fetch,
    readonly clock: Clock,
  ) {}

  async #json(url: string, init?: RequestInit): Promise<unknown> {
    const response = await this.fetch(url, { ...init, redirect: "manual" });
    const text = await response.text();
    if (!response.ok || text.length > OIDC_MAX_BYTES) {
      throw new SignInFailed(`the identity provider answered ${response.status}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new SignInFailed("the identity provider answered with something other than JSON");
    }
  }

  async #discover(): Promise<z.infer<typeof discoverySchema>> {
    const parsed = discoverySchema.safeParse(
      await this.#json(`${this.settings.issuer}/.well-known/openid-configuration`),
    );
    if (!parsed.success || parsed.data.issuer.replace(/\/$/, "") !== this.settings.issuer) {
      throw new SignInFailed("the identity provider's metadata names another issuer");
    }
    return parsed.data;
  }

  async begin(secrets: SignInSecrets): Promise<string> {
    const metadata = await this.#discover();
    const url = new URL(metadata.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.settings.clientId);
    url.searchParams.set("redirect_uri", secrets.redirectUri);
    url.searchParams.set("scope", this.settings.scopes.join(" "));
    url.searchParams.set("state", secrets.state);
    url.searchParams.set("nonce", await nonceOf(secrets.verifier));
    url.searchParams.set("code_challenge", await pkceChallenge(secrets.verifier));
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  async complete(callbackUrl: string, secrets: SignInSecrets): Promise<UpstreamIdentity> {
    const params = new URL(callbackUrl).searchParams;
    if (params.get("state") !== secrets.state) {
      throw new SignInFailed("the sign-in state does not match");
    }
    const code = params.get("code");
    if (params.get("error") !== null || code === null || code.length > 2048) {
      throw new SignInFailed("the identity provider did not sign the person in");
    }
    const metadata = await this.#discover();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: secrets.redirectUri,
      client_id: this.settings.clientId,
      code_verifier: secrets.verifier,
      ...(this.clientSecret === null ? {} : { client_secret: this.clientSecret }),
    });
    const tokens = tokenResponseSchema.safeParse(
      await this.#json(metadata.token_endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body,
      }),
    );
    if (!tokens.success) {
      throw new SignInFailed("the identity provider returned no ID token");
    }
    const jwks = (await this.#json(metadata.jwks_uri)) as JSONWebKeySet;
    let claims: Record<string, unknown>;
    try {
      const verified = await jwtVerify(tokens.data.id_token, createLocalJWKSet(jwks), {
        issuer: metadata.issuer,
        audience: this.settings.clientId,
        currentDate: new Date(this.clock.now()),
      });
      claims = verified.payload;
    } catch {
      throw new SignInFailed("the ID token does not verify");
    }
    if (claims.nonce !== (await nonceOf(secrets.verifier)) || typeof claims.sub !== "string") {
      throw new SignInFailed("the ID token belongs to another sign-in");
    }
    const email =
      claims.email_verified === true && typeof claims.email === "string"
        ? claims.email.toLowerCase()
        : null;
    return { provider: "oidc", subject: claims.sub, email };
  }
}

/** The OIDC nonce of a sign-in: only the holder of its PKCE verifier can produce it. */
function nonceOf(verifier: string): Promise<string> {
  return sha256Base64Url(`nonce.${verifier}`);
}
