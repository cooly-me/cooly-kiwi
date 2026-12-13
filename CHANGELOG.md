# Changelog

Each release's notes start with its section here. Versions follow semantic versioning;
before 1.0, a minor version may break compatibility, and its section says how to migrate.

## [0.3.2]

### Added

- **Agent tokens renew themselves.** An agent rotates its own Kiwi token with no person:
  `kiwi_token` `action: "rotate"` (`kiwi token rotate`, the token on standard input or in
  `KIWI_TOKEN`) answers a new token for the same agent, client, scopes and issuer, living
  `[tokens] agent_max_days` from then. The old token keeps working for a day and never
  rotates again. After its day it is refused like an expired token (401, reason
  `token_retired`) and noted once a day (`kiwi.token.retired_presented`), revoking nothing.
  Presented to rotate again, before or after its day, once a later token of its chain has
  been used, it revokes its whole family as a suspected theft (`kiwi.token.reused`). A
  rotation whose answer was lost can be repeated while the new token is unused; the token it
  supersedes revokes the family if it is ever presented
  (`kiwi.token.superseded_presented`). A token a rotation
  made rotates again a day later at the earliest; `kiwi.token.rotated` audits each one.
- **Several agents' tokens in one sign-in.** `kiwi token create --agent a,b,c` (or `--agent`
  repeated) issues one token per agent and prints one `<agent> <token>` line each; one agent
  still prints the token alone.

### Changed

- **An agent's token answers to its issuer instead of outliving it.** It records the admin
  who issued it and the credential they issued it through, may live the full
  `[tokens] agent_max_days` however soon that admin's sign-in ends, and stops once the
  issuer is no longer an admin, while the issuer is denied, or once that credential is denied
  or (a token) revoked; revoking a token revokes for good the agent tokens issued through it.
  Tokens
  issued before keep the earlier rule until they expire; rotating one records the agent's
  `owner` as its issuer while that person is an admin. `list_tokens` shows each token's
  issuer and rotation, and revoking a token revokes every token rotated from the same one.
  The coordinator's schema gains columns for this (a new migration, additive); a deployment
  switching to this release answers `rotate` as unavailable until its coordinator runs it.

### Fixed

- The MCP server tells clients its release's version; 0.3.1 answered `initialize` with
  0.3.0.
- `kiwi token create` signs the admin in for the scopes the new token holds as well as
  `kiwi:admin`; it asked for `kiwi:admin` alone, so every token was refused as beyond what
  the admin may hand on.
- The README and the deploy guide name the client Claude's custom connectors sign in as,
  `https://claude.ai/oauth/mcp-oauth-client-metadata`.

## [0.3.1]

### Added

- **A template to start a knowledge base from.**
  [cooly-me/kiwi-template](https://github.com/cooly-me/kiwi-template) holds the five
  governance files, with a policy for public, internal and restricted content and its tests,
  four starter documents and a workflow running the pinned release's `kiwi check`; its README
  goes from a new repository to an agent answering in seven steps. CI checks, builds and
  queries the template with each commit's CLI, so the two cannot drift.
- **A local repository served without GitHub.** `kiwi serve --corpus <dir>` (`KIWI_SOURCE`)
  serves a local Git repository from the Node server with no App, Connect or environment
  file: its checked-out commit is built on start and rebuilt whenever it changes, pinned to
  the commit like a GitHub build. Builds read the repository through a new
  `RepositorySource`, GitHub's REST API or `git`. Proposals, pull-request checks and GitHub
  sign-in are off in this mode, and `kiwi_propose` says so. A Cloudflare Worker refuses
  `KIWI_SOURCE` when it reads its configuration. One command gives Claude Code a
  knowledge base on your machine:
  `claude mcp add kiwi-local -- npx -y <cooly-kiwi.tgz> serve --stdio --corpus "$PWD" --principal <login>`.
- **Typed refusals.** A refused tool call carries `structuredContent`
  `{"error": <reason>, "message": <text>}` beside its text.

### Changed

- **Search ranking for several queries.** Fusion runs in two levels: each query ranks what
  its own tiers found, then the queries' rankings are fused by reciprocal rank with a `k` of
  5, so one query's clear first answer is no longer buried by atoms every query matches
  weakly. Each list is credited to the same depth whatever the `limit`, so a larger limit
  adds results after the same order. A query's glossary expansions count as one list at half
  weight, so an alias that is an everyday word no longer fills the answer, and a query that
  is only an alias is still searched; what a whole query names by id, path or document title
  leads. `rrf_k` and `approved_boost` now apply within each query.
- **BM25F.** A query term's counts in an atom's fields are summed before one saturation, with
  one idf for the term, so a long section holding every word of a query outranks a short one
  whose title holds one of them.

### Fixed

- **A stdio session before the first snapshot.** It answered every request, `initialize`
  included, with an internal error. It now answers `initialize` and `tools/list`, refuses each
  call with `no_snapshot` and a message saying where the first snapshot comes from, and reads
  the snapshot once one is served. A session reads the snapshot served at each call, so it
  follows new commits, and a principal the served governance does not list is refused per
  call (`unknown_principal`) rather than failing the session. Its tool list lists
  `kiwi_admin` while the principal administers, as over HTTP, and the client is sent
  `notifications/tools/list_changed` when a snapshot changes that. Over HTTP, a request accepted
  while no snapshot is served answers `503` with the same code, `no_snapshot` (it was
  `not_built`).
- **Changing the embedder of a running deployment takes effect without a commit.** The
  reconcile tick compares the embedder the served snapshot was built with to the
  deployment's (`KIWI_EMBEDDER` turned on, off or to another model) and backfills the
  snapshot to it: vectors are written again from the segments, nothing compiles, and the same
  commit is published again. Queries already used a snapshot's vectors only under the model
  that made them, so turning the embedder off or changing its model answers lexically until
  then, never mixing two models' vectors. The reranker keeps nothing in a snapshot and was not
  affected. No step is needed to upgrade.
- `kiwi bench --principals` is read: each principal must read its `must_see` ids and none of
  its `must_not_see`, no ranked or literal search answers it with a canary word of a section
  it may not read, and a literal search finds the canaries of sections it may read. A leak or
  a denied read fails the run and is reported per principal.

## [0.3.0]

A breaking release. Kiwi is one engine (Rust, compiled to WebAssembly) behind a
platform-neutral TypeScript server, deployed as one Cloudflare Worker or one Node process, and
reaching GitHub through Kiwi Connect or a GitHub App of your own.
[docs/design.md](docs/design.md) describes how it works.

### Added

- **Deployments.** The Deploy to Cloudflare button (one Worker with R2, Durable Objects,
  Workflows, Queues, KV, Workers AI and Analytics Engine) and a self-hosted Node process
  (SQLite, the filesystem or an S3 bucket, OpenAI-compatible embedding and rerank endpoints),
  with a container and a systemd unit. Both run the same server and pass the same port
  conformance suites.
- **Builds from Git signals.** Pushes and pull requests reach the deployment through Kiwi
  Connect or your own App's webhook. A commit is built incrementally, byte-identical to a fresh
  build, and every pull request gets the `kiwi` check run.
- **Sharded snapshots.** A manifest and content-addressed segments in the blob store, served
  by shards that read them by range; answers do not depend on the shard layout
  (`KIWI_SHARDS`).
- **Identity.** OAuth 2.1 for people's agents (GitHub or OIDC sign-in, PKCE, client metadata
  documents, audience binding, rotating refresh tokens), for clients listed in
  `principals.yaml` only. Kiwi tokens for autonomous agents and clients without OAuth. A
  deny-list that takes effect on the next request.
- **Record corpora** (`[records.<corpus>]`) fed through the ingest API, searchable within
  seconds and federated with the repository's corpus in one answer.
- **Telemetry.** Audit records and product events as CloudEvents, delivered to webhooks signed
  per Standard Webhooks and archived as NDJSON; OpenTelemetry logs, traces and metrics. Audit
  batches are hash-chained and anchored as Merkle roots.
- **Search.** A Vietnamese-aware analyzer (diacritic-folded terms with exact forms, optional
  syllable bigrams); dense retrieval through the `Embedder` port with exact binary scans and
  int8 rescoring; an adaptive rerank through the `Reranker` port.
- **Tools.** `kiwi_token` (a person's own tokens) and `kiwi_admin` (status, agent tokens,
  deny and allow, telemetry, client registration, Connect's audit, cursor key rotation,
  knowledge gaps). Cursors for reading on (`more.next`) and literal pages (`next`) are sealed
  to the caller and the snapshot.
- **Knowledge gaps.** Ranked searches no word, id or term matched, and `missing` or `wrong`
  feedback, are kept per query with their askers' views; `kiwi_admin gaps` pages through those
  an admin may read.
- **The operator CLI** (`cooly-kiwi`, attached to each release as `cooly-kiwi.tgz`):
  `connect`, `token`, `secret`, `serve`, `upgrade`.
- **The authoring CLI's `kiwi check`**, which checks a snapshot as a pull-request check does.
- **Release assets.** The authoring CLI for `x86_64-unknown-linux-gnu`,
  `aarch64-unknown-linux-gnu` and `aarch64-apple-darwin`, the engine's wasm modules and the
  operator CLI, each in `SHA256SUMS` with a build-provenance attestation.
- Policy tests can ask what a model may be sent: a case whose principal is `plugin:<name>`, on
  the channel `network` or `local`.

### Changed

- A read's `cite` percent-encodes the atom id (`kiwi://atom/guide%2Fa%23b@<commit>`), so the
  id's `/` and `#` are never a path or a fragment.
- A query or a literal is at most 512 characters.
- `kiwi_propose` and `kiwi_feedback` take no `namespace`: a proposal changes the knowledge
  repository, whose ids it accepts bare or qualified, and refuses a record corpus's.
- A deployment serves one knowledge repository, with the record corpora its governance
  declares; several Git corpora are no longer federated in one server.
- The authoring CLI keeps its snapshots in `.kiwi/build/` (`--store`).

### Removed

- The Rust MCP server, `kiwi serve` of the authoring CLI: stdio and `--http`, its bearer flags
  (`--auth-hs256-env`, `--auth-rs256-pem`, `--auth-jwks`, `--insecure-principal`), `--issuer`,
  `--resource`, `--allowed-host`, `--no-audit`, `--watch`, `--follow`, `--packs` and
  `--state`. The operator CLI's `kiwi serve` runs the Node server.
- Packs (format 3) and the on-disk pack store; `kiwi gc`, `kiwi export`, `kiwi info`.
- The local audit log and its sinks (`stdout`, `stderr`, `http`, `syslog`), `kiwi audit
  verify` and `kiwi audit export`; the local feedback file and `kiwi gaps`.
- The plugin model: the wasmtime host and WebAssembly plugins, the enrichers, in-process
  `fastembed` embeddings and the local ONNX reranker. `kiwi build --no-bm25` and `--no-vec`;
  `--embedder` takes only `hash`. `kiwi bench --rerank`, `--rerank-top-k` and
  `--keep-synthetic`.
- Local proposals (`forge.kind = "local"`) and proposals through the `gh` CLI.
- `KIWI_PRINCIPAL`, `KIWI_AGENT`, `KIWI_SECRET_ENV`, `KIWI_CACHE`; `HTTPS_PROXY` and
  `NO_PROXY` are not read.

### Migrating from 0.2

1. **Rebuild from Git.** 0.3 reads no 0.2 pack: deploy 0.3 ([docs/deploy.md](docs/deploy.md))
   and let it build the knowledge repository's head. Remove `.kiwi/packs/` and
   `.kiwi/state/`, and add `.kiwi/build/` to `.gitignore`.
2. **`principals.yaml`.** `users` becomes `principals`: add `sso: true` and a `github`
   (numeric user id) or `emails` to each person who signs in. An autonomous agent is a
   principal with `kind: agent` and an `owner` (a person listed there). `agents` becomes
   `clients`, listed by CIMD URL or registered id (`labels` caps a client; `admin: true` lets
   it carry `kiwi:admin`), and `default_agent` becomes `default_client`. List the
   administrators under `admins`.
3. **`policy.cedar` and its tests.** `context.agent` becomes `context.client`.
   `context.channel` is `oauth` (a person's sign-in), `token` (a Kiwi token) or `stdio`;
   there is no `http` or `insecure` channel. A principal also has `kind` (`person`, `agent` or
   `unknown`). The policy is validated in strict mode against the Kiwi schema
   ([docs/configuration.md](docs/configuration.md#kiwipolicycedar-and-its-tests)), and one
   naming anything else is refused. Models are `plugin:embedder` and `plugin:reranker`
   (client `plugin`, channel `network` or `local`). In `policy.tests.yaml`, a case's `agent`
   becomes `client`, unknown fields are refused, and cases that name a channel need the new
   names.
4. **`kiwi.toml`.** `namespace` moves to `[corpus] namespace`. `[map]`, `[search]` and `[read]`
   become `[retrieval]` (`map_budget`, `search_budget`, `search_limit`, `read_budget`),
   `governance.hidden` becomes `retrieval.hidden`, and `audit.record_requests` becomes
   `telemetry.record_requests`. Remove `[governance]` (the governance files have fixed paths,
   and BM25 statistics are always the caller's view), `[packs]`, `[forge]`, `[plugins]` and
   `[audit]`: audit destinations are `[telemetry]`, sign-in is `[signin]`, embeddings and
   rerank are Workers AI or the Node adapter's `KIWI_EMBED_*` and `KIWI_RERANK_*` variables,
   and a secret is named by a `KIWI_USER_…` name. Any unknown key is an error. The server's
   tables are now checked when a commit is built and checked, and when a snapshot is served:
   `[records]` is a table of record corpora (`[records.<corpus>]` with `prefixes`, not an
   array `[[records]]`), and an invalid entry, or one named as the served corpus, is an error
   rather than being left out. Fix such a `kiwi.toml` before upgrading, or the snapshot that
   carries it no longer loads. `[signin] grant_days` (30) and `[tokens] agent_max_days` (90)
   bound sign-ins and agents' tokens; a sign-in made before 0.3.0-rc.2 ends at the upgrade.
5. **The command line.** Authors use `kiwi build`, `lint`, `check` and `policy test`.
   `kiwi query <corpus> --tool <map|search|read|trace|resource> --request '<json>' --principal
   <id>` replaces `kiwi query <corpus> kiwi_<tool> '<json>'`: `--principal` is required and
   `--agent` becomes `--client`. Operators use the `cooly-kiwi` package (`connect`, `token`,
   `secret`, `serve`, `upgrade`).
6. **Agents.** Connect each agent to `<origin>/mcp` with OAuth (listing its client), or give it
   a Kiwi token; copy the skills from `skills/` again.

## [0.2.0]

- A literal mode for `kiwi_search` that lists every line holding an exact string.
- Every audit record of one call carries the call's id.

## [0.1.0]

- The first release: a governed knowledge engine for agents over MCP.
