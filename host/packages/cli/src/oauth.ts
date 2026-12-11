import { pkceChallenge, randomToken } from "@kiwi/connect-client";
import { z } from "zod";
import type { Io } from "./io.js";

/**
 * The CLI's OAuth client: the URL of its client metadata document (CIMD), which lists the
 * loopback redirect `http://127.0.0.1/callback` (any port, RFC 8252). A deployment lets it
 * sign an admin in once `principals.yaml` lists it with `admin: true`.
 */
export const CLI_CLIENT_ID = "https://kiwi.cooly.me/cli/client.json";

const metadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
});

const tokenSchema = z.object({ access_token: z.string().min(1) });

/** How long the person has to finish signing in. */
const SIGN_IN_MS = 5 * 60 * 1000;

export class SignInError extends Error {
  override readonly name = "SignInError";
}

/**
 * Signs the person in to the deployment with OAuth 2.1 (authorization code, PKCE, a loopback
 * redirect) and returns an access token for `<origin>/mcp` with `scope`. The token is used
 * for this command only and never stored.
 */
export async function signIn(
  io: Io,
  origin: string,
  scope: string,
  clientId: string = CLI_CLIENT_ID,
): Promise<string> {
  const response = await io.fetch(`${origin}/.well-known/oauth-authorization-server`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new SignInError(`${origin} publishes no OAuth metadata (${response.status})`);
  }
  const metadata = metadataSchema.safeParse(await response.json());
  if (!metadata.success) {
    throw new SignInError(`${origin}'s OAuth metadata has an unexpected shape`);
  }
  // The deployment is its own authorization server: its endpoints are on its origin (https,
  // or loopback http for a local one), never a page elsewhere the browser would be sent to.
  for (const endpoint of [metadata.data.authorization_endpoint, metadata.data.token_endpoint]) {
    if (new URL(endpoint).origin !== origin) {
      throw new SignInError(`${origin}'s OAuth metadata names an endpoint elsewhere: ${endpoint}`);
    }
  }
  const loopback = await io.listenLoopback();
  try {
    const redirectUri = `http://127.0.0.1:${loopback.port}/callback`;
    const verifier = randomToken(32);
    const state = randomToken(16);
    const resource = `${origin}/mcp`;
    const authorize = new URL(metadata.data.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope,
      state,
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: "S256",
      resource,
    }).toString();
    io.err(`Sign in to ${origin} in your browser: ${authorize.toString()}`);
    await io.openBrowser(authorize.toString());
    // A redirect that does not carry this sign-in's state (another tab, a stray request to
    // the port) is ignored: the sign-in waits on for its own until the time runs out.
    const deadline = io.now() + SIGN_IN_MS;
    let callback = await loopback.next(SIGN_IN_MS);
    while (callback.searchParams.get("state") !== state) {
      const left = deadline - io.now();
      if (left <= 0) {
        throw new SignInError("no sign-in arrived in time");
      }
      callback = await loopback.next(left);
    }
    const error = callback.searchParams.get("error");
    if (error !== null) {
      const description = callback.searchParams.get("error_description");
      throw new SignInError(`sign-in refused: ${error}${description ? ` (${description})` : ""}`);
    }
    const code = callback.searchParams.get("code");
    if (code === null) {
      throw new SignInError("the sign-in came back without a code");
    }
    const exchanged = await io.fetch(metadata.data.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }).toString(),
    });
    if (!exchanged.ok) {
      throw new SignInError(`${origin} refused the sign-in code (${exchanged.status})`);
    }
    const token = tokenSchema.safeParse(await exchanged.json());
    if (!token.success) {
      throw new SignInError(`${origin} answered the sign-in with an unexpected shape`);
    }
    return token.data.access_token;
  } finally {
    await loopback.close();
  }
}
