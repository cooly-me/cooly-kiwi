# Configuration reference

Everything a corpus and a server are configured with: `.kiwi/kiwi.toml`,
`.kiwi/principals.yaml`, `KIWIOWNERS`, the environment and the command line. Every file
is read from the same snapshot as the documents it governs (a commit, or the working
files), and every unknown key is an error. [design.md](design.md) explains why each
rule is what it is.

## Files of a corpus

| Path | Holds |
| --- | --- |
| `.kiwi/kiwi.toml` | the configuration below (every key optional) |
| `.kiwi/policy.cedar` | the Cedar policy |
| `.kiwi/policy.tests.yaml` | its unit tests, run by `kiwi policy test` and `kiwi check` |
| `.kiwi/principals.yaml` | people, agents, clients and admins |
| `KIWIOWNERS` | access and default owner by path |
| `.kiwi/build/` | the `kiwi` CLI's local blob directory: segments, manifests, the compile cache and `HEAD` (keep it out of the repository) |

These five governance files are carried, as bytes, by every snapshot built from them.

Section bodies are read with LF line endings whatever the file uses, so texts, hashes
and paragraph checks are the same for LF and CRLF files.

## `.kiwi/kiwi.toml`

The engine reads two tables; `[retrieval]`, `[signin]`, `[telemetry]` and `[records]`
belong to the server, which validates them. Any other key is an error. A secret these
tables name (`client_secret`, `headers_secret`, a webhook's `secret`) starts with
`KIWI_USER_`; no platform secret does, so governance cannot name the deployment's keys.

| Key | Default | Meaning |
| --- | --- | --- |
| `corpus.namespace` | `default` | The corpus's name; ids carry it (`ns:id`) when a server federates several corpora. 1-63 lowercase letters, digits, `-` or `_`; `code` is reserved. |
| `atoms.min_tokens` | `50` | Sections below this merge into their parent (same access only). |
| `atoms.max_tokens` | `800` | Sections above this split at paragraphs (at least 64, above `min_tokens`). |

A change to `[atoms]` changes every compile key, so it rebuilds every document; a change
to the server's tables compiles nothing.

`[records.<corpus>]` declares a record corpus fed through the ingest API, governed by the
same files:

| Key | Default | Meaning |
| --- | --- | --- |
| `prefixes` | (required) | Path prefixes, each ending in `/`; every record path is a `.md` path under one of them. |
| `max_rows` | `100000` | The most records a reconcile session may count. |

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
  - id: claude-code             # a pre-registered id or a CIMD URL; no `labels`: no limit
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
this file). `kiwi:admin` reaches a client only when its entry sets `admin: true`. Cedar sees each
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

## Environment

| Variable | Meaning |
| --- | --- |
| `KIWI_PRINCIPAL` | `--principal` of `kiwi serve` over stdio. |
| `KIWI_AGENT` | `--agent` of `kiwi serve`. |
| `KIWI_SECRET_ENV` | Comma-separated variables a corpus configuration may name for a secret (`api_key_env`, `bearer_env`). No other variable is ever read for one, and the variable `--auth-hs256-env` names is refused even when listed. |
| `KIWI_CACHE` | Where local models are cached (default `~/.cache/kiwi`). |
| `HTTPS_PROXY`, `NO_PROXY` | Honoured by outbound HTTP, except to loopback endpoints. |

## Command line

Every command that reads a corpus takes the corpus directory and `--worktree` (the
working files), `--rev <rev>` (a Git revision; default `HEAD` in a repository) and
`--packs <dir>` (default `<corpus>/.kiwi/packs`). `serve`, `query`, `export` and `gaps`
answer from the pack built from the very snapshot their policy is read from, and
refuse when there is none.

| Command | Flags |
| --- | --- |
| `kiwi build <corpus>` | `--embedder <name>` (`hash` needs no model), `--no-bm25`, `--no-vec`, `--as-of <YYYY-MM-DD>`, `--json` |
| `kiwi serve <corpus>...` | several corpora federate by namespace (`--rev` with one only); `--embedder`, `--no-bm25`, `--no-vec`; `--principal` (stdio), `--agent` (default `local-agent`); `--packs <dir>` and `--state <dir>` (with several corpora, each corpus uses `<dir>/<namespace>`); `--no-audit`; `--watch` (with `--worktree` rebuilds the working files when one changes; otherwise rebuilds `HEAD` when it or a branch moves, so commits stay what is served; not with `--rev`); `--follow` (never builds: serves the pack each store's `CURRENT` names and every pack a `kiwi build` elsewhere makes current, with its snapshot's policy, on a change to the store, on `SIGHUP` and every 30 seconds; not with `--watch` or `--rev`) |
| `kiwi serve` over HTTP | `--http <addr>`; one of `--auth-hs256-env <VAR>`, `--auth-rs256-pem <file>`, `--auth-jwks <file>` (key files are re-read when their content changes; each key is taken on its own; an empty set revokes all keys; a missing or broken file keeps the keys and is reported), or `--insecure-principal <user>` (loopback only, the `insecure` channel); `--issuer <url>` (required), `--resource <url>` (the token audience; default `http://<addr>/mcp`), `--allowed-host <host>` (repeatable; default localhost). Stateless: every request is authenticated and answered on its own, with no session to expire or exhaust |
| `kiwi query <corpus> <tool> [json]` | `--principal` (default `anonymous`), `--agent` (default `cli`) |
| `kiwi lint <corpus>` | `--json`; exit code 1 on errors |
| `kiwi policy test <corpus>` | runs `.kiwi/policy.tests.yaml` |
| `kiwi gaps <corpus>` | `--principal <writer>`, `--state <dir>`, `--limit <n>` (100); shows the queries of askers whose view when they asked the writer may read entirely now |
| `kiwi export <corpus>` | `--format llms-txt` or `jsonl`, `--principal`, `--agent` (default `cli`) |
| `kiwi gc <corpus>` | `--keep <n>` (default `packs.keep`) |
| `kiwi audit verify <file>` | `--anchor <hash>` (the expected last hash, to catch truncation) |
| `kiwi audit export <file>` | `--since <seq>` (print the records after this sequence number; default 0, all), `--format jsonl` (the default), `--anchor <hash>`; prints the records as sinks receive them, only after the whole chain verifies; exit code 1 and nothing printed otherwise |
| `kiwi bench [corpus]` | `--questions`, `--principals`, `--embedder`, `--repeat`, `--synthetic <atoms>`, `--keep-synthetic <dir>`, `--rerank <model>`, `--rerank-top-k <n>`, `--json`, `--baseline <file>` (TOML: `[tolerance]` `quality`, `latency`, `latency_floor_ms`; `[modes.<mode>]` `recall_at_5`, `recall_at_10`, `mrr`, `p95_ms`; `[timings]` `full_build_ms`, `reload_ms`, `cold_start_ms`; `[scale]` `build_ms`, `exact_p95_ms`, `bm25_p95_ms`, `vec_p95_ms`; exit code 1 on a result behind it by more than the tolerance) |
| `kiwi info` | the version and compiled-in plugins |

## Proposals

`kiwi_propose` needs a server of a commit (not `--worktree`, not a `--watch` of the
working files). Its paths are Markdown files outside `.kiwi/`, never the root
`README.md`, never through `KIWIOWNERS`, never through a file or onto a directory.

A proposal that conflicts with content its author cannot see opens as answered, with
`owner_review: true` in its record (`.kiwi/state/proposals/<id>.json`) and a notice in
its commit and pull request. With `forge.kind = "github"` the pull request is created
as a draft labelled `kiwi:owner-review` (the label is created first if missing) in one
`gh pr create` call; the owners' reviews are then requested one by one with
`gh pr edit --add-reviewer`. After a failed create Kiwi looks up the branch's pull
request (`gh pr view`) before retrying, so it never opens two. **Where drafts are not
available** (private repositories on GitHub's free plan), the pull request is created
plain and then labelled: owner review then rests on the label and branch protection
alone, so the protection below is required, not optional. For review requests, an
owner written `@user` or `@org/team` (frontmatter `owner:` of the file in conflict,
else its `KIWIOWNERS` `owner=`) is that GitHub user or team; an e-mail owner cannot be
requested and is listed in the record's `owner_review_unapplied`, with any step `gh`
failed. These steps are best effort and never change the answer, so the repository must
enforce them: protect the base branch so that a pull request labelled
`kiwi:owner-review` cannot merge (a required status check that fails while the label is
present, or a ruleset on it) until an owner approves, with CODEOWNERS review required
for the paths those owners hold.

## Audit records

One JSON object per line of `.kiwi/state/audit.log`, one per call and corpus. A field
marked *optional* is left out when empty or unset, so a record hashes the same
whichever of them it carries.

| Field | Type | Present |
| --- | --- | --- |
| `seq` | integer | always; 1, 2, 3... along the chain |
| `ts` | string, RFC 3339 UTC to the second | always |
| `principal`, `agent`, `channel` | string | always (`kiwi`, `kiwi`, `local` on a quarantine record) |
| `tool` | string | always: `kiwi_map`, `kiwi_search`, `kiwi_read`, `kiwi_trace`, `kiwi_feedback`, `kiwi_propose`, `resource`, or `audit-quarantine` |
| `snapshot` | string | always (empty on a quarantine record); a pinned snapshot for `resource` |
| `namespace` | string | when not empty |
| `call` | string, 32 hex | *optional*; on every call record: the call's id, the same on each corpus's record of one call |
| `atoms` | array of integers | always; pack uids of `ids`, meaningful in that pack only |
| `blocked` | integer | always; matches withheld by the policy |
| `status` | `ok`, `refused` or `failed` | *optional*; on every call record |
| `ids` | array of strings | *optional*; when not empty: stable ids of the visible atoms returned (search results, map nodes, read atoms, trace nodes, a resource), named by a feedback, or changed by a proposal (edited sections, roots of documents written, set or deleted), distinct, in answer order; unqualified on a federated server |
| `docs` | array of strings | *optional*; when not empty: the distinct document paths (without `.md`) of `ids` |
| `results` | integer | *optional*; on an `ok` map, search, read, trace or resource: items returned by the whole call |
| `tokens` | integer | *optional*; on every call record: tokens of the body the caller received, answer or message, with the budget's tokenizer |
| `budget` | integer | *optional*; on an `ok` map, search or read: the token budget applied |
| `latency_ms` | integer | *optional*; on every call record: server time until the record |
| `queries` | array of strings | *optional*; only with `audit.record_requests` and when the call named any |
| `reference` | string | *optional*; on a `failed` record: the reference the caller was given |
| `note` | string | local log only, when there is one: why a proposal was refused or failed, conflicts with hidden content, the cause of a failure; a sink and `kiwi audit export` get `note_mac` (64 hex) instead |
| `quarantined` | object `{file, bytes, blake3}` | on a quarantine record; a sink gets `{file, mac}` |
| `prev`, `hash` | string, 64 hex | always |

On a federated server each corpus consulted writes its own record with its own `ids`,
`docs`, `atoms` and `blocked`; `call`, `status`, `results`, `tokens`, `budget`,
`latency_ms`, `queries` and `reference` describe the whole call and repeat on each. A call
refused or failed before any corpus answered is recorded in every corpus. Count calls
across logs by `call`: one call is one id however many corpora recorded it.

## Over HTTP

The server publishes its protected-resource metadata at
`/.well-known/oauth-protected-resource` followed by the resource's path
(`/.well-known/oauth-protected-resource/mcp` for `/mcp`), and its `401` and `403`
challenges name that URL. Tokens need `kiwi:read` or `kiwi:label:<label>` scopes; `sub`
is the user and `client_id` (or `azp`) the agent.

## Pinned citations

`kiwi://atom/{id}@{rev}` names a snapshot in full or by at least seven hex digits (after
`dir:` for a directory snapshot). A server of a commit serves the snapshots of that
commit's ancestors only, never another branch or a directory snapshot; a server of a
directory serves directory snapshots only.
