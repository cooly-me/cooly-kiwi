<p align="center">
  <img src="assets/kiwi-256.png" width="128" height="128" alt="Kiwi logo: a pair of eyes at the core of a kiwi's cross-section">
</p>

<h1 align="center">Kiwi</h1>

<p align="center">
  <b>Kiwi by Cooly: governed knowledge for AI agents.</b><br>
  Markdown in Git, served over MCP with permissions down to a single section.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"></a>
  <a href="https://kiwi.cooly.me"><img alt="Site: kiwi.cooly.me" src="https://img.shields.io/badge/site-kiwi.cooly.me-0068FF.svg"></a>
</p>

<p align="center">
  <a href="#start-on-cloudflare">Start on Cloudflare</a> · <a href="#self-host-with-node">Self-host</a> ·
  <a href="#connect-an-agent">Connect an agent</a> · <a href="#the-tools">Tools</a> ·
  <a href="#governance-as-code">Governance</a> · <a href="#telemetry">Telemetry</a> ·
  <a href="docs/deploy.md">Deploy</a> · <a href="docs/configuration.md">Configuration</a>
</p>

---

Agents that work for people need the team's requirements, designs and decisions, with
exactly the permissions those people have, and without spending thousands of tokens
skimming whole documents. Kiwi turns a Markdown knowledge base in a GitHub repository
into snapshots, one per commit, and answers agents from them over MCP. Every section is
an atom an agent can read at three levels of detail, and content a person may not read
never reaches their agent: not in results, not in snippets, not in scores or counts.

Kiwi runs as one Cloudflare Worker, or as one Node process on a machine of your own.

## Why it is different

- **Permissions before ranking.** `KIWIOWNERS`, frontmatter and heading attributes put
  each section in a permission class. A [Cedar](https://www.cedarpolicy.com/) policy
  decides which classes the person, the agent's grant and the token's scopes may all read,
  and search runs inside that view: BM25 computes its statistics from the view alone, so
  hidden content changes nothing a caller receives.
- **Zoom levels and budgets.** Each heading-bounded section is an atom with an L0 (title
  and breadcrumb), an L1 (an abstract) and an L2 (the full text). Agents map, search, then
  read; every answer is cut to a token budget the agent may raise, and an answer the
  budget cut says what it left out and how to read on.
- **Every answer pinned to a snapshot.** A snapshot is built from one commit and every
  answer names it. `kiwi://atom/{id}@{rev}` cites one atom at one commit.
- **Writes are pull requests.** `kiwi_propose` opens a branch and a pull request; nothing
  is written to the main branch. The policy decides who may propose a change to each
  section, and a proposal is judged on the caller's view, so it cannot probe hidden
  content.
- **Incremental snapshots.** A commit recompiles only the documents it changed, and the
  result is byte-identical to a fresh build of the same commit.
- **Governance is code.** Who may read, propose and sign in, which agents are allowed,
  and where telemetry goes are files in the knowledge repository, reviewed in pull
  requests. There is no web console.

| Approach                    | What it lacks for agents                                                              |
| --------------------------- | ------------------------------------------------------------------------------------- |
| Wikis (Confluence, Outline) | Content outside Git; permissions per page; APIs return whole pages                    |
| Markdown search over MCP    | No permissions, no snapshots, no audit                                                |
| RAG on a vector database    | Chunks cut by size; permissions often applied after ranking; one more database to run |
| MCP permission gateways     | Allow or deny whole tools; blind to what is inside a document                         |

## Start on Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cooly-me/cooly-kiwi)

1. **Deploy.** The button copies the repository into your GitHub account and deploys the
   Worker its root [`wrangler.jsonc`](wrangler.jsonc) describes, with what it binds: an R2
   bucket, a KV namespace, a queue, a Workflow, four Durable Object classes, Workers AI and
   an Analytics Engine dataset. It needs the Workers Paid plan. Give the Worker a custom
   domain; that origin is your deployment's address.
2. **Install the GitHub App.** Install [Cooly Kiwi](https://github.com/apps/cooly-kiwi) on
   the repository that holds your knowledge base, and protect its `main` branch.
3. **Connect.** In a clone of your copy (`pnpm install`, signed in with `npx wrangler
   login`), run the operator CLI that every release attaches:

   ```sh
   npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz connect --origin https://<your deployment>
   ```

   `kiwi` below means that command (`pnpm kiwi` in the clone does the same). It proves, with
   GitHub's device flow, that you administer the installation, gives the Worker its key,
   waits until the deployment serves it, and registers your deployment's origin and
   public key with [Kiwi Connect](apps/connect/README.md). Connect relays GitHub's signals
   to your deployment, mints its short-lived installation tokens and signs people in with
   GitHub. It never receives your content; [its privacy notice](https://kiwi.cooly.me/privacy)
   says exactly what it handles.
4. **Connect your agents** to `https://<your deployment>/mcp` ([below](#connect-an-agent)).

[docs/deploy.md](docs/deploy.md) goes through each step: what the button provisions and
what stays manual, a custom domain, data jurisdiction, upgrades (`kiwi
upgrade`), and a GitHub App of your own instead of Connect.

## Self-host with Node

The same server runs as one Node process (Node 22.5 or newer), with its state in SQLite
files under a data directory and its blobs on the filesystem or in an S3-compatible
bucket. Build the container, or run it from the operator CLI:

```sh
docker build -t kiwi . && docker run -p 8787:8787 -v kiwi-data:/data --env-file kiwi.env kiwi
npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz serve --env-file kiwi.env --port 8787
```

It reads its configuration from the environment
([`deploy/node/kiwi.env.example`](deploy/node/kiwi.env.example) lists it: the origin, the
data directory or S3 bucket, the forge) and its secrets from files under the data directory
(`kiwi secret set` writes them), serves HTTP behind your TLS proxy,
or serves one person's session over stdio (`--stdio --principal <id>`). Embeddings and
rerank go through OpenAI-compatible endpoints (`KIWI_EMBED_URL`, `KIWI_RERANK_URL`), so a
self-hosted deployment needs no model of its own.
[docs/deploy.md](docs/deploy.md#self-host-with-node) has the variables, a systemd unit
and the bundle.

## Connect an agent

People's agents sign in with OAuth 2.1: the person signs in once with GitHub (or the OIDC
provider the deployment names), and the agent holds short-lived tokens. The deployment is
both the authorization server and the MCP resource, `https://<your deployment>/mcp`.

- **Claude Code:** `claude mcp add --transport http kiwi https://<your deployment>/mcp`
- **claude.ai:** add a custom connector with the same URL.

There is no consent page and no dynamic client registration: only a client listed under
`clients` in `.kiwi/principals.yaml` may sign anyone in. List a client by the URL of its
client metadata document (CIMD). Claude Code's is
`https://claude.ai/oauth/claude-code-client-metadata`, so the first client needs nothing
but this entry:

```yaml
clients:
  - id: https://claude.ai/oauth/claude-code-client-metadata
```

For claude.ai or any other client, list its CIMD URL the same way; a client without one
gets an id an admin registers with `kiwi_admin register_client`. The person must be
listed too, with `sso: true`. Autonomous agents (a bot, CI, a scheduled job) use Kiwi tokens an admin
issues (`kiwi_admin`, or `kiwi token create|list|revoke` from a terminal); a
person can issue a token of their own for a client without OAuth.

## The tools

| Tool            | Main input                                                                      | Returns                                                                                                         |
| --------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `kiwi_map`      | `scope`, `depth`, `budget`                                                      | The L0/L1 tree of a scope (an atom id or a path prefix)                                                         |
| `kiwi_search`   | `queries[]`, `filters`, `budget`, `limit`; or `literal`, `ignore_case`, `after` | Ranked atoms at L1 or L0 and why they matched; with `literal`, every line holding the exact string, by page     |
| `kiwi_read`     | `ids[]`, `level`, `context`, `budget`, `after`                                  | Whole documents or sections, typed links, optional parent, siblings and children; `more` when the budget cut it |
| `kiwi_trace`    | `id`, `relation`, `direction`, `depth`                                          | A walk of the typed graph, for example PRD → ADR → code                                                         |
| `kiwi_propose`  | `changes[]`, `rationale`, `title`                                               | The branch and pull request, whether review is needed, lint findings                                            |
| `kiwi_feedback` | `query`, `ids`, `verdict`, `note`                                               | Records an answer as useful, wrong or missing (a gap)                                                           |
| `kiwi_token`    | `action` (`issue`, `list`, `revoke`), `scopes`, `expires_in_days`, `client`     | Your own Kiwi tokens: shown once, at most 90 days, never more than the credential that issued them              |
| `kiwi_admin`    | `action`                                                                        | Admins only: status, agent tokens, deny and allow, telemetry, clients, Connect's audit, knowledge gaps          |

When a request names no budget, a map gets 4,000 tokens, a search 1,000 tokens and 10
results for each query, and a read 12,000 tokens of text. No answer exceeds 32,000 tokens.
The MCP endpoint is stateless: every request is authenticated and answered on its own, so
there is no session to expire however long an agent works between calls.

## Governance as code

Everything about access lives in the knowledge repository and is reviewed like code:

| File                    | Holds                                                                |
| ----------------------- | -------------------------------------------------------------------- |
| `KIWIOWNERS`            | access and the default owner by path, CODEOWNERS style               |
| `.kiwi/policy.cedar`    | the Cedar policy, with its unit tests in `.kiwi/policy.tests.yaml`   |
| `.kiwi/principals.yaml` | people, agents and their owners, the clients that may sign in, admins |
| `.kiwi/kiwi.toml`       | atom sizes, the sign-in provider, telemetry destinations             |

```text
# KIWIOWNERS: the last matching line wins
*            label=internal  owner=@team-docs
vision.md    label=public
finance/**   label=confidential groups=finance
```

A document's frontmatter replaces its path rule
(`access: { label: confidential, groups: [legal] }`), and a heading attribute narrows one
section (`## Pricing {#pricing access=finance}`). Declarations fail closed: a malformed
one stops the build, and a policy that names an attribute the Kiwi schema lacks is
refused. A governance change takes effect with the snapshot of the commit that makes it,
without a redeploy.

The authoring CLI, a native `kiwi` binary, checks a knowledge base before it is pushed,
locally or in CI. Each release attaches it for Linux (x86_64, aarch64) and macOS (arm64)
with SHA-256 sums; `cargo install --path crates/kiwi-cli` builds it from a clone (Rust 1.95
or newer):

```sh
kiwi check .         # it compiles, ids are unique, no lint errors, the policy tests pass
kiwi lint .          # the lint findings
kiwi policy test .   # .kiwi/policy.tests.yaml
kiwi build .         # build the snapshot into .kiwi/build
kiwi query . --tool search --request '{"queries":["refund policy"]}' --principal alice
```

## Telemetry

Three streams, each in an open standard, each sent only where your deployment says:

- **Logs and traces** with OpenTelemetry semantic conventions: on Cloudflare through
  Workers logs and traces, which export over OTLP; on Node through the OpenTelemetry SDK.
- **Metrics** pushed as OTLP to a collector; on Cloudflare also written to Analytics
  Engine.
- **Audit and product events** as CloudEvents 1.0, delivered to webhooks in batches signed
  per Standard Webhooks, at least once and retried with backoff, and archived as NDJSON in
  the deployment's own blob store. Every call is audited (who, which client and
  credential, which tool, which snapshot, which atoms came back); audit is never sampled
  and never holds the text it returned.

Destinations are named in `.kiwi/kiwi.toml`, and their secrets set with
`kiwi secret set KIWI_USER_<NAME>`. No telemetry ever goes to the Kiwi project.

## Skills for agents

[`skills/`](skills) holds three Agent Skills: [`kiwi-answer`](skills/kiwi-answer/SKILL.md)
answers questions with few tokens and exact citations,
[`kiwi-write`](skills/kiwi-write/SKILL.md) changes the knowledge base through
`kiwi_propose`, and [`kiwi-author`](skills/kiwi-author/SKILL.md) sets up a corpus and its
governance. Install them with `cp -R skills/kiwi-* ~/.claude/skills/`.

## Documentation

- [docs/deploy.md](docs/deploy.md): deploy on Cloudflare or Node, step by step.
- [docs/configuration.md](docs/configuration.md): every file, key, variable and secret.
- [docs/architecture.md](docs/architecture.md): how the engine, the server and the
  adapters fit together.
- [docs/design.md](docs/design.md): the principles and the retrieval design.
- [apps/connect/README.md](apps/connect/README.md): Kiwi Connect's protocol, and
  [kiwi.cooly.me/privacy](https://kiwi.cooly.me/privacy): what it handles.

## Contributing, security, license

- Site: [kiwi.cooly.me](https://kiwi.cooly.me).
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).
- Security: a permission leak is a security bug; report it privately as [SECURITY.md](SECURITY.md) describes.
- License: [Apache-2.0](LICENSE).
