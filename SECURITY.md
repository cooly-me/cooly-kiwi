# Security policy

Kiwi enforces permissions on knowledge, so leaks are security bugs. That
includes any way for a caller to learn something about content it may not read:
returned ids, titles, text or scores, ranking changes, counts, timing that
depends on hidden content, error messages that distinguish hidden from absent atoms,
or audit tampering that verification does not catch.

## Supported versions

Only the latest commit on `main` is supported before 1.0.

## Reporting a vulnerability

Report privately to the maintainers through GitHub's private vulnerability reporting
on this repository (Security → Report a vulnerability). Please do not open a public
issue for a vulnerability.

Include the commit, the corpus or a minimal reproduction (a few Markdown files, the
`KIWIOWNERS`, `policy.cedar` and `principals.yaml`), the principal and the tool calls
that show the problem. We aim to acknowledge a report within three working days and to
agree on a disclosure date with you once a fix is ready.

This covers Kiwi Connect at `connect.kiwi.cooly.me` too: a way to register a deployment
you do not run, to obtain another installation's token or sign-in, or to make Connect
forward anything beyond its minimal signals is a vulnerability.

## What Kiwi does and does not protect

- **Permissions apply before ranking.** Every query runs inside the caller's view: the
  permission classes a Cedar policy allows for the person (or agent), the client's grant
  and the credential's scopes together. BM25 reads only the postings of those classes and
  computes its statistics from them, so hidden content changes neither scores nor counts.
- **Callers are authenticated on every request.** People's agents hold OAuth 2.1 access
  tokens the deployment issues after the person signs in with GitHub (through Kiwi
  Connect or the deployment's own App) or the OIDC provider `kiwi.toml` names, matched to
  a principal with `sso: true`; an unknown person is refused. Autonomous agents hold Kiwi
  tokens, stored hashed. Tokens from any other issuer are never accepted. The principal is
  resolved again against the served governance on every request.
- **Only listed clients authorize.** There is no consent page and no dynamic client
  registration: `/authorize` refuses any client not listed in `principals.yaml` before
  anything is fetched or anyone is sent to sign in, so nobody can lure a person into
  authorizing a client with a redirect of their own. A client's grant only narrows what a
  person reads, and `kiwi:admin` reaches a client only when its entry says `admin: true`.
- **Credentials are narrow and short-lived.** Access tokens live an hour and are bound to
  `<origin>/mcp`; a grant idles out after seven days and ends `[signin] grant_days`
  (thirty by default) after the sign-in that made it, however often it is refreshed.
  Every Kiwi token expires (a person's within 90 days, an agent's within `[tokens]
  agent_max_days`, ninety by default), holds at most the scopes of the credential that
  issued it, is used from a client `principals.yaml` lists and never outlives the
  credential that issued it. `kiwi_admin` `revoke_token` and `deny` take effect at once,
  through a deny-list checked on every request and refresh.
- **Governance cannot reach the deployment's keys.** A secret `kiwi.toml` names must
  start with `KIWI_USER_`, a prefix no deployment secret uses, so a reviewed change can
  point a telemetry destination at a secret, never at the Connect key, an App's private
  key or storage credentials.
- **Outbound requests reach public addresses only.** On Cloudflare through
  `global_fetch_strictly_public`; on Node the process's `fetch` checks every resolved
  address and refuses IP literals, except for the hosts the operator lists. A URL a caller
  or a client metadata document names can never reach the deployment's network.
- **Audit is never sampled and holds no content.** Each call's record names the
  principal, client, credential, channel, tool, snapshot and status, the ids and document
  paths of the atoms returned (only ever atoms the caller can see), and how many matches
  the policy withheld (a count only). Queries are recorded only with
  `[telemetry] record_requests = true`: turn it on knowing that query text can itself be
  confidential, and that it then reaches every destination. Records are hash-chained in
  batches whose Merkle roots the corpus coordinator anchors, refusing gaps and forks,
  before the call is answered.
- **Knowledge gaps keep their askers' views.** A query nothing answered tells what its
  asker was reading, so `kiwi_admin gaps` shows a gap only to an admin who may read every
  class any of its askers could read when they asked.
- **Errors do not leak.** An internal error reaches the caller as a reference only; the
  details go to the deployment's logs.
- **Writes go through review.** `kiwi_propose` writes a branch and a pull request, never
  the main branch. Review is binding only when the repository enforces it: protect
  `main`.
- **Over stdio**, the person is whoever the process's `--principal` names: whoever starts
  the process chooses it. Stdio keeps an agent inside that person's view on their own
  machine; it is not authentication, and it is never for a shared service.
- **Kiwi Connect** sees GitHub's webhooks for installations of the shared App and forwards
  only ids, refs, shas, the pull request number and the event kind; content and commit
  messages never pass through it, and installation tokens are minted only for requests the
  registered deployment signs. Registration needs a GitHub user who administers the
  installation and proof that the deployment's origin holds the registered key.
  [apps/connect/README.md](apps/connect/README.md) has the protocol, and
  [kiwi.cooly.me/privacy](https://kiwi.cooly.me/privacy) what Connect stores. A deployment
  that must not depend on it uses a GitHub App of its own
  ([docs/deploy.md](docs/deploy.md#use-your-own-github-app)).
- **Models are principals too** (`plugin:embedder`, `plugin:reranker`): an embedding or
  rerank service receives only the classes the policy lets it read; other content is
  searched lexically and keeps its fused rank. Query text is sent to them when the
  deployment uses them.
