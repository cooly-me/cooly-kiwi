# Kiwi Connect

Kiwi Connect is the small service the Kiwi project runs so that self-hosted deployments can use
one shared GitHub App (see [docs/design.md](../../docs/design.md#github-and-kiwi-connect)). It is one Cloudflare Worker and one SQLite Durable Object class, `ConnectDO`, with one
object per App installation. The object's name is an HMAC of the installation id, so names are
opaque. Connect does three things for the deployment registered on an installation:

- **Signal relay.** It verifies each GitHub webhook and forwards a minimal signed signal: the
  event and its action, the installation, the repository's id and name, refs and shas, the
  pull request's number, base branch and merge state, and the repositories an installation
  gained or lost. It never forwards content, commit messages or
  authors. Delivery is retried with backoff and happens once per GitHub delivery id.
- **Installation tokens.** It mints one-hour installation tokens for the deployment's signed
  requests, narrowed to the repositories and permissions asked for. Each mint is recorded.
- **Sign-in.** It runs GitHub's user-to-server code exchange, which needs the App's client
  secret, so the secret stays in Connect. It then sends the person back to the deployment with
  a signed identity assertion.

Deployments register without a web page. The operator CLI's `kiwi connect` uses GitHub's device flow to prove
that the person administers the installation. The deployment side of every exchange is
[`@kiwi/connect-client`](../../host/packages/connect-client).

## Endpoints

Every error is JSON, `{ "error": <code>, "message": <text> }`. The codes are `invalid_request`
(400), `bad_signature`, `expired`, `replay`, `wrong_audience` and `unknown_key` (401),
`forbidden` (403), `not_registered` (404), `rate_limited` (429, with `retry-after`),
`misconfigured` (500) and `upstream` (502).

| Endpoint | Caller | Contract |
| --- | --- | --- |
| `POST /webhook` | GitHub | Reads `X-GitHub-Event` first. Events other than `push`, `pull_request`, `installation` and `installation_repositories` get `202 {relayed: false}` and their body is never read. A relayed event's body must be at most 1 MiB; a larger one gets 413 unread (see below). Checks `X-Hub-Signature-256` (HMAC-SHA256, constant-time), then queues the signal for the installation's deployment, once per `X-GitHub-Delivery`. Answers `202 {relayed, duplicate}`. |
| `POST /register` | the CLI | `Authorization: Bearer <GitHub user token from the device flow>`. Body: `{installation_id, url, jwk, redirect_uris}`. Answers `201` with the registration. |
| `POST /token` | a deployment | The body is a signed request (`application/jwt`, below) with `htu: "/token"` and optional `repositories` and `permissions`. Answers `{token, expires_at, permissions, repositories}`. |
| `POST /audit` | a deployment | A signed request with `htu: "/audit"` and optional `after` and `limit` (at most 100). Answers `{entries, next}`: every mint and every registration change, oldest first. |
| `GET /login` | a person's browser | `installation_id`, `redirect_uri` (exactly as registered), `state`, `code_challenge` and `code_challenge_method=S256`. Redirects to GitHub. Every refusal is answered on the spot and never redirected. |
| `GET /callback` | GitHub | Redirects to the deployment's registered `redirect_uri` with `state` and `assertion`, or with `state` and `error`. An unknown, expired or already used sign-in is answered with 400 and is never redirected. |
| `GET /.well-known/jwks.json` | anyone | Connect's public ES256 keys. |
| `GET /.well-known/kiwi-connect` | anyone | `issuer`, `client_id`, the endpoints, `signal_path`, `verify_path`, `permissions` (what the App must be created with) and `token_permissions` (what tokens carry at most). |

**A signed request** is a compact JWS (ES256) made with the deployment's registered key.

- Header: `kid`, the RFC 7638 thumbprint of the registered key, and `typ: kiwi-request+jwt`.
- Claims: `iss` (the deployment's origin), `aud` (Connect's issuer), `iat`, `exp`, `jti` and
  `installation_id`, plus `htu`, which binds the request to one endpoint.
- `exp - iat` is at most 60 s, and 30 s of clock skew is allowed.
- Each `jti` is accepted once. The object stores it until the request would have expired.

**A signal** is delivered as `POST <deployment origin>/connect/signal` with
`Content-Type: application/jwt`.

- Header: `typ: kiwi-signal+jwt`.
- Claims: `iss` (Connect), `aud` (the deployment's origin), `jti` (the GitHub delivery id),
  `iat`, `exp` (5 minutes) and `signal`, with the fields `delivery`, `kind`, `action`,
  `installationId`, `repository {id, name}`, `ref`, `sha`, `before`, `forced`, `pullRequest`,
  `baseRef`, `merged`, `repositoriesAdded` and `repositoriesRemoved`.
- Any 2xx answer counts as delivered. A 4xx answer other than 408, 425 or 429 is final.
- Any other answer is retried after 30 s, with the delay doubling up to one hour, 12 attempts
  in all. The deployment's reconcile tick covers a signal that was never delivered.

**An identity assertion** is a compact JWS (ES256) with `typ: kiwi-identity+jwt`.

- Claims: `iss` (Connect), `aud` (the deployment's origin), `installation_id`, `sub` (the
  GitHub numeric user id), `login`, `email` (the verified primary email), `email_verified:
  true`, `iat`, `exp` (5 minutes), `jti` and `nonce`. The client refuses an assertion for
  another installation.
- `nonce` is `base64url(SHA-256(state + "." + code_challenge))`. It binds the assertion to the
  deployment's state and to the PKCE verifier, which only the person's session holds. A stolen
  callback URL is useless without that session.
- Connect also uses PKCE of its own with GitHub. It reads the identity with the GitHub user
  token and never stores it. With the App's "Expire user authorization tokens" setting on
  (it is for Cooly Kiwi, and an App that runs Connect keeps it on), the token expires on its
  own after eight hours; without it, it lasts until the person revokes the App. It is not
  revoked here:
  revoking a person's last token of the App ends their authorization, and GitHub would ask
  them to authorize the App on every sign-in. A registration's device-flow token is revoked
  once the registration is checked.

**Registration** checks the following, in this order, before it writes:

- In the Worker, before any installation's object is reached: the GitHub token was issued to
  this App (`POST /applications/{client_id}/token`).
- The installation exists and is not suspended.
- The token's user administers the installation: either the user is the installation's own
  account, or the user is an active `admin` of its organisation
  (`GET /user/memberships/orgs/{org}`, which needs the App's Members read permission; a 403
  there answers `misconfigured`, never "not an owner").
- **The deployment holds the key.** Connect posts `{nonce, installation_id}` to
  `<origin>/connect/verify` (redirects are not followed, 10 s timeout, 8 KiB answer). The
  deployment answers with a JWS (`typ: kiwi-verify+jwt`, at most 60 s) of the same nonce and
  installation, signed with the key being registered. A deployment answers only for
  installations it serves (`answerVerification` in the client). So nobody can register
  someone else's site, nor a site for an installation it does not serve.

`url` must be an `https` origin on a DNS name and the default port, with no trailing dot.
Every redirect URI must be an `https` URL on that origin, with no fragment. Each registration
or re-registration is recorded in the audit with the previous URL and key. Re-registering
needs the same proof, and it retires the previous key at once. Connect revokes the CLI's
GitHub token after use. An installation's tables are created only when a deployment is
registered: a request naming an installation nobody registered stores nothing.

**Rate limits** count only what they should:

| Limit | Key | Where |
| --- | --- | --- |
| 300 requests a minute (`RL_IP`) | client IP | every endpoint but `/webhook` and `/.well-known/*`, before routing |
| 30 refusals a minute (`RL_AUTH_FAIL`) | client IP | each refusal of a signed request or a sign-in callback an unauthenticated caller provokes (bad signature, unknown key, replay, unknown installation, unknown sign-in…) |
| 30 sign-ins a minute (`RL_LOGIN`) | client IP | `/login`; nobody can lock an installation's people out |
| 5 registrations a minute (`RL_REGISTER`) | verified GitHub user | `/register`, after the token is verified |
| 60 tokens and 60 audit reads a minute | installation | in the object, after the request's signature, key and `jti` are verified |

The first four are Workers Rate Limiting bindings (approximate, per Cloudflare location). The
installation buckets are fixed windows in the object's memory. An unauthenticated request
never spends an installation's bucket.

**Webhook size.** GitHub sends payloads of up to 25 MB, but Connect reads at most 1 MiB before
it can verify a signature. Pull request and installation-repository events are far smaller.
A push listing many of its up to 2048 commits, or an installation created on thousands of
repositories, can exceed it: Connect answers 413 and drops it, and the deployment's reconcile
tick picks the change up.

## Create the GitHub App

Create it under the organisation that runs Connect, in **Settings → Developer settings → GitHub
Apps → New GitHub App**.

- **Callback URL**: `https://<connect host>/callback`. Leave "Request user authorization (OAuth)
  during installation" off, and keep "Expire user authorization tokens" on.
- **Enable Device Flow**: on. Registration uses it.
- **Webhook**: active. URL `https://<connect host>/webhook`, with a random secret of at least 32
  characters (`openssl rand -hex 32`).
- **Repository permissions**: Contents read and write, Pull requests read and write, Checks read
  and write, Metadata read (mandatory).
- **Organization permissions**: Members read-only. Registration checks that the person is an
  owner of the installation's organisation with the person's own token, and GitHub answers
  that check only for Apps holding this permission.
- **Account permissions**: Email addresses read-only.
- **Subscribe to events**: Push, Pull request. `installation` and `installation_repositories`
  are sent to every App without subscribing.
- **Where can this App be installed**: Any account.

Then generate a private key (a PKCS#1 `.pem`, which Connect converts itself) and a client
secret.

## Configure and deploy

The Kiwi project's own Connect runs at `https://connect.kiwi.cooly.me` for the
[Cooly Kiwi](https://github.com/apps/cooly-kiwi) GitHub App. Its configuration is
`wrangler.production.jsonc` (`wrangler deploy --config wrangler.production.jsonc`); a fork
starts from `wrangler.jsonc`.


`wrangler.jsonc` holds placeholders only. Before deploying:

1. Set `vars.CONNECT_ISSUER` to Connect's https origin and `vars.GITHUB_CLIENT_ID` to the App's
   client id. Add a custom domain route for the host, for example
   `"routes": [{ "pattern": "connect.example.org", "custom_domain": true }]`. The
   `ratelimits` `namespace_id`s are numbers chosen per account, not resources to create;
   change them only if another Worker on the account already uses them.
2. Set the secrets:

   | Secret | Value |
   | --- | --- |
   | `GITHUB_CLIENT_SECRET` | the App's client secret |
   | `GITHUB_APP_PRIVATE_KEY` | the App's private key, the whole `.pem` |
   | `GITHUB_WEBHOOK_SECRET` | the App's webhook secret |
   | `CONNECT_SIGNING_KEYS` | a JSON array of P-256 private JWKs. The first one signs and all are published. |
   | `DO_NAME_KEY` | at least 32 random characters. Set it once and never change it, because it names every installation's object. |

   ```sh
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY < app.private-key.pem
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   node -e 'const {generateKeyPairSync}=require("node:crypto");console.log(JSON.stringify([generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"})]))' \
     | npx wrangler secret put CONNECT_SIGNING_KEYS
   openssl rand -hex 32 | npx wrangler secret put DO_NAME_KEY
   ```

3. Deploy with `npx wrangler deploy`. Check that `/.well-known/kiwi-connect` answers.

**To rotate Connect's signing key**, put the new key first in `CONNECT_SIGNING_KEYS` and keep the
old one after it until every assertion and signal it signed has expired (five minutes). Then
remove it.

Connect writes no logs of its own. Workers invocation logs record request URLs. The only secret
material those URLs can hold is a single-use GitHub OAuth code on `/callback`, and that code is
useless without the client secret and Connect's PKCE verifier.

## Develop

```sh
pnpm --filter @kiwi/connect test        # vitest in workerd, with GitHub faked
pnpm --filter @kiwi/connect typecheck
```

The tests never call GitHub or Cloudflare. A fake stands in for GitHub's API and for the
deployments that signals are relayed to, and counting stand-ins with `wrangler.jsonc`'s limits
replace the rate-limit bindings, so every limit is checked to the exact request. Every key the
tests use is generated for the run.
