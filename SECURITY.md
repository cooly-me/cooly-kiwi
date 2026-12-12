# Security policy

Kiwi enforces permissions on knowledge, so a leak is a security bug. That includes any way
for a caller to learn something about content it may not read: returned ids, titles, text or
scores, ranking changes, counts, timing that depends on hidden content, error messages that
tell hidden from absent atoms, or audit tampering that the chain does not catch.

## Supported versions

Only the latest commit on `main` is supported before 1.0.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting on this repository
(Security → Report a vulnerability). Do not open a public issue for a vulnerability.

Include the commit, the corpus or a minimal reproduction (a few Markdown files, the
`KIWIOWNERS`, `policy.cedar` and `principals.yaml`), the principal and the tool calls that
show the problem. We aim to acknowledge a report within three working days and to agree on a
disclosure date with you once a fix is ready.

This covers Kiwi Connect at `connect.kiwi.cooly.me` too: a way to register a deployment you
do not run, to obtain another installation's token or sign-in, or to make Connect forward
anything beyond its minimal signals is a vulnerability.

## Threat model

Kiwi defends against:

- **Callers**, people and agents, who try to learn what the policy hides from them, through
  any tool, any argument, a cursor, a citation, a proposal or an error.
- **Clients** that try to act beyond their grant, or to get a person to authorize them
  (a client registered with an attacker's redirect, a client metadata document that changes).
- **Anyone on the network**: unauthenticated requests, replayed or forged tokens, signals
  and assertions, and URLs meant to reach the deployment's private network.
- **A governance change** that tries to point a telemetry destination at the deployment's
  own keys.
- **Models and destinations** as recipients: an embedding or rerank service, or a webhook,
  receives only what the policy and the configuration send it.

Kiwi trusts:

- **The operator** of the deployment, who holds its platform account, its secrets and its
  data, and can read everything stored.
- **Whoever merges to the served branch**, who changes content and governance alike; that is
  why review must be enforced by branch protection.
- **The platform and GitHub**: Cloudflare or the machine Node runs on, and GitHub as the
  forge and the default sign-in.
- **Kiwi Connect**, for deployments that use it, within what it is shown (below).

## What Kiwi guarantees

- **Permissions apply before ranking.** Every query runs inside the caller's view: the
  permission classes a Cedar policy allows for the person or agent, the client's grant and
  the credential's scopes together. BM25 reads only the postings of those classes and computes
  its statistics from them, so hidden content changes neither scores nor counts. The leak
  suites (`crates/kiwi-engine/tests/leak.rs`, `federation.rs`) hold every tool to answering
  byte for byte as on a corpus without the hidden content.
- **Callers are authenticated on every request.** People's agents hold OAuth 2.1 access
  tokens the deployment issues after the person signs in with GitHub or the OIDC provider
  `kiwi.toml` names, matched to a principal with `sso: true`; an unknown person is refused.
  Autonomous agents hold Kiwi tokens, stored hashed. Tokens from any other issuer are never
  accepted. The principal is resolved again against the served governance on every request.
- **Only listed clients authorize.** There is no consent page and no dynamic client
  registration: `/authorize` refuses a client not listed in `principals.yaml` before anything
  is fetched or anyone is sent to sign in. A client's grant only narrows what a person reads,
  and `kiwi:admin` reaches a client only when its entry says `admin: true`, through a
  loopback redirect.
- **Credentials are narrow and short-lived.** Access tokens live an hour and are bound to
  `<origin>/mcp`; a grant ends when it goes seven days without a refresh, and `[signin]
  grant_days` (30 by default) after the sign-in that made it however often it is refreshed,
  and every refresh checks the person and the client again. Every Kiwi token expires (a
  person's within 90 days, an agent's within `[tokens] agent_max_days`, 90 by default) and
  holds at most the scopes of the credential that issued it, from a listed client, never
  outliving that credential: a person's token keeps its client, and an agent's token is
  bounded by the admin who issues it. `kiwi_admin` `revoke_token`
  and `deny` take effect at once, through a deny-list checked on every request and refresh.
- **Cursors and citations cannot cross views.** A cursor is sealed with the principal, the
  client and the snapshot it was read from; a pinned citation is judged by the current
  policy, and does not reopen a section narrowed since.
- **Proposals cannot probe.** A proposal is decided on the caller's view alone; a conflict
  with hidden content opens the pull request as a draft for the owners, without telling the
  caller why.
- **Governance cannot reach the deployment's keys.** A secret `kiwi.toml` names must start
  with `KIWI_USER_`, a prefix no deployment secret uses, so a reviewed change can point a
  destination at a secret, never at the Connect key, an App's private key or storage
  credentials.
- **Outbound requests reach public addresses only.** On Cloudflare through
  `global_fetch_strictly_public`; on Node the process's `fetch` checks every address a host
  resolves to and refuses private IP literals, except for the hosts the operator lists. A URL a
  caller or a client metadata document names can never reach the deployment's network.
- **Audit is never sampled and holds no content.** Each tool call's record names the principal,
  client, credential, channel, tool, snapshot and status, the ids of the atoms returned (only
  ever atoms the caller can see), and how many matches the policy withheld. Batches are
  hash-chained and their Merkle roots anchored by the corpus coordinator, which refuses gaps
  and forks, before the call is answered.
- **Errors do not leak.** An internal error reaches the caller as a reference only; the
  details stay in the deployment's logs under that reference.
- **Knowledge gaps keep their askers' views.** `kiwi_admin gaps` shows a gap only to an admin
  who may read every class any of its askers could read.

## What Kiwi does not protect

- **Content from the operator and the platform.** Snapshots, records and audit live in the
  deployment's own storage, readable by whoever administers it.
- **Unreviewed changes.** `kiwi_propose` never writes to the served branch, but review is
  binding only when the repository protects that branch and requires review.
- **Stdio identity.** Over stdio the person is whoever `--principal` names, chosen by whoever
  starts the process. It keeps an agent inside that person's view on their own machine; it is
  not authentication, and never for a shared service.
- **Query text.** Queries are sent to the embedding and rerank services the deployment uses,
  and recorded in audit only with `[telemetry] record_requests = true`, which sends them to
  every destination; query text can itself be confidential.
- **Record ingest over RPC on Cloudflare.** The `KiwiIngest` binding is the credential: a
  Worker on the account that binds it writes records as any principal of `principals.yaml`
  it names, unless that principal is denied.

## Kiwi Connect

Connect sees GitHub's webhooks for installations of the shared App and forwards only a minimal
signal: the event kind and action, the installation and repository (id and `owner/name`), the
ref, the shas before and after, whether a push was forced, the pull request's number, base
branch and merge state, and the repositories an installation gained or lost. Content, commit
messages and authors never pass through it. It mints installation tokens only for requests the
registered deployment signs, and registration needs a GitHub user who administers the
installation and proof that the deployment's origin holds the registered key.
[apps/connect/README.md](apps/connect/README.md) has the protocol, and
[kiwi.cooly.me/privacy](https://kiwi.cooly.me/privacy) what Connect stores. A deployment that
must not depend on it uses a GitHub App of its own
([docs/deploy.md](docs/deploy.md#use-your-own-github-app)).
