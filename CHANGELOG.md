# Changelog

Each release's notes start with its section here. Versions follow semantic versioning;
before 1.0, a minor version may break compatibility, and its section says how to migrate.

## [0.3.0]

0.3 is a breaking release. Kiwi is now one engine (Rust, compiled to wasm) behind a
platform-neutral TypeScript server, deployed as one Cloudflare Worker or one Node process,
reaching GitHub through Kiwi Connect or a GitHub App of your own.
[docs/architecture.md](docs/architecture.md) describes it.

### Added

- **Deployments.** The Deploy to Cloudflare button (one Worker: R2, Durable Objects with
  SQLite, Workflows, Queues, KV, Workers AI, Analytics Engine) and a self-hosted Node
  process (SQLite, the filesystem or an S3 bucket, OpenAI-compatible embedding and rerank
  endpoints), the container and a systemd unit. Both run the same server and pass the same
  port conformance suites.
- **Builds from Git signals.** Pushes and pull requests reach the deployment through Kiwi
  Connect (or your own App's webhook); a commit is built incrementally, byte-identical to a
  fresh build, and pull requests get a check run (`kiwi check`).
- **Sharded snapshots.** A manifest and content-addressed segments in the blob store,
  served by shards that read them by range; answers do not depend on the shard layout
  (`KIWI_SHARDS`).
- **Identity.** OAuth 2.1 for people's agents (GitHub or OIDC sign-in, PKCE, client
  metadata documents, audience binding, rotating refresh tokens); only clients listed in
  `principals.yaml` authorize. Kiwi tokens for autonomous agents and clients without OAuth
  (`kiwi_token`, `kiwi_admin issue_token`). A deny-list (`kiwi_admin deny`) takes effect
  on the next request.
- **Record corpora** (`[records.<corpus>]`) fed through the ingest API, searchable within
  seconds and federated with the repository's corpus in one answer.
- **Telemetry.** Audit records and product events as CloudEvents, delivered to webhooks
  signed per Standard Webhooks and archived as NDJSON; OpenTelemetry logs, traces and
  metrics. Audit batches are hash-chained and anchored as Merkle roots.
- **Search.** A Vietnamese-aware analyzer (diacritic-folded terms with exact forms, optional
  syllable bigrams), dense retrieval through the `Embedder` port with exact binary scans
  and int8 rescoring, adaptive rerank through the `Reranker` port.
- **The operator CLI** (`cooly-kiwi`, attached to each release as `cooly-kiwi.tgz`):
  `connect`, `token`, `secret`, `serve`, `upgrade`. Run it with
  `npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz <command>`.
- **Release assets.** The native authoring CLI for `x86_64-unknown-linux-gnu`,
  `aarch64-unknown-linux-gnu` and `aarch64-apple-darwin`, the engine's wasm modules and the
  operator CLI, each in `SHA256SUMS` with a build-provenance attestation.
- `kiwi_token` and `kiwi_admin` tools; sealed cursors for reading on (`more.next`) and
  literal pages (`next`), bound to the caller and the snapshot.
- **Knowledge gaps.** Ranked searches nothing answered and `missing` or `wrong` feedback are
  kept per query with their askers' views; `kiwi_admin gaps` pages through those an admin
  may read.
- Policy tests can ask what a model may be sent: a case whose principal is
  `plugin:<name>`, on the channel `network` or `local`.

### Changed

- A read's `cite` percent-encodes the atom id (`kiwi://atom/guide%2Fa%23b@<commit>`), so the
  id's `/` and `#` are never a path or a fragment; the resource decodes it.
- A query or a literal is at most 512 characters, as the engine counts them.
- `kiwi_propose` and `kiwi_feedback` take no `namespace`: a proposal changes the knowledge
  repository, whose ids it accepts bare or qualified as a federated answer gives them, and
  refuses a record corpus's.

### Removed

- The Rust MCP server: `kiwi serve` (stdio and `--http`), its JWT bearer flags
  (`--auth-hs256-env`, `--auth-rs256-pem`, `--auth-jwks`, `--insecure-principal`),
  `--watch`, `--follow`, `--packs` and `--state`. The server is the TypeScript server on
  either adapter.
- Packs (format 3) and the on-disk pack store; `kiwi gc`, `kiwi export`, `kiwi info`.
- The local audit log and its sinks (`stdout`, `stderr`, `http`, `syslog`), `kiwi audit
  verify` and `kiwi audit export`; the local feedback file and `kiwi gaps`.
- The plugin model: the wasmtime host and WebAssembly plugins, the enrichers, in-process
  `fastembed` embeddings and the local ONNX reranker. Embeddings and rerank go through
  the deployment's `Embedder` and `Reranker` ports (Workers AI, or any OpenAI-compatible
  endpoint).
- Local proposals (`forge.kind = "local"`) and proposals through the `gh` CLI: a proposal
  is a branch and a pull request written through the deployment's GitHub App.
- `KIWI_PRINCIPAL`, `KIWI_AGENT`, `KIWI_SECRET_ENV`, `KIWI_CACHE`.

### Migrating from 0.2

1. **Rebuild from Git.** 0.3 reads no 0.2 pack: deploy 0.3 ([docs/deploy.md](docs/deploy.md))
   and let it build the knowledge repository's head. Remove `.kiwi/packs/` and
   `.kiwi/state/`; the native CLI's local store is now `.kiwi/build/`.
2. **`principals.yaml`.** `users` becomes `principals`: add `sso: true` and a `github`
   (numeric user id) or `emails` to each person who signs in. An autonomous agent is a
   principal with `kind: agent` and an `owner` (a person listed there). `agents` becomes
   `clients`, listed by CIMD URL or registered id (`labels` caps a client; `admin: true`
   lets it carry `kiwi:admin`), and `default_agent` becomes `default_client`. List the
   deployment's administrators under `admins`.
3. **`policy.cedar`.** `context.agent` becomes `context.client`. `context.channel` is
   `oauth` (a person's sign-in), `token` (a Kiwi token) or `stdio`; there is no `http` or
   `insecure` channel. A principal also has `kind` (`person`, `agent` or `unknown`). The
   policy is validated in strict mode against the Kiwi schema
   ([docs/configuration.md](docs/configuration.md)), and one naming anything else is
   refused. Plugins are `plugin:embedder` and `plugin:reranker` (client `plugin`, channel
   `network` or `local`). Update `policy.tests.yaml` cases that name a channel.
4. **`kiwi.toml`.** `namespace` moves to `[corpus] namespace`. `[map]`, `[search]` and
   `[read]` become `[retrieval]` (`map_budget`, `search_budget`, `search_limit`,
   `read_budget`), and `governance.hidden` becomes `retrieval.hidden`. Remove
   `[governance]` (the governance files have fixed paths, and BM25 statistics are always
   the caller's view), `[packs]`, `[forge]`, `[plugins]` and `[audit]`: audit destinations
   are `[telemetry]`, sign-in is `[signin]`, and a secret is named by a `KIWI_USER_…`
   variable. Any unknown key is an error.
5. **The command line.** Authors keep `kiwi check`, `lint`, `build` and `policy test`;
   `kiwi query` takes `--tool`, `--request` and `--principal`. Operators use the
   `cooly-kiwi` package (`connect`, `token`, `secret`, `serve`, `upgrade`).
6. **Agents.** Connect each agent to `<origin>/mcp` with OAuth (listing its client), or
   give it a Kiwi token; copy the new skills from `skills/`.

## [0.2.0]

- A literal mode for `kiwi_search` that lists every line holding an exact string.
- Every audit record of one call carries the call's id.

## [0.1.0]

- The first release: a governed knowledge engine for agents over MCP.
