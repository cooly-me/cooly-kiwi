# Configuration reference

Everything a corpus and a deployment are configured with. The governance files live in the
knowledge repository and are read from the same snapshot as the documents they govern; the
deployment's variables and secrets live on the Worker or in the Node process's environment.
[deploy.md](deploy.md) sets a deployment up step by step; [design.md](design.md) explains why
each rule is what it is.

## Contents

- [Files of a corpus](#files-of-a-corpus)
- [Frontmatter](#frontmatter)
- [Heading attributes](#heading-attributes)
- [KIWIOWNERS](#kiwiowners)
- [.kiwi/kiwi.toml](#kiwikiwitoml)
- [.kiwi/principals.yaml](#kiwiprincipalsyaml)
- [.kiwi/policy.cedar and its tests](#kiwipolicycedar-and-its-tests)
- [Deployment variables](#deployment-variables)
- [Secrets](#secrets)
- [Endpoints](#endpoints)
- [Credentials and scopes](#credentials-and-scopes)
- [Tools](#tools)
- [Audit records and events](#audit-records-and-events)
- [Operator CLI](#operator-cli)
- [Authoring CLI](#authoring-cli)

## Files of a corpus

| Path | Holds |
| --- | --- |
| `KIWIOWNERS` | access and the default owner by path |
| `.kiwi/kiwi.toml` | the corpus's configuration; every key optional |
| `.kiwi/principals.yaml` | people, agents, clients and admins |
| `.kiwi/policy.cedar` | the Cedar policy |
| `.kiwi/policy.tests.yaml` | the policy's unit tests |
| `.kiwi/build/` | the authoring CLI's local store (segments, manifests, the compile cache, `HEAD`); add it to `.gitignore` |

Every other `.md` file is a document. Every snapshot carries the five governance files as
bytes, so an answer is always judged by the governance of the snapshot it reads. Section
bodies are read with LF line endings whatever the file uses.

## Frontmatter

Every key is optional. Any other key is an error, so a misspelt `access` can never leave a
document under a broader rule. Lists accept a single value too (`implements: PRD-001`).

| Key | Type | Meaning |
| --- | --- | --- |
| `id` | string | Document id, unique in the corpus ignoring case (`RFC-042`). |
| `type` | string | `vision`, `prd`, `rfc`, `adr`, `runbook`, `standard`, `glossary` or your own, folded to lowercase; default `doc`. Only `glossary` compiles differently. |
| `status` | string | `draft` (default), `review`, `approved` or `deprecated`, ignoring case; anything else fails the build. |
| `owner` | string | One owner (`"@team-payments"`, `@org/team`, an e-mail); replaces the `KIWIOWNERS` default. |
| `review_by` | date | `YYYY-MM-DD`; past it (against the snapshot's date) atoms carry `review_overdue`. |
| `summary` | string | One sentence: the L1 of the document's first atom. |
| `title` | string | Replaces the H1 as the document's title. |
| `implements`, `supersedes`, `decided_by`, `depends_on`, `amends`, `amended_by` | ids | Typed edges to other documents. `amends` and `amended_by` must answer each other. |
| `code` | globs | Code paths the document governs (`services/payment/**`). |
| `tags` | list | Free tags, filterable. |
| `access` | map or string | `{ label: internal, groups: [eng] }`, or a group name for `{ label: confidential, groups: [<name>] }`; replaces the `KIWIOWNERS` rule. An empty `access:` is an error. |

Frontmatter opens with `---` on the first line (after an optional byte order mark) and must be
closed. In a `glossary` document, each section directly under the root defines a term, and a
first paragraph `Aliases: a, b` (or `Alias:`) adds aliases.

## Heading attributes

```markdown
## Pricing {#pricing access=finance}
## Payouts {#payouts label=confidential groups=finance,legal}
```

`{#anchor}` fixes the atom's id (`path#anchor`) whatever the title says; on the H1 it names
the document's root. `access=<a,b>` is `label=confidential groups=<a,b>`. Attributes
**narrow** a section: it is readable only by someone who may read its document and every
narrowing above it. Attributes on the H1 narrow the whole document. Unknown or repeated keys,
attributes that do not close the heading line, and anchors or access on headings inside
quotes, lists or footnotes are errors.

A section without an anchor gets its heading's slug, numbered (`notes-1`) among sections of
the same access chain; the parts of a section split for size get `~2`, `~3` (`#decision~2`).

## KIWIOWNERS

One rule per line: a path pattern, then declarations. `#` starts a comment.

```text
# pattern          declarations
*                  label=internal  owner=@team-docs
/vision.md         label=public
finance/**         label=confidential groups=finance  owner=cfo@example.com
legal/             access=legal
product/           owner=@team-product
```

- **Patterns** follow CODEOWNERS and match ignoring case. A slash at the start or in the
  middle anchors a pattern to the root (`/hr`, `finance/**`, `docs/hr`); otherwise it matches
  at any depth. A bare name covers a file of that name and everything under a directory of
  that name; a trailing `/` (`hr/`) covers only directories.
- **Access:** `label=<label>`, `groups=<a,b>` (needs a label), or `access=<a,b>` for
  `label=confidential groups=<a,b>`; with both `label=` and `access=`, the label is the one
  given. Labels and groups are letters, digits, `-` and `_`.
- **Owner:** `owner=<one owner>`, the default owner of the documents the line covers. A comma
  list is an error.
- Access and owner each come from the last matching line that declares them; a line with
  only `owner=` changes no access. Content no line covers is `unlabeled`.
- Any other key, a key given twice, or a line with neither access nor owner is an error.

## .kiwi/kiwi.toml

The engine reads `[corpus]` and `[atoms]`; the server reads `[retrieval]`, `[signin]`,
`[telemetry]`, `[tokens]` and `[records]` when it serves the snapshot. The engine checks the
server's tables with the server's own rules, so `kiwi check`, a pull request's check and a
build refuse a file the server would refuse. An unknown key, or an entry that is not valid,
is an error: nothing is left out.

A secret these tables name (`client_secret`, `headers_secret`, a webhook's `secret`) is the
**name** of a deployment secret matching `KIWI_USER_[A-Z0-9_]{1,54}`; no platform or adapter
secret has that prefix, so governance can never point at the deployment's own keys.

### [corpus] and [atoms]

| Key | Default | Meaning |
| --- | --- | --- |
| `corpus.namespace` | `default` | The corpus's name in federated ids (`acme:adr/adr-005`): 1 to 63 lowercase letters, digits, `-` or `_`, starting with a letter or digit; `code` is reserved. |
| `atoms.min_tokens` | `50` | Sections below this merge into their parent (same access only). |
| `atoms.max_tokens` | `800` | Sections above this split at paragraphs; at least 64 and above `min_tokens`. |

A change to `[atoms]` changes every compile key, so it rebuilds every document; a change to
the server's tables compiles no document, but any change to `kiwi.toml` compiles the record
corpora's records again.

### [retrieval]

| Key | Default | Range | Meaning |
| --- | --- | --- | --- |
| `map_budget` | `4000` | 50 to 32,000 | `kiwi_map` tokens when a call names none. |
| `search_budget` | `1000` | 50 to 32,000 | `kiwi_search` tokens for each query when a call names none. |
| `search_limit` | `10` | 1 to 50 | `kiwi_search` results for each query when a call names none. |
| `read_budget` | `12000` | 50 to 32,000 | `kiwi_read` tokens, and a literal page's, when a call names none. |
| `hidden` | `invisible` | `invisible`, `stub` | How atoms the caller may not see are shown: not at all, or as stubs that name the owner, with `redacted` counts. |
| `rrf_k` | `60` | 0 to 10,000 | The `k` of the reciprocal rank fusion of each query's own lists (its tiers); the queries' rankings are then fused with a `k` of 5. |
| `approved_boost` | `1.02` | 0 to 1,000 | Score multiplier, within each query's ranking, for atoms of approved documents. |
| `lexical_weight` | none | 0 to 1 | The lexical share of a convex fusion of the lexical and dense lists; none fuses them by rank. |
| `rerank_top_k` | `0` | 0 to 200 | Results from the top a reranker reorders; 0 is off. |
| `rerank_margin` | `1.5` | 0 to 1,000 | The rerank is skipped when the first fused score is this many times the second's. |
| `exact_weight` | `0.25` | 0 to 1,000 | The weight of a query word's exact form, with its diacritics, added to its folded form's. |
| `bigram_weight` | `0` | 0 to 1,000 | The weight of a query's Vietnamese syllable bigrams. |

### [signin]

| Key | Default | Meaning |
| --- | --- | --- |
| `provider` | `github` | `github` (through the deployment's forge: Kiwi Connect or its own App) or `oidc`. There is no page to choose on, so a deployment uses one. |
| `grant_days` | `30` | How long a sign-in (an OAuth grant) lasts, 1 to 365 days from when the person signed in, however often it is refreshed; nothing it issues outlives it but an agent's token, which `[tokens] agent_max_days` bounds instead. Lowered below a grant's age, it ends that grant at its next refresh. |
| `oidc.issuer` | | The OIDC issuer, an https URL equal to the `issuer` of its discovery document (required with `oidc`). |
| `oidc.client_id` | | The deployment's client id at that issuer, 1 to 512 characters (required with `oidc`). |
| `oidc.client_secret` | none | The name of the secret holding its client secret. |
| `oidc.scopes` | `["openid", "email"]` | At most 16 scopes of 1 to 64 characters. |

A GitHub sign-in matches a principal by GitHub's numeric user id, or by a verified e-mail for
an entry without a `github` id; an OIDC sign-in matches by verified e-mail.

### [telemetry]

| Key | Default | Meaning |
| --- | --- | --- |
| `record_requests` | `false` | Call records carry the call's queries. Query text can itself be confidential: it then reaches every destination. |
| `archive` | `true` | Keep the NDJSON archive of audit batches in the blob store, which `kiwi_admin` replays from. |
| `otlp.endpoint` | none | An OpenTelemetry collector (https) for metrics. |
| `otlp.headers_secret` | none | The name of a secret holding its headers, `name=value,name=value`. |
| `webhooks.<name>.url` | | A webhook destination (https). `<name>` starts with a lowercase letter, then up to 63 lowercase letters, digits, `-` and `_`. |
| `webhooks.<name>.secret` | | The name of its Standard Webhooks secret (`whsec_…`), required. |
| `webhooks.<name>.events` | `["kiwi.*"]` | 1 to 32 patterns: `kiwi.audit` for call records, an event type such as `kiwi.build.published`, or a prefix such as `kiwi.build.*`. |
| `webhooks.<name>.batch` | `50` | Records per request, 1 to 100. |

```toml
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

Each destination is delivered on its own: CloudEvents 1.0 in batches
(`application/cloudevents-batch+json`), signed with `webhook-id`, `webhook-timestamp` and
`webhook-signature`, at least once, retried with backoff (twelve attempts over about 27
hours), and idempotent by event id.

### [tokens]

| Key | Default | Meaning |
| --- | --- | --- |
| `agent_max_days` | `90` | The longest an agent's Kiwi token lives, 1 to 365 days: when an admin issues it, and each time it rotates. |

### [records]

`[records.<corpus>]` declares a [record corpus](design.md#record-corpora-and-federation) fed
through the ingest API. `<corpus>` is 1 to 128 letters, digits, `.`, `-` and `_` (not starting
with `.`), different from the repository corpus's name: a build or a pull request's check
of a `kiwi.toml` that names it fails.

| Key | Default | Meaning |
| --- | --- | --- |
| `prefixes` | (required) | 1 to 64 path prefixes, each ending in `/`; every record path is a `.md` path under one of them. |
| `max_rows` | `100000` | The most records a reconcile session may count, 1 to 10,000,000. |

## .kiwi/principals.yaml

```yaml
principals:
  - id: alice                   # the Cedar principal Kiwi::User::"alice"
    name: Alice (engineering)   # display name
    groups: [eng, staff]        # each a Cedar parent Kiwi::Group::"<group>"
    sso: true                   # may sign in
    github: 583231              # GitHub's numeric user id
    emails: [alice@acme.test]   # verified e-mails she signs in with
  - id: release-bot
    kind: agent                 # an autonomous agent (default kind: person)
    owner: alice                # the person answerable for it (required for an agent)
    groups: [eng]
clients:                        # the only clients that sign anyone in
  - id: https://claude.ai/oauth/claude-code-client-metadata
                                # a CIMD URL, or an id kiwi_admin registered; no labels: no limit
    admin: true                 # may carry kiwi:admin for an admin (default false)
  - id: summarizer
    labels: [public, internal]  # the most this client reads, for anyone
default_client:
  labels: []                    # the grant of a credential naming no listed client
admins: [alice]                 # people who administer the deployment
```

- A person signs in only with `sso: true`, matched by `github` or a verified e-mail. An agent
  never signs in (no `sso`, `github` or `emails`), and its `owner` is a person listed here; a
  person has no `owner`.
- Ids, GitHub ids, e-mails (ignoring case) and client ids are unique. `plugin:` ids are
  reserved for models, and `(unidentified)` and `plugin` for clients.
- Every admin is a listed person. `default_client`, when present, gives its `labels`.
- `kiwi:admin` reaches a client only when its entry says `admin: true`, and only through a
  loopback redirect (`http://127.0.0.0/8`, `localhost` or `[::1]`, any port): such a client is
  described by a document its publisher can change, so a request for `kiwi:admin` with any
  other redirect is refused before anyone signs in.

## .kiwi/policy.cedar and its tests

The policy must validate, in Cedar's strict mode, against this schema; a policy that names
any other attribute, action or entity type is refused when the snapshot is built:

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

| Value | Is |
| --- | --- |
| `principal.kind` | `person`, `agent`, or `unknown` for an id the directory does not list |
| `context.client` | the listed client's id; `(unidentified)` for a credential that names no listed client; `plugin` for a model |
| `context.channel` | `oauth` (a person's sign-in), `token` (a Kiwi token), `stdio` (a local session), `network` (a model of the deployment), `local` (the authoring CLI's `hash` embedder) |

Nothing is readable unless a `permit` matches and no `forbid` does. `propose` and `merge` are
asked only of sections the caller may also `read`. The embedder is the principal
`plugin:embedder` and the reranker `plugin:reranker`, with the client `plugin`: a `permit` on
`context.client == "plugin"` decides what each model may be sent.

`.kiwi/policy.tests.yaml` holds the policy's unit tests, which `kiwi policy test` and
`kiwi check` run:

```yaml
tests:
  - { name: staff read internal, principal: alice, label: internal, expect: allow }
  - { name: client grant narrows, principal: fiona, client: summarizer, label: confidential, groups: [finance], expect: deny }
  - { name: no restricted over stdio, principal: erin, channel: stdio, label: restricted, groups: [exec], expect: deny }
  - { name: embedder gets public, principal: "plugin:embedder", channel: network, label: public, expect: allow }
```

A case names `name`, `principal`, `label` and `expect` (`allow` or `deny`), and optionally
`groups`, `client`, `channel` (default `stdio`) and `action` (default `read`). A case without
`client` is asked with the client `test`. A `plugin:<name>` case is asked as that model: on
`network`, or `local` (which the default `stdio` means), with no `client` and only `read`.

## Deployment variables

On Cloudflare these are the Worker's `vars`; on Node, environment variables. Values are read
at start.

| Variable | Default | Meaning |
| --- | --- | --- |
| `KIWI_ORIGIN` | (required) | The deployment's https origin on the default port: the OAuth issuer, with the MCP resource at `<origin>/mcp`. `http://localhost:<port>` and `http://127.0.0.1:<port>` only for local use. |
| `KIWI_CORPUS_NAME` | `default` | The corpus it serves. |
| `KIWI_FORGE` | `connect` | `connect` (Kiwi Connect), `github-app` (your own App) or `none` (no builds from GitHub, no proposals, no GitHub sign-in). The Cloudflare template sets `none` until `kiwi connect` runs. |
| `KIWI_CONNECT_URL` | | Kiwi Connect's origin, with `connect` (`https://connect.kiwi.cooly.me`). |
| `KIWI_INSTALLATION_ID` | | The GitHub App installation on the knowledge repository, with `connect` and `github-app`. |
| `KIWI_GITHUB_APP_ID`, `KIWI_GITHUB_CLIENT_ID` | | Your own App's id (or client id) and client id, with `github-app`. |
| `KIWI_REPOSITORY` | | The knowledge repository, `owner/name`: builds, checks and proposals need it. |
| `KIWI_BRANCH` | `main` | The branch whose head is served. |
| `KIWI_SHARDS` | `1` | Shards each corpus spreads its segments over, 1 to 64. Answers do not depend on it. With one, a read runs on its shard in one round trip. |
| `KIWI_EMBEDDER` | `off` | An optional adapter, off by default, that adds a dense tier beside the lexical tiers: `off` (answers are lexical and no text reaches a model), `workers-ai` (Cloudflare) or `openai` (Node, the endpoint `KIWI_EMBED_URL` names). Kiwi is built for agents that send several keyword queries per call and answers them fully without it. Changing it on a running deployment (on, off or another model) needs no commit and no admin step: a query uses the served snapshot's vectors only when they are of the configured model and dimensions, so turning it off or changing the model makes answers lexical at once, never mixing two models' vectors; the next reconcile tick (every five minutes) starts a backfill of the served snapshot to the configured embedder (its vectors written again from its segments, nothing compiled), and dense answers follow once it is published. |
| `KIWI_RERANKER` | `off` | An optional adapter, off by default: `off` (the fused order stands), `workers-ai` (Cloudflare) or `openai` (Node, `KIWI_RERANK_URL`). It is called per search and keeps nothing in a snapshot, so a change takes effect on the next call. |
| `KIWI_SERVER_TIMING` | `off` | `on` adds a `Server-Timing` header to every response: each phase of the request (the coordinator's session, governance, the snapshots, the read on the shard or each round's calls, the audit append) with its milliseconds and count, and the isolate cache's hits and misses. It names phases only, never a principal or a query; MCP answers are then sent whole rather than streamed. |

Cloudflare only:

| Variable | Meaning |
| --- | --- |
| `KIWI_LOCATION_HINT` | Where every Kiwi Durable Object is created: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr` or `me`, near the people who read the knowledge base. Unset to create each near the first request that names it. Set before the first deploy, with the `KIWI_BLOBS` bucket created in the same location; it places only objects not yet created, and a jurisdiction wins over it ([deploy.md](deploy.md#2-choose-where-data-lives-optional)). |
| `KIWI_AI_GATEWAY` | An AI Gateway's id on the account: every Workers AI call goes through it, cached for a week. |
| `KIWI_JURISDICTION` | `eu`, `us` or `fedramp`: every Kiwi Durable Object is created and stores its data in that jurisdiction. Unset for none; any other value fails every request. Set before the first deploy, with the same `jurisdiction` on the `KIWI_BLOBS` bucket and the `KIWI_JOBS` Workflow ([deploy.md](deploy.md#2-choose-where-data-lives-optional)). |
| `KIWI_WORKERS_AI` | With a jurisdiction, `on` keeps Workers AI, which is otherwise off. |

Node only:

| Variable | Default | Meaning |
| --- | --- | --- |
| `KIWI_DATA_DIR` | (required; `<source>/.kiwi/build/serve` with `KIWI_SOURCE`) | Where the SQLite files, the secret files and, without S3, the blobs live. |
| `KIWI_SOURCE` | none | The absolute path of a local Git repository's top directory to serve instead of one on GitHub (`kiwi serve --corpus <dir>`): its checked-out commit is built on start and whenever it changes. The forge is then `none` (any other `KIWI_FORGE` is refused): no proposals, pull-request checks or GitHub sign-in. `KIWI_ORIGIN` defaults to `http://localhost:<port>`. ([deploy.md](deploy.md#serve-a-local-repository)) |
| `KIWI_S3_BUCKET`, `KIWI_S3_ENDPOINT`, `KIWI_S3_REGION`, `KIWI_S3_PREFIX` | region `auto` | An S3-compatible bucket for the blobs, addressed path-style. With a bucket, the endpoint and both keys are required. |
| `KIWI_S3_ACCESS_KEY_ID` | | Its access key id (the secret key is a [secret](#secrets)). |
| `KIWI_EMBED_URL`, `KIWI_EMBED_MODEL`, `KIWI_EMBED_DIMENSIONS` | none | An OpenAI-compatible embedding endpoint (`POST <url>/embeddings`), its model and vector length (1 to 8192), required together with `KIWI_EMBEDDER=openai`, and refused without it. |
| `KIWI_EMBED_QUERY_PREFIX`, `KIWI_EMBED_DOCUMENT_PREFIX` | empty | Text put before each query and each passage, for models with task prompts (e5's `query: `). |
| `KIWI_RERANK_URL`, `KIWI_RERANK_MODEL` | none | A rerank endpoint (`POST <url>/rerank`, `{model, query, documents, top_n}` as vLLM, TEI and Jina serve) and its model, required together with `KIWI_RERANKER=openai`, and refused without it. |
| `KIWI_INTERNAL_HOSTS` | none | Comma-separated `host[:port]`s (`[v6]:port`; no port means 80 and 443) on a private network that any outbound request may reach. Every other request reaches public addresses only; the S3, embedding and rerank clients reach their own endpoints without it. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | none | The deployment's own OpenTelemetry collector, and its headers (`name=value,…`, values URL-encoded). |
| `KIWI_COMPONENTS` | the bundled engine | A module whose default export is `(env) => components`, replacing the engine binding. |

[`deploy/node/kiwi.env.example`](../deploy/node/kiwi.env.example) is an environment file to
start from.

## Secrets

On Cloudflare, Worker secrets (`kiwi secret set NAME`, or `npx wrangler secret put NAME`). On
Node, a variable of the name, or else the file `<KIWI_DATA_DIR>/secrets/<NAME>` (verbatim,
mode 600, owned by the user Kiwi runs as), which `kiwi connect` and `kiwi secret set` write.
`KIWI_USER_*` secrets are read at each use; the others are read when the process first needs
them, so a changed one takes a restart. A secret file Kiwi may not read stops the Node server
at start (exit code 78 for `kiwi-node.mjs`).

| Secret | Meaning |
| --- | --- |
| `KIWI_CONNECT_KEY` | The deployment's ES256 private key, a P-256 JWK, with `connect`: requests to Connect are signed with it. |
| `KIWI_CONNECT_KEY_NEXT` | The key `kiwi connect` is registering; `/connect/verify` signs with it while it is set and differs from `KIWI_CONNECT_KEY`. `kiwi connect` removes it once it is `KIWI_CONNECT_KEY`. |
| `KIWI_GITHUB_APP_KEY`, `KIWI_GITHUB_CLIENT_SECRET`, `KIWI_GITHUB_WEBHOOK_SECRET` | Your own App's private key (PEM), client secret and webhook secret, with `github-app`. |
| `KIWI_CURSOR_SECRET` | Optional key material for sealing cursors, at least 32 bytes. Without it the corpus coordinator generates 32 random bytes once and keeps them, and `kiwi_admin rotate_cursor_key` replaces them (cursors sealed before still open for a day); while it is set, `rotate_cursor_key` is refused. Changing the secret ends every cursor in flight. Set it with `wrangler secret put` or, on Node, its file; `kiwi secret set` does not take it. |
| `KIWI_S3_SECRET_ACCESS_KEY`, `KIWI_EMBED_API_KEY`, `KIWI_RERANK_API_KEY` | Node: the S3 secret key, and the embedding and rerank endpoints' bearer keys. |
| `KIWI_USER_*` | The secrets `.kiwi/kiwi.toml` names. |

## Endpoints

| Path | Answers |
| --- | --- |
| `/mcp` | MCP over stateless Streamable HTTP, for an OAuth access token or a Kiwi token. |
| `/authorize`, `/oauth/token`, `/oauth/callback` | OAuth 2.1: authorization (straight to sign-in, for a listed client only), tokens, and the sign-in provider's return. |
| `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` | The authorization server's metadata and the resource's (RFC 9728); `scopes_supported` lists the corpus's labels. |
| `/ingest/<corpus>` | Record ingest, for a Kiwi token with `kiwi:ingest:<corpus>`. |
| `/connect/signal`, `/connect/verify` | GitHub's signals (from Kiwi Connect, or your own App's webhook), and Connect's proof of key. A signal is marked received only once its jobs are durable, so one that failed is taken when it is delivered again; while Connect's keys cannot be fetched, a signal is answered `503` with `retry-after`. |
| `/healthz` | `{"ok": true}`. |
| `/` | `{"name": "kiwi", "mcp": "<origin>/mcp"}`. |

On Cloudflare, `/mcp` is rate-limited to 300 requests a minute per principal and every other
path but `/healthz` per client address (`KIWI_RATE_LIMIT`); a Node deployment leaves rate
limits to its proxy. On Cloudflare another Worker on the account can also ingest records over
RPC through the `KiwiIngest` entrypoint, naming a principal of `principals.yaml`:
`env.KIWI.ingest("tickets", "sync-bot", {op: "write", records: [...]})`.

## Credentials and scopes

- **OAuth 2.1** for people's agents: PKCE, client metadata documents (CIMD), audience binding
  to `<origin>/mcp`, rotating refresh tokens. An access token lives an hour; a grant ends when
  it goes seven days without a refresh, and `[signin] grant_days` (30 by default) after the
  sign-in that made it, however often it is refreshed. Every refresh checks the person and the client against
  the served governance and the deny-list again. Only clients listed in `principals.yaml`
  authorize.
- **Kiwi tokens** (`kiwi_<id>_<secret>`) for autonomous agents and clients without OAuth:
  shown once, stored hashed, scoped, expiring and revocable at once.
  - A **personal token** (`kiwi_token`, 1 to 90 days) is issued from a listed client, which it
    keeps; its scopes are within the issuer's, and it never outlives the credential that
    issued it (one issued from an OAuth sign-in, the grant's end).
  - An **agent token** (`kiwi_admin issue_token` or `kiwi token create`) is for a principal
    with `kind: agent`, bounded by the admin who issues it: scopes within the admin's but
    never `kiwi:admin`, a listed client (the one the admin names, else the admin's own), and
    1 to `[tokens] agent_max_days` days (90 by default), however soon the admin's own
    sign-in ends. It records that admin as its **issuer**, and the credential it was issued
    through, and answers to them on every use: it stops once the issuer is no longer an
    admin of the served `principals.yaml`, while the issuer is denied (`principal:<id>`),
    when that credential is denied (`credential:<grant or token id>`) or, for a token, revoked
(revoking a token revokes for good every agent token issued through it, with its family),
    at its expiry, when it is revoked or denied, or when its agent, the agent's `owner` or its
    client leaves `principals.yaml`. While a deployment switches to a release that records
    issuers, a token its older coordinator stores without one keeps the earlier bound, the
    admin's own credential.
  - An agent **rotates its own token** with no person: `kiwi_token` `action: "rotate"`
    (`kiwi token rotate`) answers a new token for the same agent, client, scopes and issuer,
    living `agent_max_days` from then. The token presented keeps working for a day, so what
    holds it in flight finishes, and never rotates again. After its day it is **retired**:
    refused like an expired token (401, reason `token_retired`) and noted once a day
    (`kiwi.token.retired_presented`, a warning once a later token of its chain has been
    used), a stale holder rather than a theft, so its successor keeps working. Presented to
    `rotate` again, before or after its day, once a later token of its chain has been used,
    it revokes the whole chain of tokens rotated from the same first one (its family) as a
    suspected theft (`kiwi.token.reused`, an error; the answer is 401 `token_reused` once it
    no longer works): whoever went on with the chain is not its holder. A rotation whose
    answer was lost is repeated with the same token while the new one is unused; that one is
    then superseded (`kiwi.token.rotated` names it), and since its holder never received it,
    presenting it at all revokes the family (`kiwi.token.superseded_presented`). A token a rotation made
    rotates again a day later at the earliest, and revoking any token of a family revokes
    all of it.
  - An agent token issued before Kiwi recorded issuers keeps the rule it was issued under
    (it does not depend on its issuer) until it expires; its rotation records the agent's
    `owner` as the issuer while that person is an admin, and is refused otherwise.
  - Every use re-checks a token against the served `principals.yaml`: a person's token stops
    once its person is gone or no longer has `sso: true`, and any token once its client is no
    longer listed.

| Scope | Grants |
| --- | --- |
| `kiwi:read` | reading whatever the principal and the client may |
| `kiwi:label:<label>` | reading content with that label only; with no `kiwi:read` and no label scope, a credential reads nothing |
| `kiwi:propose` | `kiwi_propose` |
| `kiwi:ingest:<corpus>` | writing records to that corpus |
| `kiwi:admin` | `kiwi_admin`, for an admin through a client listed with `admin: true` |

## Tools

Every tool's arguments are validated before anything runs; an unknown argument is an error.
Ids are atom ids (`path#anchor`), document paths or document ids (`ADR-005`), at most 512
characters, qualified `namespace:id` when a server answers several corpora. Budgets are
tokens, 50 to 32,000. The answers of `kiwi_map`, `kiwi_search`, `kiwi_read` and `kiwi_trace`
carry `snapshot`, and `snapshots` per corpus when federated. Map, ranked search, read and
literal answers carry `budget` (`limit`, `used`); map, ranked search, read and trace answers
carry `warnings` where they apply (`review_overdue`, `unapproved`, `deprecated`, `redirected`,
`degraded` with its tier `bm25`, `vec` or `rerank`); map, ranked search and read answers carry
`redacted` in stub mode.

A refused call is a tool error whose text says why and what to do, with `structuredContent`
`{"error": <reason>, "message": <text>}`: for example `no_snapshot` (nothing is built yet),
`insufficient_scope`, `not_enabled` (no proposals without a forge), `unknown_principal` (a
stdio session's principal is not in the served `principals.yaml`). Before the first snapshot,
HTTP has no governance to resolve a credential against, so `/mcp` answers the usual `401`
challenge; an accepted request while no snapshot is served gets `503` with
`{"error": "no_snapshot", "message": …}`, the same code a stdio call is refused with.

### kiwi_map

| Argument | Default | Meaning |
| --- | --- | --- |
| `scope` | the whole corpus | An atom id or a path prefix (`adr/`). |
| `depth` | `2` | Tree depth below the scope, 1 to 4. |
| `budget` | `map_budget` | |

Answers `scope`, `nodes` (each `id`, `title`, `doc`: the type and status on a document's
root; `summary` while the budget lasts; `children`) and `omitted`.

### kiwi_search

| Argument | Default | Meaning |
| --- | --- | --- |
| `queries` | | 1 to 8 queries the agent writes (keywords, synonyms, ids, a one-line hypothetical answer), each at most 512 characters. |
| `filters` | none | `type`, `status`, `owner` (each up to 16 values), `tags` (up to 32), `path` (a prefix), `namespace` (up to 16 corpora); a filter matches any of its values. |
| `limit` | `search_limit` | Results for each query, 1 to 50. |
| `budget` | `search_budget` | Tokens for each query. |
| `literal` | | Instead of `queries`: an exact string, at most 512 characters. |
| `ignore_case` | `false` | With `literal`: compare the lowercase of both. |
| `after` | | With `literal`: the cursor where the previous page stopped (`next.after`). |

A ranked search answers `results` (each `id`, `level`, `title`, `summary`, `status`, `score`
and `why`: the tiers that found it) and `omitted`. A literal search answers `matches` (each
`id`, `line` counted in the section's text, and `text`, the line cut to 240 characters around
the match) and, when the page is full, `next`: the arguments of the call that lists on, to
send as they are.

### kiwi_read

| Argument | Default | Meaning |
| --- | --- | --- |
| `ids` | | 1 to 20 ids; each is read with everything under it. |
| `level` | `L2` | `L0`, `L1` or `L2`. |
| `context` | `none` | `parent`, `siblings` or `children`: the neighbours' titles. |
| `budget` | `read_budget` | |
| `after` | | The cursor where the previous read stopped (`more.next.after`). |

Answers `atoms` (each `id`, `title`, `level`, `text`, `tokens`, `type`, `status`, `owner`,
`review_by`, `cite`, `links`, `context`, and `sections`, the atoms its text holds),
`not_found`, in stub mode `hidden`, and `more` when the budget cut it: `sections` and
`tokens` left out, `left_out`, and `next`, the arguments of the read that continues.

### kiwi_trace

| Argument | Default | Meaning |
| --- | --- | --- |
| `id` | | The start atom. |
| `relation` | `typed` | `implements`, `supersedes`, `decided_by`, `depends_on`, `amends`, `amended_by`, `code` or `mentions`; `typed` follows every kind but `mentions`, `any` all. |
| `direction` | `both` | `out`, `in` or `both`. |
| `depth` | `3` | Hops, 1 to 6. |

Answers `root`, `nodes` (each `id`, `title`, `type`, `status`, `hops`; at most 200) and
`edges` (`from`, `rel`, `to`).

### kiwi_propose

Needs `kiwi:propose` and a deployment with a forge.

| Argument | Meaning |
| --- | --- |
| `changes` | 1 to 20 changes, each `{section, content}` (a new body for one section), `{path, set}` (frontmatter keys to set; `null` removes one), `{path, content}` (a whole file to create or replace, at most 200,000 characters) or `{path}` (a file to delete). |
| `rationale` | Why the change is needed, for reviewers; at most 10,000 characters. |
| `title` | The pull request's title, at most 256 characters. |

Answers `proposal` (`link`, `number`, `branch`, `base`, `title`, `merge`, `owner_review`,
`files`) and `lint`, the findings on the caller's view (each `severity`, `rule`, `id`,
`message`). `merge` is `direct` when the caller may merge without review, else `review`;
`owner_review` is true when the pull request opened as a draft for the owners of hidden
content.

### kiwi_feedback

| Argument | Meaning |
| --- | --- |
| `query` | The query or question the feedback is about, at most 2,000 characters. |
| `ids` | Up to 20 ids it concerns; only the atoms the caller may read are recorded, by their own ids. |
| `verdict` | `useful`, `wrong` or `missing`. |
| `note` | At most 2,000 characters. |

`missing` and `wrong` record a knowledge gap for the query, as does a ranked search that no
word, id or term matched. Feedback never counts toward `kiwi.tool.empty_results`. Gaps are kept per query (folded to NFC, lower case and single
spaces, at most 512 characters) with their counts by kind and the union of their askers'
views.

### kiwi_token

A person's own Kiwi tokens: `action` `issue` (`scopes`, 1 to 32, each within the caller's;
`expires_in_days`, 1 to 90, required; `client`, which must be the caller's), `list`, or
`revoke` (`id`, 24 hex digits). The token is shown once, in the answer to `issue`.

`rotate`, called with an agent's Kiwi token (any scope it holds), answers a new token for
the same agent, client, scopes and issuer, living `[tokens] agent_max_days` from now, with
`replaces` and `replaced_works_until` (the presented token's end, a day on). It is refused
for any other credential (`not_an_agent_token`), for a token a rotation made less than a day
ago (`rotated_recently`), and for a token already rotated whose successor is in use
(`token_reused`: the family is revoked).

### kiwi_admin

Listed only for an admin whose credential carries `kiwi:admin`.

| `action` | Arguments | Does |
| --- | --- | --- |
| `status` | | The origin, the served snapshot, the forge, the telemetry destinations. |
| `issue_token` | `agent`, `scopes` (1 to 32, within the admin's, never `kiwi:admin`), `expires_in_days` (1 to `[tokens] agent_max_days`), `client` (a listed client; default the admin's) | Issues an agent's token, with the admin as its issuer. |
| `list_tokens` | `owner` | Lists tokens, all or one owner's, with each one's `issuer`, `issued_via`, `rotated_at` and `replaced_by`. |
| `revoke_token` | `id` | Revokes a token at once, with every token of its family and every agent token issued through it (and theirs). |
| `deny`, `allow` | `subject` (`principal:<id>`, `client:<id>`, `token:<id>` or `credential:<grant id>`), `minutes` (1 to 525,600), `reason` | Refuses a subject on every request and refresh for that long, or lifts it. |
| `telemetry` | `telemetry` (`pause`, `resume`, `replay`), `destination`, `reason` (pause), `from_seq` (replay) | Pauses a destination for at most 24 hours (its events wait and are retried), resumes it, or sends the archive again from a batch (at most 500 batches a call; answers `next_seq`). |
| `register_client` | `client_name`, `redirect_uris` (1 to 10) | Registers a public OAuth client without a metadata document and answers its id, to list under `clients`. |
| `connect_audit` | `after`, `limit` (up to 100) | Every token Kiwi Connect minted for the deployment, and every registration change. |
| `rotate_cursor_key` | | Replaces the generated cursor key; cursors sealed before still open for a day. Refused while `KIWI_CURSOR_SECRET` is set: the operator rotates that secret instead. |
| `gaps` | `after`, `limit` (up to 100, default 50) | The knowledge gaps whose askers' views the admin may read, in the order first seen; others are counted as `withheld`. |

### The atom resource

`kiwi://atom/{id}@{rev}` returns one atom's text at a pinned snapshot. The id is
percent-encoded (`kiwi://atom/guide%2Fa%23b@<commit>`), as a read's `cite` gives it, and must
name an atom of the served snapshot the caller can see. `rev` is a full commit or at least
seven hex digits naming one published commit of the served lineage.

## Audit records and events

Every tool call and resource read that reaches a tool writes one record to its corpus's audit
chain, and to the chain of each record corpus it read; product events are records of the
same chain. Records are compact JSON; an optional field is left out when empty. Anchored
batches are archived as NDJSON under `telemetry/<corpus>/<shard>/<seq>.ndjson` (`<seq>`
zero-padded to 12 digits) and published as CloudEvents whose `id` is the record's SHA-256,
with `source` `<origin>/corpora/<corpus>`, `kiwiseq` (the batch, which a replay starts from)
and `kiwicorpus`.

A call record (`kind: "call"`, CloudEvent type `kiwi.audit`):

| Field | Present |
| --- | --- |
| `v`, `kind`, `ts`, `call`, `corpus` | always; `call` is the call's id |
| `snapshot` | always: the commit the answer is pinned to, empty when none was consulted |
| `principal`, `client`, `credential`, `channel` | always; `credential` is `grant:<id>`, `token:<id>` or `stdio` |
| `tool`, `status`, `latency_ms` | always; `tool` is `resource` for the atom resource; `status` is `ok`, `refused` or `failed` |
| `ids`, `docs` | the ids and document paths of the atoms returned, named or changed |
| `results`, `blocked`, `tokens`, `budget` | items returned, matches withheld by the policy (a count), tokens of the answer, the budget applied |
| `degraded` | the answer fell back from a failed tier |
| `corpora` | a call that read several corpora: each one's `namespace`, `sections`, `blocked` and `degraded` |
| `queries` | only with `record_requests` |
| `reference` | a `failed` call: the reference the caller was given |
| `reason` | a `refused` call: why, in a word |
| `note_mac` | HMAC-SHA-256 of the call's note (a refusal's cause, a proposal's conflicts), which only the corpus coordinator keeps |

An event record (`kind: "event"`) has `v`, `ts`, `corpus`, `type` and `data`:

| Type | When |
| --- | --- |
| `kiwi.build.published`, `kiwi.build.failed` | a build published a snapshot, or failed |
| `kiwi.lint.findings` | a build added lint findings |
| `kiwi.proposal.opened` | a proposal opened a pull request |
| `kiwi.ingest.rejected`, `kiwi.reconcile.done` | a record was refused; a reconcile session or a record rewrite finished |
| `kiwi.ai.degraded` | a call's answer fell back from a failed tier |
| `kiwi.token.expiring`, `kiwi.token.revoked` | a token expires within a week; a token was revoked |
| `kiwi.connect.token_minted` | Kiwi Connect minted an installation token for the deployment |
| `kiwi.cursor_key.rotated` | an admin rotated the cursor key |

Metrics, pushed over OTLP and on Cloudflare also written to Analytics Engine:
`kiwi.tool.calls` (by `kiwi.tool` and `kiwi.status`), `kiwi.tool.duration`,
`kiwi.tool.empty_results` and `kiwi.ai.degraded`.

## Operator CLI

The `kiwi` command of the `cooly-kiwi` package operates a deployment
([deploy.md](deploy.md#the-two-command-lines) says how to run it). A command acts on the
deployment of `wrangler.jsonc` in the current directory (`--config <path>` names another), or
with `--env-file <path>` on a Node deployment's environment file (`--platform cloudflare|node`
decides when both could apply). Each command takes `--help`; `kiwi --version` prints the
version. Exit codes: 0 done, 1 failed, 2 a usage error.

| Command | Does |
| --- | --- |
| `kiwi connect [--origin <url>] [--installation <id>] [--repository <owner/name>] [--connect-url <url>] [--data-dir <dir>] [--deploy] [--timeout <seconds>]` | Registers the deployment with Kiwi Connect ([deploy.md](deploy.md#5-register-with-kiwi-connect)): GitHub's device flow, an installation you administer and its repository, a new key as `KIWI_CONNECT_KEY_NEXT`, the forge variables, a wait (default 900 s) until `<origin>/connect/verify` answers with that key, the registration, and only then the key as `KIWI_CONNECT_KEY`, removing `KIWI_CONNECT_KEY_NEXT` (`wrangler secret delete` on Cloudflare, its file on Node). An origin on a name RFC 2606 reserves (`example.com`, `.org`, `.net`, and the `.example`, `.test`, `.invalid` and `.localhost` names) is refused. `--deploy` runs `wrangler deploy` after writing the variables. |
| `kiwi token create --agent <id>[,<id>…] --scopes <a,b> --days <n> [--client <id>]` | Issues a token for each agent named (comma-separated or `--agent` repeated) in one sign-in: within your scopes, at most `[tokens] agent_max_days` days, for `--client` or the client you sign in with, with you as its issuer. For one agent it prints the token alone on standard output; for several, one `<agent> <token>` line each. Nothing secret goes to standard error. |
| `kiwi token rotate [--origin <url>]` | Rotates an agent's token, read from standard input or `KIWI_TOKEN`, with no sign-in; prints the new token alone on standard output. The token goes only to the deployment `--origin` or `KIWI_ORIGIN` names. |
| `kiwi token list [--owner <id>] [--json]`, `kiwi token revoke <id>` | Lists or revokes tokens (a revocation takes the token's whole family). |
| `kiwi secret set <NAME> [--data-dir <dir>]` | Sets a secret from standard input, or a prompt without echo: `KIWI_USER_*` (at most 64 characters, every secret name's limit), your own App's three, and on Node `KIWI_S3_SECRET_ACCESS_KEY`, `KIWI_EMBED_API_KEY`, `KIWI_RERANK_API_KEY`. On Node it writes `<data dir>/secrets/<NAME>`, owned by the data directory's owner. |
| `kiwi serve [--env-file <path>] [--port 8787] [--host 127.0.0.1] [--corpus <dir>]`, `kiwi serve --stdio --principal <id> [--client cli] [--corpus <dir>]` | Runs the Node server, over HTTP or as one person's MCP session over stdio; the file's variables fill in what the environment lacks. `--corpus <dir>` serves a local Git repository with no other configuration (`KIWI_SOURCE`). `--port` is 0 to 65535; anything else is a usage error. |
| `kiwi upgrade [--tag vX.Y.Z] [--repository <owner/name>] [--allow-unrelated-histories]` | In a clean copy of the repository: merges the release's tag (default the latest) into a new branch `kiwi-upgrade/<tag>` and prints the release's changes ([deploy.md](deploy.md#upgrades)). Never deploys. |

The `token` commands call `kiwi_admin` at `<origin>/mcp` (`--origin`, else `KIWI_ORIGIN` from
the environment, `wrangler.jsonc` or `--env-file`). With `KIWI_ADMIN_TOKEN` set they send it,
and only to an origin named by `--origin` or `KIWI_ORIGIN`. Otherwise they sign the admin in
through the browser at the deployment's own authorization endpoint, with the CLI's OAuth
client `https://kiwi.cooly.me/cli/client.json` (`--client-id` names another), which
`principals.yaml` lists with `admin: true`.

## Authoring CLI

The native `kiwi` binary is for authors and CI ([deploy.md](deploy.md#the-two-command-lines)
says how to install it).

| Command | Does |
| --- | --- |
| `kiwi build [corpus]` | Builds the snapshot incrementally into the store. |
| `kiwi lint [corpus]` | Prints the lint findings; exit code 1 on errors. |
| `kiwi check [corpus]` | Checks a snapshot as a pull-request check does, counting every lint error rather than only new ones: it compiles, its ids are unique, it has no lint errors and the policy passes its tests; exit code 1 otherwise. |
| `kiwi policy test [corpus]` | Runs `.kiwi/policy.tests.yaml`; exit code 1 on a failed case. |
| `kiwi query [corpus] --tool <map\|search\|read\|trace\|resource> --request <json> --principal <id> [--client cli] [--channel stdio] [--store <dir>] [--shards <n>]` | Answers a tool call on the store's snapshot as that principal gets it, through the same coordinator and shards a server runs. A resource request is `{"uri": "kiwi://atom/{id}@{rev}"}`. |
| `kiwi bench [corpus] [--questions <file>] [--principals <file>] [--embedder hash] [--repeat <n>] [--shards <n>] [--synthetic <atoms>]… [--scale-calls <n>] [--json] [--baseline <file>]` | Kiwi-Bench: quality per mode on a corpus and its questions (default `fixtures/acme-kb` and `bench/*.yaml`), the leak checks of each principal of the principals file (what it must and must not read, and its canary words), and latency, bytes read and shard memory per tool at synthetic scale points; exit code 1 on a leak, a principal denied what it must read, or a regression beyond the baseline's tolerances. |

`build`, `lint`, `check` and `policy test` take the corpus directory (default `.`) and:

| Flag | Meaning |
| --- | --- |
| `--worktree` | Read the working files instead of the committed tree (not with `--rev`). |
| `--rev <rev>` | Read this Git revision (default `HEAD` in a repository). |
| `--store <dir>` | The local store (default `<corpus>/.kiwi/build`). |
| `--as-of <YYYY-MM-DD>` | The date review deadlines are checked against (default the commit's date, or today for a directory). |
| `--json` | Print JSON. |
| `--embedder hash` | Embed passages with the deterministic `hash` embedder, which needs no model (for tests and Kiwi-Bench). |

Any other error exits with 2.
