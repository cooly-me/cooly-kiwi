# @kiwi/connect-client

`@kiwi/connect-client` gives a Kiwi deployment and the operator CLI (`cooly-kiwi`) their side of GitHub. It
has two implementations of the `ForgeCredentials` port (see
[docs/design.md](../../../docs/design.md#ports-and-adapters)): installation tokens, verified forge
signals and sign-in through GitHub. It runs on Workers and on Node 22, using WebCrypto only.

```ts
interface ForgeCredentials {
  readonly kind: "connect" | "github-app";
  installationToken(request?: { repositories?: string[]; permissions?: Permissions }): Promise<InstallationToken>;
  verifySignal(request: Request, start?: (signal: ForgeSignal) => Promise<void>): Promise<ForgeSignal | null>; // null: a verified event Kiwi does not use
  beginSignIn(redirectUri: string, options?: { state?: string; verifier?: string }): Promise<{ url: string; session: SignInSession }>;
  completeSignIn(callbackUrl: string | URL, session: SignInSession): Promise<VerifiedIdentity>;
}
```

- `ConnectForgeCredentials` works through [Kiwi Connect](../../../apps/connect). It needs
  `connectUrl`, `installationId`, `deploymentUrl` (the registered origin), `privateJwk` (the
  deployment's key) and `replayGuard`. It also has `audit()`, which reads every mint and every
  registration change.
- `GitHubAppForgeCredentials` works through the deployment's own GitHub App, with no Connect.
  It needs `appId`, `privateKeyPem` (PKCS#1 as GitHub issues it, or PKCS#8), `clientId`,
  `clientSecret`, `webhookSecret`, `installationId` and `replayGuard`.

Both refuse a signal they have seen before, and `ConnectForgeCredentials` an identity assertion
too, through the `ReplayGuard` they are given. A signal is marked seen only after `start` (the
work it asks for, made durable; idempotent per delivery) resolves, so a delivery whose work
failed is taken when it is delivered again. Connect's keys out of reach are an `upstream`
error, never a bad signature. `MemoryReplayGuard` serves a single process. A deployment spread over many isolates backs
the guard with its coordinator.

**Signals and sign-in.**

- Serve `POST /connect/signal` (`SIGNAL_PATH`) and pass the request to `verifySignal`, with the
  function that starts its work; answer `upstream` as retryable (503).
- Keep the `session` from `beginSignIn` in the person's session, for example an encrypted
  `HttpOnly` cookie. Then pass it, with the URL the person returns to, to `completeSignIn`.
  A caller whose OAuth library already binds a random `state` to the browser passes that
  `state`, and a PKCE `verifier` it keeps, to `beginSignIn` instead of storing the session.
- Every failure is a `ConnectError` with a stable `code`.

**Registration (the CLI).**

- First `generateDeploymentKey()`, store the private JWK as the deployment's secret, and make
  sure the deployment answers `POST /connect/verify` (`VERIFY_PATH`) with
  `answerVerification(request, { connectUrl, deploymentUrl, privateJwk, installationIds })`.
  Connect calls it during registration to check that the origin holds the key.
- Then `connectDeployment({ connectUrl, installationId, deploymentUrl, redirectUris, key,
  onUserCode })` runs GitHub's device flow (`onUserCode` shows the person the code to enter)
  and registers with Connect. It returns the registration.
- Lower-level building blocks are exported too: `generateDeploymentKey`, `startDeviceFlow`,
  `pollDeviceFlow`, `registerDeployment` and `fetchConnectMetadata`.

**Shared with Connect.** The wire schemas and `typ` values are in `protocol.ts`. The webhook
signature check and the payload-to-signal reduction are in `webhook.ts`. The GitHub REST calls
are exported as `github`. Connect imports them, so the two sides cannot drift.
