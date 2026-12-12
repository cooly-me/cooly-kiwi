# Configuration reference

Everything a corpus and a deployment are configured with: the governance files in the
knowledge repository (`.kiwi/kiwi.toml`, `.kiwi/principals.yaml`, `.kiwi/policy.cedar`,
`KIWIOWNERS`), the deployment's variables and secrets, and the `kiwi` command line. Every
governance file is read from the same snapshot as the documents it governs (a commit, or
the working files), and every unknown key is an error. [deploy.md](deploy.md) sets a
deployment up step by step; [design.md](design.md) explains why each rule is what it is.

## Files of a corpus

| Path | Holds |
| --- | --- |
| `.kiwi/kiwi.toml` | the configuration below (every key optional) |
| `.kiwi/policy.cedar` | the Cedar policy |
| `.kiwi/policy.tests.yaml` | its unit tests, run by `kiwi policy test` and `kiwi check` (a case names `principal`, `label`, `expect`, and optionally `groups`, `client`, `channel`, `action`; a `plugin:<name>` principal is asked as that model on `network` or `local`) |
| `.kiwi/principals.yaml` | people, agents, clients and admins |
| `KIWIOWNERS` | access and default owner by path |
| `.kiwi/build/` | the `kiwi` CLI's local blob directory: segments, manifests, the compile cache and `HEAD` (keep it out of the repository) |

These five governance files are carried, as bytes, by every snapshot built from them.

Section bodies are read with LF line endings whatever the file uses, so texts, hashes
and paragraph checks are the same for LF and CRLF files.

## `.kiwi/kiwi.toml`

The engine reads two tables; `[retrieval]`, `[signin]`, `[telemetry]`, `[tokens]` and
`[records]` belong to the server. The engine checks them with the server's own rules, so
`kiwi check`, a pull request's check and a build refuse a file the server would refuse.
Any other key is an error. A secret these
tables name (`client_secret`, `headers_secret`, a webhook's `secret`) starts with
`KIWI_USER_`; no platform secret does, so governance cannot name the deployment's keys.

| Key | Default | Meaning |
| --- | --- | --- |
| `corpus.namespace` | `default` | The corpus's name; ids carry it (`ns:id`) when a server federates several corpora. 1-63 lowercase letters, digits, `-` or `_`; `code` is reserved. |
| `atoms.min_tokens` | `50` | Sections below this merge into their parent (same access only). |
| `atoms.max_tokens` | `800` | Sections above this split at paragraphs (at least 64, above `min_tokens`). |

A change to `[atoms]` changes every compile key, so it rebuilds every document; a change
to the server's tables compiles nothing.

### `[retrieval]`

The query engine reads this table as it is (the server passes it as each corpus's
`config`), and refuses any other key.

| Key | Default | Meaning |
| --- | --- | --- |
| `retrieval.map_budget` | `4000` | `kiwi_map` tokens when a call names none. |
| `retrieval.search_budget` | `1000` | `kiwi_search` tokens for each query when a call names none. |
| `retrieval.search_limit` | `10` | `kiwi_search` results for each query when a call names none (at most 50). |
| `retrieval.read_budget` | `12000` | `kiwi_read` tokens (and a `literal` page's) when a call names none. Every budget is at least 50 and at most 32,000. |
| `retrieval.rrf_k` | `60` | The `k` of reciprocal rank fusion. |
| `retrieval.approved_boost` | `1.02` | Score multiplier for atoms of approved documents. |
| `retrieval.hidden` | `invisible` | How atoms the caller may not see are shown: `invisible`, or `stub` (stubs that name the owner, and `redacted` counts). |
| `retrieval.lexical_weight` | none | A convex fusion of the lexical and dense lists, the lexical share in `0..=1`; none fuses them by rank. |
| `retrieval.rerank_top_k` | `0` | Results from the top a reranker reorders; 0 is off. |
| `retrieval.rerank_margin` | `1.5` | The rerank is skipped when the first fused score is this many times the second's. |
| `retrieval.exact_weight` | `0.25` | The weight of a query word's exact form, with its diacritics, added to its folded form's. |
| `retrieval.bigram_weight` | `0` | The weight of a query's Vietnamese syllable bigrams. |

### `[signin]`

| Key | Default | Meaning |
| --- | --- | --- |
| `signin.provider` | `github` | How people sign in: `github` (through the deployment's forge: Kiwi Connect or its own GitHub App) or `oidc`. There is no page to choose on, so a deployment uses one. |
| `signin.grant_days` | `30` | How long a sign-in (an OAuth grant) lasts, 1 to 365 days from when the person signed in, however often it is refreshed; nothing it issues outlives it. A grant ends at once when this is lowered below its age. |
| `signin.oidc.issuer` | | The OIDC issuer, an https URL (required with `oidc`). |
| `signin.oidc.client_id` | | The client id the deployment has at that issuer. |
| `signin.oidc.client_secret` | none | The name of the secret holding its client secret (`KIWI_USER_…`). |
| `signin.oidc.scopes` | `["openid", "email"]` | Scopes to ask for, at most 16. |

A GitHub sign-in matches a principal by GitHub's numeric user id, or by a verified e-mail
for an entry without a `github` id; an OIDC sign-in matches by verified e-mail.

### `[telemetry]`

| Key | Default | Meaning |
| --- | --- | --- |
| `telemetry.record_requests` | `false` | Audit records carry the call's queries only when true. Query text can itself be confidential: it then leaves with every destination. |
| `telemetry.archive` | `true` | Keep an NDJSON archive of audit records and events in the blob store, which `kiwi_admin` replays from. |
| `telemetry.otlp.endpoint` | none | An OpenTelemetry collector (https) for metrics. |
| `telemetry.otlp.headers_secret` | none | The name of a secret holding its headers, `name=value,name=value`. |
| `telemetry.webhooks.<name>.url` | | A webhook destination (https); `<name>` is lowercase letters, digits, `-` and `_`. |
| `telemetry.webhooks.<name>.secret` | | The name of its Standard Webhooks secret (`whsec_…`). |
| `telemetry.webhooks.<name>.events` | `["kiwi.*"]` | Event types it receives: `kiwi.audit` for call records, a product event such as `kiwi.build.published`, or a prefix `kiwi.build.*`. |
| `telemetry.webhooks.<name>.batch` | `50` | Events per request, 1 to 100. |

```toml
[signin]
provider = "github"

[telemetry]
record_requests = false

[telemetry.otlp]
endpoint = "https://otlp.example.com"
headers_secret = "KIWI_USER_OTLP_HEADERS"

[telemetry.webhooks.siem]
url = "https://siem.example.com/kiwi"
secret = "KIWI_USER_SIEM"
events = ["kiwi.audit", "kiwi.build.*"]
```

Destinations change with the snapshot that carries them, without a redeploy. Each is
delivered on its own: CloudEvents 1.0 in batches (`application/cloudevents-batch+json`),
signed with `webhook-id`, `webhook-timestamp` and `webhook-signature`, at least once,
retried with backoff (twelve attempts over about 27 hours) and idempotent by event id.

### `[tokens]`

| Key | Default | Meaning |
| --- | --- | --- |
| `tokens.agent_max_days` | `90` | The longest an agent's Kiwi token lives, 1 to 365 days. |

### `[records]`

`[records.<corpus>]` declares a record corpus fed through the ingest API, governed by the
same files:

| Key | Default | Meaning |
| --- | --- | --- |
| `records.<corpus>.prefixes` | (required) | Path prefixes, each ending in `/`; every record path is a `.md` path under one of them. |
| `records.<corpus>.max_rows` | `100000` | The most records a reconcile session may count. |

`<corpus>` is a corpus name (1 to 128 of `A-Z a-z 0-9 . _ -`, not starting with `.`), not
the name of the corpus the deployment serves. An entry that is not valid is an error, like
any other key of the file: it is never left out.

## `.kiwi/principals.yaml`

```yaml
principals:
  - id: alice                   # the Cedar principal Kiwi::User::"alice"
    name: Alice (engineering)   # display name
    groups: [eng, staff]        # each a Cedar parent Kiwi::Group::"<group>"
    sso: true                   # may sign in
    github: 583231              # GitHub's numeric user id
    emails: [alice@acme.test]   # verified e-mails she signs in with
  - id: release-bot
    kind: agent                 # an autonomous agent, holding an agent token
    owner: alice                # the person answerable for it (required)
    groups: [eng]
clients:                        # the only clients that sign anyone in
  - id: https://claude.ai/oauth/claude-code-client-metadata
                                # Claude Code's CIMD URL (or a registered id); no `labels`: no limit
    admin: true                 # may carry kiwi:admin for an admin (default false)
  - id: summarizer
    labels: [public, internal]  # the most this client reads for anyone
default_client:
  labels: []                    # a credential naming no listed client
admins: [alice]                 # people who administer the deployment
```

A person signs in only with `sso: true`, matched by GitHub id or a verified e-mail; an
agent never signs in (no `sso`, `github` or `emails`) and its `owner` must be a person
listed here. Ids, GitHub ids and e-mails are unique; `plugin:` ids are reserved for
plugins, and `(unidentified)` and `plugin` for clients. Only a listed client may
authorize: there is no dynamic client registration, and an unlisted CIMD URL is refused
before anyone is sent to sign in, because consent is never asked (a client's grant is
this file). `kiwi:admin` reaches a client only when its entry sets `admin: true`, and only through a
loopback redirect (`http://127.0.0.1`, `localhost` or `[::1]`, any port): such a client is
described by a document its publisher can change, so a request for `kiwi:admin` with any
other redirect is refused before anyone signs in. Cedar sees each
principal as a `Kiwi::User` with `groups` and `kind` (`person`, `agent`, or `unknown`
for an id not listed), and a context with the `client` and the `channel`.

`policy.cedar` must validate, in Cedar's strict mode, against this schema; a policy that
names any other attribute, action or entity type is refused when the snapshot is built:

```cedar
namespace Kiwi {
  entity Group;
  entity User in [Group] { groups: Set<String>, kind: String };
  entity Content { label: String, groups: Set<String> };
  action read, propose, merge appliesTo {
    principal: [User],
    resource: [Content],
    context: { client: String, channel: String }
  };
}
```

The embedder is the principal `plugin:<name>` with the client `plugin` and the channel
`network` (or `local` for an embedder on the same machine): a `permit` on
`context.client == "plugin"` decides what it may embed.

## `KIWIOWNERS`

One rule per line: a path pattern, then declarations. `#` starts a comment.

```text
# pattern          declarations
*                  label=internal  owner=@team-docs
/vision.md         label=public
finance/**         label=confidential groups=finance  owner=cfo@example.com
legal/             access=legal
product/           owner=@team-product
```

- **Patterns** follow CODEOWNERS and match ignoring case. A slash at the start or in
  the middle anchors a pattern to the root (`/hr`, `finance/**`, `docs/hr`); otherwise
  it matches at any depth. A name covers a file of that name and everything under a
  directory of that name; a trailing `/` (`hr/`) covers only directories.
- **Access:** `label=<label>`, `groups=<a,b>` (needs a label), or `access=<a,b>` for
  `label=confidential groups=<a,b>`. A group list must name at least one group.
- **Owner:** `owner=<one owner>`, the default owner of the documents the line covers;
  frontmatter `owner:` replaces it. A comma list is an error.
- A line declares access, an owner or both. Access and owner each come from the last
  matching line that declares them; an owner never changes access. Content no line
  covers is `unlabeled`.
- Any other key, a key given twice, or a line with neither is an error.

Frontmatter `access:` replaces the path rule for one document (an empty `access:` is
an error); heading attributes (`{#anchor access=finance}`) narrow one section.

## Deployment configuration

The deployment's own configuration: on Cloudflare, the Worker's `vars` and secrets
(`npx wrangler secret put NAME`); on Node, environment variables, secrets included.

| Variable | Meaning |
| --- | --- |
| `KIWI_ORIGIN` | The deployment's https origin, on the default port: the OAuth issuer, with the MCP resource at `<origin>/mcp`. `http://localhost:<port>` or `http://127.0.0.1:<port>` only for local use. |
| `KIWI_CORPUS_NAME` | The corpus it serves (default `default`). |
| `KIWI_FORGE` | `connect` (default), `github-app` or `none`. |
| `KIWI_CONNECT_URL` | Kiwi Connect's origin, with `connect` (the project's: `https://connect.kiwi.cooly.me`). |
| `KIWI_INSTALLATION_ID` | The GitHub App installation on the knowledge repository, with `connect` and `github-app`. |
| `KIWI_GITHUB_APP_ID`, `KIWI_GITHUB_CLIENT_ID` | Your own App's id (or client id) and client id, with `github-app`. |
| `KIWI_REPOSITORY` | The knowledge repository, `owner/name`: builds, PR checks and proposals need it. |
| `KIWI_BRANCH` | The branch whose head is served (default `main`). |
| `KIWI_SHARDS` | Shards each corpus spreads its segments over, 1 to 64 (default 1): builds activate and queries read by it. |
| `KIWI_JURISDICTION` | Cloudflare: `eu`, `us` or `fedramp` creates every Kiwi Durable Object in that jurisdiction; unset or empty for none. Any other value fails every request. Set it before the first deploy with the same `jurisdiction` on the `KIWI_BLOBS` bucket and the `KIWI_JOBS` Workflow; the bucket and each coordinator record it, and a coordinator refuses to serve when it changes. |
| `KIWI_WORKERS_AI` | Cloudflare, with a jurisdiction: `on` keeps Workers AI, which is otherwise off. |

| Secret | Meaning |
| --- | --- |
| `KIWI_CONNECT_KEY` | The deployment's ES256 private key, a P-256 JWK, with `connect`: requests to Connect are signed with it. |
| `KIWI_CONNECT_KEY_NEXT` | The key `kiwi connect` is registering: `/connect/verify` signs with it while it is set and differs from `KIWI_CONNECT_KEY`. `kiwi connect` makes it `KIWI_CONNECT_KEY` once Connect has registered it, then removes it. |
| `KIWI_GITHUB_APP_KEY`, `KIWI_GITHUB_CLIENT_SECRET`, `KIWI_GITHUB_WEBHOOK_SECRET` | Your own App's private key (PEM), client secret and webhook secret, with `github-app`. |
| `KIWI_CURSOR_SECRET` | Optional: the key material cursors are sealed with, at least 32 bytes (a shorter one is refused). Without it, the corpus coordinator generates 32 random bytes once and keeps them, never logged; `kiwi_admin rotate_cursor_key` replaces them, and cursors sealed before still open for a day. Changing the secret ends every cursor in flight. |
| `KIWI_USER_*` | The secrets `.kiwi/kiwi.toml` names. |

The Node process also reads:

| Variable | Meaning |
| --- | --- |
| `KIWI_DATA_DIR` | Where the SQLite files and, with the filesystem store, the blobs live (required). A secret the environment lacks is read, at each use, from the file `<KIWI_DATA_DIR>/secrets/<NAME>` (verbatim, mode 600, owned by the user Kiwi runs as), where `kiwi connect` and `kiwi secret set` write them. A secret file Kiwi may not read stops it at start with exit code 78. |
| `KIWI_S3_BUCKET`, `KIWI_S3_ENDPOINT`, `KIWI_S3_REGION` (default `auto`), `KIWI_S3_PREFIX` | An S3-compatible bucket instead of the filesystem. |
| `KIWI_S3_ACCESS_KEY_ID`, `KIWI_S3_SECRET_ACCESS_KEY` | Its credentials (the key is a secret). |
| `KIWI_EMBED_URL`, `KIWI_EMBED_MODEL`, `KIWI_EMBED_DIMENSIONS` | An OpenAI-compatible embedding endpoint (`POST <url>/embeddings`), its model and vector length (1 to 8192). Without it, answers are lexical. |
| `KIWI_EMBED_API_KEY` | Its bearer key (secret). |
| `KIWI_EMBED_QUERY_PREFIX`, `KIWI_EMBED_DOCUMENT_PREFIX` | Text put before each query and each passage, for models with task prompts. |
| `KIWI_RERANK_URL`, `KIWI_RERANK_MODEL`, `KIWI_RERANK_API_KEY` | A rerank endpoint (`POST <url>/rerank`: `{model, query, documents, top_n}`, as vLLM, TEI and Jina serve), its model and bearer key (secret). |
| `KIWI_INTERNAL_HOSTS` | Comma-separated `host[:port]`s (`[v6]:port`) on a private network every outbound request may reach (no port: 80 and 443); every other request reaches public addresses only. The S3 client and the embedding and rerank clients reach their own endpoint's host and port without it, and no other caller does. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | The deployment's own OpenTelemetry collector, and its headers (`name=value,…`, values URL-encoded). |
| `KIWI_COMPONENTS` | A module whose default export is `(env) => components`, replacing the engine binding; by default the engine's wasm modules in `wasm/` beside the bundle's directory. |

and takes `--port` (0 to 65535, default `8787`; anything else is a usage error) and
`--host` (default `127.0.0.1`) for HTTP, or
`--stdio --principal <id>` (with `--client`, default `cli`) for one person's session over
stdio.

## Endpoints

| Path | Answers |
| --- | --- |
| `/mcp` | MCP over stateless Streamable HTTP, for an OAuth access token or a Kiwi token. |
| `/authorize`, `/oauth/token`, `/oauth/callback` | OAuth 2.1: authorization (straight to sign-in, for a listed client only), tokens, and the sign-in provider's return. |
| `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` | The authorization server's metadata and the resource's (RFC 9728); `scopes_supported` lists the corpus's labels. |
| `/ingest/<corpus>` | Record ingest, for a Kiwi token with `kiwi:ingest:<corpus>`. |
| `/connect/signal`, `/connect/verify` | GitHub's signals (from Kiwi Connect, or your own App's webhook) and Connect's proof of key. A signal is marked received only once its jobs are durable, so a delivery that failed is taken when it is delivered again; while Connect's keys cannot be fetched, a signal is answered `503` with `retry-after`. |
| `/healthz` | `{"ok": true}`. |

Every path but `/mcp` and `/healthz` is rate-limited per client address, and `/mcp` per
principal.

## Credentials and scopes

- **OAuth 2.1** for people's agents: PKCE, client metadata documents (CIMD), audience
  binding to `<origin>/mcp`, rotating refresh tokens. An access token lives an hour; a
  grant idles out after seven days and ends `signin.grant_days` (thirty by default) after
  the sign-in, however often it is refreshed. A refresh checks the person and
  the client against the current governance and the deny-list again. No dynamic client
  registration; only clients listed in `principals.yaml` authorize.
- **Kiwi tokens** (`kiwi_<id>_<secret>`) for autonomous agents and clients without OAuth:
  shown once, stored hashed, scoped, expiring and revocable at once. A person issues their
  own with `kiwi_token` (1 to 90 days); an admin issues an agent's with `kiwi_admin`
  (`issue_token`, 1 to `tokens.agent_max_days` days, ninety by default, never with
  `kiwi:admin`, for a client `principals.yaml` lists, the admin's own by default). A token
  never holds more than the credential that issued it and never outlives it; a personal
  token keeps the issuing credential's client.

| Scope | Grants |
| --- | --- |
| `kiwi:read` | reading whatever the principal and the client may |
| `kiwi:label:<label>` | reading only content with that label |
| `kiwi:propose` | `kiwi_propose` |
| `kiwi:ingest:<corpus>` | writing records to that corpus |
| `kiwi:admin` | `kiwi_admin`, for an admin through a client listed with `admin: true` |

`kiwi_admin` (`action`): `status`, `issue_token`, `list_tokens`, `revoke_token`, `deny` and
`allow` (a `subject` of `principal:<id>`, `client:<id>`, `token:<id>` or
`credential:<grant id>`, for a number of `minutes`), `telemetry` (`pause`, `resume` or
`replay` a destination; a paused destination's events wait on the bus, and a pause
expires after 24 hours), `register_client` (`client_name`, `redirect_uris`; answers the client id to
list), `connect_audit` (every token Kiwi Connect minted for the deployment, and every
registration change), `rotate_cursor_key` (a new generated cursor key; the previous one
opens the cursors it sealed for a day; refused while `KIWI_CURSOR_SECRET` is set, which
the operator rotates instead), and `gaps` (the knowledge gaps, below; `after` and
`limit`, at most 100, default 50).

## Knowledge gaps

A ranked `kiwi_search` that returns nothing records each of its queries as a gap
(`no_results`), and a `kiwi_feedback` verdict of `missing` or `wrong` records its query
(`useful` records none). Gaps are kept in the corpus coordinator, one per query folded to
NFC, lower case and single spaces, with how often each kind occurred, when it was first and
last seen, and the last snapshot. A query tells what its asker was reading, so a gap keeps
the union of every asker's view (the classes each could read), and `kiwi_admin gaps` shows
a gap only to an admin who may read all of them; the others in the page are counted as
`withheld`. Pages come in the order gaps were first seen; `next` is the `after` of the next
page, `null` at the end.

## Operator CLI

The `kiwi` command of the `cooly-kiwi` package operates a deployment. Each release attaches
the package as `cooly-kiwi.tgz`, so

```sh
npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz <command>
```

runs it (`kiwi` below means that command; a pre-release runs from its own tag,
`https://github.com/cooly-me/cooly-kiwi/releases/download/<tag>/cooly-kiwi.tgz`, and `pnpm kiwi
<command>` runs it in a clone). Each command takes `--help`. A command acts on
the deployment of `wrangler.jsonc` in the current directory (`--config <path>` names
another), or with `--env-file <path>` on a Node deployment's environment file
(`--platform cloudflare|node` decides when both could apply). Exit codes: 0 done, 1 failed,
2 a usage error.

| Command | Does |
| --- | --- |
| `kiwi connect [--origin <url>] [--installation <id>] [--repository <owner/name>] [--connect-url <url>] [--data-dir <dir>] [--deploy] [--timeout <seconds>]` | Registers the deployment with Kiwi Connect: GitHub's device flow, the choice of an installation you administer and its repository, a new key as `KIWI_CONNECT_KEY_NEXT`, the forge variables, a wait (default 900 s) until `<origin>/connect/verify` answers with that key, the registration, and only then the key as `KIWI_CONNECT_KEY`, removing `KIWI_CONNECT_KEY_NEXT` (on Cloudflare with `wrangler secret delete`, on Node its file). An origin on a name RFC 2606 reserves (`example.com`, `.org`, `.net`, and the `.example`, `.test`, `.invalid` and `.localhost` names) is refused, as is a Worker configuration whose jurisdictions disagree. `--deploy` runs `wrangler deploy` after writing the variables. |
| `kiwi token create --agent <id> --scopes <a,b> --days <n> [--client <id>]` | Issues an agent's Kiwi token through `kiwi_admin` (within your scopes, at most `tokens.agent_max_days` days and never past your own sign-in, for `--client` or by default the client you sign in with); the token alone on standard output. |
| `kiwi token list [--owner <id>] [--json]`, `kiwi token revoke <id>` | Lists or revokes tokens through `kiwi_admin`. |
| `kiwi secret set <NAME> [--data-dir <dir>]` | Sets a secret from standard input or a prompt without echo: `KIWI_USER_*` (at most 64 characters, the limit of every secret name), `KIWI_GITHUB_APP_KEY`, `KIWI_GITHUB_CLIENT_SECRET`, `KIWI_GITHUB_WEBHOOK_SECRET`, and on Node `KIWI_S3_SECRET_ACCESS_KEY`, `KIWI_EMBED_API_KEY`, `KIWI_RERANK_API_KEY`. On Node it writes `<data dir>/secrets/<NAME>`, owned by the data directory's owner (run it as that user or as root). |
| `kiwi serve [--env-file <path>] [--port 8787] [--host 127.0.0.1]`, `kiwi serve --stdio --principal <id> [--client cli]` | Runs the Node server; the file's variables fill in what the environment lacks. |
| `kiwi upgrade [--tag vX.Y.Z] [--repository <owner/name>] [--allow-unrelated-histories]` | In a clean copy of the repository: fetches the release's tag (default the latest), merges it into a new branch `kiwi-upgrade/<tag>` and prints the release's changes. A copy without Kiwi's history is connected once with `--allow-unrelated-histories` (the release its files are from is recorded as merged). Never deploys; when git cannot merge, it goes back to the branch it started from. |

The `token` commands call `<origin>/mcp` (`--origin`, else `KIWI_ORIGIN` from the
environment, `wrangler.jsonc` or `--env-file`). With `KIWI_ADMIN_TOKEN` set they send it,
and only to an origin named by `--origin` or `KIWI_ORIGIN`. Otherwise they sign the admin
in through the browser, at the deployment's own authorization endpoint, with the CLI's
OAuth client `https://kiwi.cooly.me/cli/client.json` (`--client-id` names another), which
`principals.yaml` lists with `admin: true`.

## Authoring command line

The native `kiwi` CLI is for authors and CI. Each release attaches it for
`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu` and `aarch64-apple-darwin`
(`kiwi-<version>-<target>.tar.gz`, listed in `SHA256SUMS`); `cargo install --path
crates/kiwi-cli` builds it from a clone. `build`, `lint`, `check` and `policy test` take the
corpus directory (default `.`) and:

| Flag | Meaning |
| --- | --- |
| `--worktree` | read the working files instead of the committed tree |
| `--rev <rev>` | read this Git revision (default `HEAD` in a repository) |
| `--store <dir>` | the local blob directory (default `<corpus>/.kiwi/build`) |
| `--as-of <YYYY-MM-DD>` | the date review deadlines are checked against (default the commit's date, or today for a directory) |
| `--json` | print JSON |
| `--embedder hash` | embed passages with the deterministic `hash` embedder (no model; for tests and Kiwi-Bench) |

| Command | Does |
| --- | --- |
| `kiwi build` | builds the snapshot incrementally into the store |
| `kiwi lint` | prints the lint findings; exit code 1 on errors |
| `kiwi check` | checks a snapshot as a pull-request check does: it compiles, its ids are unique, it has no lint errors and the policy passes its tests; exit code 1 otherwise |
| `kiwi policy test` | runs `.kiwi/policy.tests.yaml` against the policy and `principals.yaml` |
| `kiwi query [corpus] [--store dir] --tool <map\|search\|read\|trace\|resource> --request <json> --principal <id> [--client cli] [--channel stdio] [--shards n]` | answers a tool call on the store's snapshot (the one `kiwi build` wrote) as that principal gets it, through the shards and coordinator a server runs |
| `kiwi bench [corpus] [--questions file] [--principals file] [--embedder hash] [--shards n] [--synthetic n]… [--json] [--baseline file]` | Kiwi-Bench: quality per mode on a corpus and its questions, and latency, bytes read and shard memory per tool at synthetic scale points |

## Proposals

`kiwi_propose` needs the `kiwi:propose` scope and a deployment with a forge (`connect` or
`github-app`). It writes a branch and opens a pull request; nothing is written to the main
branch. Who may propose a change to a section, and who may merge without review, are the
policy's `propose` and `merge` actions.

Review is binding only when the repository enforces it: protect `main` so that every
change merges through a pull request, and require CODEOWNERS review for the paths owners
hold.

## Audit records

Every call writes one record to its corpus's audit chain; product events are records of
the same chain. Records are compact JSON, and an optional field is left out when empty,
so a record hashes the same whichever of them it carries. Batches of records are
hash-chained in the corpus's audit shard and their Merkle roots anchored by the corpus
coordinator before the call is answered; anchored batches are archived as NDJSON under
`telemetry/<corpus>/<shard>/<seq>.ndjson` in the blob store and published to the
destinations, each record as a CloudEvent whose `id` is the record's SHA-256, with
`kiwiseq` (the batch, which a replay starts from) and `kiwicorpus`.

A call record (`kind: "call"`, CloudEvent type `kiwi.audit`):

| Field | Present |
| --- | --- |
| `v`, `kind`, `ts`, `call`, `corpus` | always; `call` is the call's id |
| `snapshot` | always: the commit the answer is pinned to, empty when no snapshot was consulted |
| `principal`, `client`, `credential`, `channel` | always; `credential` is `grant:<id>`, `token:<id>` or `stdio`, `channel` is `oauth`, `token` or `stdio` |
| `tool`, `status`, `latency_ms` | always; `status` is `ok`, `refused` or `failed` |
| `ids`, `docs` | the stable ids and document paths of the atoms returned, named or changed (qualified `namespace:id` when the call read several corpora); only ever of atoms the caller can see |
| `results`, `blocked`, `tokens`, `budget` | items returned, matches withheld by the policy (a count only), tokens of the answer, the budget applied |
| `degraded` | when the answer fell back to lexical search (the same call also emits a `kiwi.ai.degraded` event naming the corpora it degraded) |
| `corpora` | when the call read several corpora (a repository and its record corpora): each corpus's `namespace`, its `sections`, `blocked` and `degraded` |
| `queries` | only with `[telemetry] record_requests` |
| `reference` | on a `failed` call: the reference the caller was given |
| `reason` | on a `refused` call: why, in a word |

An event record (`kind: "event"`) has `v`, `ts`, `corpus`, `type` (for example
`kiwi.build.published`, `kiwi.token.expiring`, `kiwi.token.revoked`,
`kiwi.connect.token_minted`) and `data`. Records never hold content.

## Pinned citations

`kiwi://atom/{id}@{rev}` names a snapshot in full or by at least seven hex digits (after
`dir:` for a directory snapshot); the id is percent-encoded in the URI (`guide%2Fa`). A
server reads it in the newest snapshot its corpus published for that commit, under the
current policy; a prefix two published commits share names neither. A server of a commit serves the snapshots of that
commit's ancestors only, never another branch or a directory snapshot; a server of a
directory serves directory snapshots only.
