import { readBodyLimited, timingSafeEqual } from "./bytes.js";
import { ConnectError } from "./errors.js";
import {
  GITHUB_DOT_COM,
  authorizeUrl,
  createAppJwt,
  createInstallationToken,
  exchangeOAuthCode,
  readVerifiedUser,
  type GitHubEndpoints,
} from "./github.js";
import { importRsaPrivateKey } from "./pem.js";
import { narrowPermissions } from "./permissions.js";
import { pkceChallenge, signInSecrets } from "./protocol.js";
import {
  SIGNAL_KINDS,
  systemClock,
  tokenRequestSchema,
  type Clock,
  type Fetch,
  type ForgeCredentials,
  type ForgeSignal,
  type InstallationToken,
  type ReplayGuard,
  type SignInOptions,
  type SignInSession,
  type SignalStart,
  type SignInStart,
  type TokenRequest,
  type VerifiedIdentity,
} from "./types.js";
import {
  GITHUB_WEBHOOK_MAX_BYTES,
  deliveryIdSchema,
  signalFromWebhook,
  verifyGitHubWebhookSignature,
} from "./webhook.js";

const TOKEN_REUSE_MARGIN_MS = 5 * 60 * 1000;
/** How long a webhook delivery id is remembered against GitHub redeliveries. */
const DELIVERY_MEMORY_SECONDS = 7 * 24 * 3600;

export interface GitHubAppOptions {
  /** The App's client id (preferred by GitHub as the JWT issuer) or numeric App id. */
  appId: string;
  /** The App's private key as GitHub issues it (PKCS#1 PEM) or PKCS#8 PEM. */
  privateKeyPem: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  installationId: number;
  replayGuard: ReplayGuard;
  endpoints?: GitHubEndpoints;
  fetch?: Fetch;
  clock?: Clock;
}

/**
 * `ForgeCredentials` through a deployment's own GitHub App: the deployment holds the
 * App's private key, client secret and webhook secret, and Kiwi Connect is not involved.
 */
export class GitHubAppForgeCredentials implements ForgeCredentials {
  readonly kind = "github-app";
  private readonly fetch: Fetch;
  private readonly clock: Clock;
  private readonly endpoints: GitHubEndpoints;
  private privateKey: CryptoKey | null = null;
  private readonly tokens = new Map<string, InstallationToken>();

  constructor(private readonly options: GitHubAppOptions) {
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.clock = options.clock ?? systemClock;
    this.endpoints = options.endpoints ?? GITHUB_DOT_COM;
  }

  async installationToken(request: TokenRequest = {}): Promise<InstallationToken> {
    const parsed = tokenRequestSchema.safeParse(request);
    if (!parsed.success) throw new ConnectError("invalid_request", "the token request is invalid");
    const permissions = narrowPermissions(parsed.data.permissions);
    const cacheKey = JSON.stringify([parsed.data.repositories ?? null, permissions]);
    const cached = this.tokens.get(cacheKey);
    if (
      cached !== undefined &&
      Date.parse(cached.expiresAt) - TOKEN_REUSE_MARGIN_MS > this.clock.now()
    ) {
      return cached;
    }
    this.privateKey ??= await importRsaPrivateKey(this.options.privateKeyPem);
    const appJwt = await createAppJwt(this.options.appId, this.privateKey, this.clock);
    const token = await createInstallationToken(this.fetch, this.endpoints, appJwt, {
      installationId: this.options.installationId,
      repositories: parsed.data.repositories,
      permissions,
    });
    this.tokens.set(cacheKey, token);
    return token;
  }

  async verifySignal(request: Request, start?: SignalStart): Promise<ForgeSignal | null> {
    if (request.method !== "POST") throw new ConnectError("invalid_request", "a webhook is a POST");
    if (
      !(SIGNAL_KINDS as readonly string[]).includes(request.headers.get("x-github-event") ?? "")
    ) {
      await request.body?.cancel();
      return null;
    }
    const body = await readBodyLimited(request.body, GITHUB_WEBHOOK_MAX_BYTES);
    const valid = await verifyGitHubWebhookSignature(
      this.options.webhookSecret,
      body,
      request.headers.get("x-hub-signature-256"),
    );
    if (!valid) throw new ConnectError("bad_signature", "the webhook signature does not verify");
    const delivery = deliveryIdSchema.safeParse(request.headers.get("x-github-delivery"));
    const event = request.headers.get("x-github-event");
    if (!delivery.success || event === null) {
      throw new ConnectError("invalid_request", "the webhook has no event or delivery id");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw new ConnectError("invalid_request", "the webhook body is not JSON");
    }
    const signal = signalFromWebhook(event, delivery.data, payload);
    if (signal === null || signal.installationId !== this.options.installationId) return null;
    // Claimed only once its work is started, so GitHub's redelivery of a webhook the
    // deployment failed to take is accepted.
    await start?.(signal);
    const expires = Math.floor(this.clock.now() / 1000) + DELIVERY_MEMORY_SECONDS;
    if (!(await this.options.replayGuard.claim(`signal:${delivery.data}`, expires))) {
      throw new ConnectError("replay", "the delivery was already received");
    }
    return signal;
  }

  async beginSignIn(redirectUri: string, options: SignInOptions = {}): Promise<SignInStart> {
    const { state, verifier } = signInSecrets(options);
    const url = authorizeUrl(this.endpoints, {
      clientId: this.options.clientId,
      redirectUri,
      state,
      codeChallenge: await pkceChallenge(verifier),
    });
    return { url, session: { state, verifier, redirectUri } };
  }

  async completeSignIn(
    callbackUrl: string | URL,
    session: SignInSession,
  ): Promise<VerifiedIdentity> {
    const params = new URL(callbackUrl).searchParams;
    if (!timingSafeEqual(params.get("state") ?? "", session.state)) {
      throw new ConnectError("sign_in_failed", "the sign-in state does not match");
    }
    const error = params.get("error");
    if (error !== null)
      throw new ConnectError("sign_in_failed", `sign-in ended (${error.slice(0, 64)})`);
    const code = params.get("code");
    if (code === null || code.length === 0 || code.length > 512) {
      throw new ConnectError("sign_in_failed", "the callback has no code");
    }
    const userToken = await exchangeOAuthCode(this.fetch, this.endpoints, {
      clientId: this.options.clientId,
      clientSecret: this.options.clientSecret,
      code,
      redirectUri: session.redirectUri,
      codeVerifier: session.verifier,
    });
    // Read once and never kept; the token expires on its own. It is not revoked: revoking
    // the person's last token of the App ends their authorization, and GitHub would ask
    // them to authorize the App again on every sign-in.
    return readVerifiedUser(this.fetch, this.endpoints, userToken);
  }
}
