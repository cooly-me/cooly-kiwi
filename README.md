<p align="center">
  <img src="assets/kiwi-256.png" width="128" height="128" alt="Kiwi logo: a pair of eyes at the core of a kiwi's cross-section">
</p>

<h1 align="center">Kiwi</h1>

<p align="center">
  <b>Governed knowledge for AI agents.</b><br>
  Markdown in Git, served over MCP with permissions down to a single section.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"></a>
  <a href="https://kiwi.cooly.me"><img alt="Site: kiwi.cooly.me" src="https://img.shields.io/badge/site-kiwi.cooly.me-0068FF.svg"></a>
</p>

<p align="center">
  <a href="#try-it">Try it</a> · <a href="#start-a-knowledge-base">Start</a> · <a href="#deploy">Deploy</a> ·
  <a href="#connect-an-agent">Connect an agent</a> · <a href="#the-tools">Tools</a> ·
  <a href="#governance">Governance</a> · <a href="docs/design.md">Design</a> ·
  <a href="docs/deploy.md">Deploy guide</a> · <a href="docs/configuration.md">Configuration</a>
</p>

---

Agents that work for people need the team's requirements, designs and decisions, with
exactly the permissions those people have, and without spending thousands of tokens
skimming whole documents. Kiwi builds a snapshot of a Markdown knowledge base in GitHub at
every commit and answers agents from it over MCP, from one Cloudflare Worker or one Node
process. Every section is an atom an agent reads at three levels of detail, and content a
person may not read never reaches their agent: not in results, snippets, scores or counts.

## Why it is different

- **Permissions before ranking.** `KIWIOWNERS`, frontmatter and heading attributes put each
  section in a permission class. A [Cedar](https://www.cedarpolicy.com/) policy decides
  which classes the person, the agent's client and the token's scopes may all read, and
  search runs inside that view: BM25 computes its statistics from the view alone.
- **Zoom levels and budgets.** Each section is an atom with an L0 (title and breadcrumb), an
  L1 (an abstract) and an L2 (the full text). Agents map, search, then read; every answer is
  cut to a token budget the agent may raise, and an answer the budget cut says what it left
  out and how to read on.
- **Every answer pinned to a commit.** A snapshot is built from one commit and every answer
  names it; `kiwi://atom/{id}@{rev}` cites one section at one commit.
- **Incremental and exact.** A commit compiles only the documents it changed, and the
  snapshot it produces is the one a fresh build of that commit would produce.
- **Writes are pull requests.** `kiwi_propose` opens a branch and a pull request, judged on
  the caller's view of the corpus, so a proposal cannot probe hidden content.
- **Governance is code.** Who may read, propose and sign in, which agents are allowed and
  where telemetry goes are files in the knowledge repository, reviewed in pull requests.
  There is no web console.

| Approach                    | What it lacks for agents                                                              |
| --------------------------- | ------------------------------------------------------------------------------------- |
| Wikis (Confluence, Outline) | Content outside Git; permissions per page; APIs return whole pages                    |
| Markdown search over MCP    | No permissions, no snapshots, no audit                                                |
| RAG on a vector database    | Chunks cut by size; permissions often applied after ranking; one more database to run |
| MCP permission gateways     | Allow or deny whole tools; blind to what is inside a document                         |

## Try it

The authoring CLI builds and queries a corpus locally, exactly as a deployment answers.
Build it (Rust 1.95 or newer; each [release](https://github.com/cooly-me/cooly-kiwi/releases)
also attaches it for Linux and macOS) and search the bundled example corpus, a fictional
marketplace, as Alice, an engineer:

```sh
git clone https://github.com/cooly-me/cooly-kiwi && cd cooly-kiwi
cargo build --release -p kiwi-cli && export PATH="$PWD/target/release:$PATH"
kiwi build fixtures/acme-kb
kiwi query fixtures/acme-kb --principal alice --tool search \
  --request '{"queries": ["double charge prevention", "idempotency key"], "limit": 3}'
```

```jsonc
{
  "snapshot": "44df1e8f10fa2c0eb104333c0726612ba429b742", // the commit it answers from
  "results": [
    { "id": "glossary#idempotency-key", "level": "L1", "title": "GLOSSARY · Glossary › Idempotency key",
      "summary": "A unique value the client generates once per logical write operation and sends with every retry of it.",
      "status": "approved", "score": 0.0836, "why": ["bm25", "exact"] },
    // … 5 more: 3 for each query
  ],
  "omitted": 12, "budget": { "limit": 2000, "used": 373 }
}
```

The checkout PRD's pricing section is confidential to finance. Alice cannot tell that it
exists; Fiona, in finance, reads it:

```sh
kiwi query fixtures/acme-kb --principal alice --tool read --request '{"ids": ["product/checkout/prd#pricing"]}'
# {"snapshot":"44df1e8…","atoms":[],"not_found":["product/checkout/prd#pricing"],"budget":{"limit":12000,"used":0}}
kiwi query fixtures/acme-kb --principal fiona --tool read --request '{"ids": ["product/checkout/prd#pricing"]}'
kiwi query fixtures/acme-kb --principal alice --tool trace --request '{"id": "PRD-001", "depth": 2}'  # PRD → ADRs → code
```

A read returns whole documents. When its budget cuts one short, the answer says what it
left out and gives the arguments of the read that continues:

```jsonc
// kiwi_read {"ids": ["ADR-005"], "budget": 300}
"more": { "sections": 3, "tokens": 503,
  "left_out": ["adr/adr-005-idempotency-keys#decision", "adr/adr-005-idempotency-keys#consequences",
               "adr/adr-005-idempotency-keys#alternatives"],
  "next": { "ids": ["ADR-005"], "budget": 300, "after": "…" } }
```

## Start a knowledge base

[kiwi-template](https://github.com/cooly-me/kiwi-template) is a knowledge repository to start
from: governance files that pass `kiwi check`, a policy for public, internal and restricted
content, a few starter documents to copy, and a workflow that checks every pull request. Its
README goes from an empty account to your agent answering in seven steps.

```sh
gh repo create my-kb --private --template cooly-me/kiwi-template --clone && cd my-kb
```

Before any deploy, Claude Code can read it on your machine: Kiwi serves the repository's
checked-out commit over stdio and rebuilds it on every commit, without GitHub (so without
proposals or sign-in).

```sh
claude mcp add kiwi-local -- npx -y https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz \
  serve --stdio --corpus "$PWD" --principal "$(gh api user --jq .login)"
```

## Deploy

**On Cloudflare** (Workers Paid plan):

1. [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cooly-me/cooly-kiwi)
   copies this repository into your GitHub account and deploys the Worker
   [`wrangler.jsonc`](wrangler.jsonc) describes, with its R2 bucket, KV namespace, queue,
   Workflow, Durable Objects and Workers AI. Give it a custom domain.
2. Install the [Cooly Kiwi](https://github.com/apps/cooly-kiwi) GitHub App on your knowledge
   repository, and protect its `main` branch.
3. In a clone of your copy, run the operator CLI each release attaches:

   ```sh
   npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz connect --origin https://<your domain>
   ```

   It proves with GitHub's device flow that you administer the installation, gives the
   Worker its key, and registers your deployment with
   [Kiwi Connect](apps/connect/README.md), which relays GitHub's signals, mints short-lived
   installation tokens and signs people in. Connect never receives your content.

**On Node** (22.5 or newer), with state in SQLite and blobs on the filesystem or in an
S3-compatible bucket:

```sh
docker build -t kiwi . && docker run -p 8787:8787 -v kiwi-data:/data --env-file kiwi.env kiwi
```

[docs/deploy.md](docs/deploy.md) goes through both step by step: custom domains, data
jurisdiction, secrets, systemd, upgrades, and a GitHub App of your own instead of Connect.

## Connect an agent

People's agents sign in with OAuth 2.1: the person signs in once with GitHub (or the OIDC
provider the deployment names) and the agent holds short-lived tokens.

- **Claude Code:** `claude mcp add --transport http kiwi https://<your domain>/mcp`
- **claude.ai:** add a custom connector with the same URL.

Only clients listed in `.kiwi/principals.yaml` may sign anyone in, and only people listed
there with `sso: true`. Claude Code and Claude on the web, desktop and mobile are listed by the
URLs of their client metadata documents:

```yaml
clients:
  - id: https://claude.ai/oauth/claude-code-client-metadata   # Claude Code
  - id: https://claude.ai/oauth/mcp-oauth-client-metadata     # Claude's custom connectors
```

Autonomous agents (a bot, CI, a scheduled job) use Kiwi tokens an admin issues and the agent
rotates itself, with no person, before they end; a person can issue a token of their own for a
client without OAuth
([docs/deploy.md](docs/deploy.md#connect-agents)).

## The tools

| Tool            | Main input                                                                      | Returns                                                                                                    |
| --------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `kiwi_map`      | `scope`, `depth`, `budget`                                                      | The L0/L1 tree of a scope (an atom id or a path prefix)                                                    |
| `kiwi_search`   | `queries[]`, `filters`, `budget`, `limit`; or `literal`, `ignore_case`, `after` | Ranked atoms at L1 or L0 and why they matched; with `literal`, every line holding the exact string         |
| `kiwi_read`     | `ids[]`, `level`, `context`, `budget`, `after`                                  | Whole documents or sections, their links and citations; `more` when the budget cut it                      |
| `kiwi_trace`    | `id`, `relation`, `direction`, `depth`                                          | A walk of the typed graph, for example PRD → ADR → code                                                    |
| `kiwi_propose`  | `changes[]`, `rationale`, `title`                                               | The branch and pull request, whether review is needed, lint findings                                       |
| `kiwi_feedback` | `query`, `ids`, `verdict`, `note`                                               | Records an answer as useful, wrong or missing                                                              |
| `kiwi_token`    | `action`, `scopes`, `expires_in_days`, `client`, `id`                           | Your own Kiwi tokens; an agent's token rotated                                                             |
| `kiwi_admin`    | `action` and its arguments                                                      | For admins: status, agent tokens, deny and allow, telemetry, clients, Connect's audit, knowledge gaps      |

When a request names no budget, a map gets 4,000 tokens, a search 1,000 tokens and 10
results for each query, and a read 12,000 tokens; no answer exceeds 32,000. The MCP endpoint
is stateless, so there is no session to expire however long an agent works between calls.
[docs/configuration.md](docs/configuration.md#tools) lists every argument and limit.

## Governance

Access is declared in the knowledge repository and reviewed like code:

| File                    | Holds                                                                  |
| ----------------------- | ---------------------------------------------------------------------- |
| `KIWIOWNERS`            | access and the default owner by path, CODEOWNERS style                 |
| `.kiwi/policy.cedar`    | the Cedar policy, with its unit tests in `.kiwi/policy.tests.yaml`     |
| `.kiwi/principals.yaml` | people, agents, the clients that may sign in, admins                   |
| `.kiwi/kiwi.toml`       | atom sizes, retrieval defaults, sign-in, telemetry, record corpora     |

```text
# KIWIOWNERS: the last matching line wins
*            label=internal  owner=@team-docs
vision.md    label=public
finance/**   label=confidential groups=finance
```

A document's frontmatter replaces its path rule
(`access: { label: confidential, groups: [legal] }`), and a heading attribute narrows one
section (`## Pricing {#pricing access=finance}`). Declarations fail closed, and a change
takes effect with the snapshot of the commit that makes it. Every pull request gets a `kiwi`
check run that fails when it breaks the policy tests or the ids, or adds lint errors.

**The guarantee:** what a caller receives depends only on what the caller may read. The
leak suites rebuild the example corpus, seeded with adversarial documents, without
everything each principal may not see, and require every answer to stay byte-identical
over random layouts of shards and segments. [SECURITY.md](SECURITY.md) states what Kiwi does
and does not protect.

## Results

On the example corpus (146 atoms, 48 questions, 7 principal and client pairs), BM25 scores
0.913 recall@5 and 0.894 MRR at about 3,000 tokens a question for the search and three reads,
and returns no hidden answer. On one shard of 100,000 atoms a lexical search takes 19.5 ms at
p95, and a one-document change builds in 16.5 ms. [docs/design.md](docs/design.md#results) has
every table and the machine.

## Skills for agents

[`skills/`](skills) holds three Agent Skills: [`kiwi-answer`](skills/kiwi-answer/SKILL.md)
answers questions with few tokens and exact citations,
[`kiwi-write`](skills/kiwi-write/SKILL.md) changes the knowledge base through
`kiwi_propose`, and [`kiwi-author`](skills/kiwi-author/SKILL.md) sets up a corpus and its
governance. Install them with `cp -R skills/kiwi-* ~/.claude/skills/`.

## Documentation

- [docs/design.md](docs/design.md): how Kiwi works and why, with the measured results.
- [docs/deploy.md](docs/deploy.md): deploy and operate on Cloudflare or Node.
- [docs/configuration.md](docs/configuration.md): every file, key, variable, secret, tool and
  command.
- [apps/connect/README.md](apps/connect/README.md): Kiwi Connect's protocol, and
  [kiwi.cooly.me/privacy](https://kiwi.cooly.me/privacy): what it handles.
- [CHANGELOG.md](CHANGELOG.md): what each release changed, and how to migrate.
- [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md);
  [SECURITY.md](SECURITY.md): a permission leak is a security bug, reported privately.

Kiwi is licensed under [Apache-2.0](LICENSE).
