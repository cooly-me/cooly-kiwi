# Deploy Kiwi

A Kiwi deployment serves one knowledge repository on GitHub, and the record corpora its
governance declares, to a team's agents. It runs on Cloudflare as one Worker, or on your own
machine as one Node process. Both run the same server and engine, and both reach GitHub the
same way: through Kiwi Connect and the shared Cooly Kiwi GitHub App, or through a GitHub App
of your own. Every variable, secret and command named here is in
[configuration.md](configuration.md).

- [Before you start](#before-you-start)
- [The two command lines](#the-two-command-lines)
- [Deploy on Cloudflare](#deploy-on-cloudflare)
- [Self-host with Node](#self-host-with-node)
- [Use your own GitHub App](#use-your-own-github-app)
- [Connect agents](#connect-agents)
- [Operate](#operate)
- [Upgrades](#upgrades)

## Before you start

- **A knowledge repository on GitHub**: Markdown documents and the governance files
  `KIWIOWNERS`, `.kiwi/kiwi.toml`, `.kiwi/policy.cedar` (with `.kiwi/policy.tests.yaml`) and
  `.kiwi/principals.yaml`. Start from the template, which has all five, a few starter
  documents and a workflow that runs `kiwi check` on every pull request:

  ```sh
  gh repo create my-kb --private --template cooly-me/kiwi-template --clone
  ```

  Its [README](https://github.com/cooly-me/kiwi-template#start) puts you in `principals.yaml`
  and protects `main` in two commands, and Claude Code can read it on your machine before
  anything is deployed ([Serve a local repository](#serve-a-local-repository)).

  To write the files yourself instead, [configuration.md](configuration.md#files-of-a-corpus)
  describes each one, the [`kiwi-author`](../skills/kiwi-author/SKILL.md) skill sets them up,
  and [`fixtures/acme-kb`](../fixtures/acme-kb) is a complete example, a fictional marketplace.
  Check the repository before the first push:

  ```sh
  kiwi check /path/to/kb    # it compiles, ids are unique, no lint errors, the policy tests pass
  ```

  Once deployed, every pull request gets the `kiwi` check run, which fails only on new lint
  errors; `kiwi check` in the repository's own CI fails on any lint error.

- **People in `principals.yaml`**: each person who signs in has `sso: true` and their GitHub
  numeric user id (`github`, which `gh api user --jq .id` prints) or verified e-mails; list
  at least one person under `admins`.

- **Branch protection on `main`** (or the branch you serve): require pull requests, so the
  only way knowledge changes is a reviewed pull request, whoever or whatever opened it.
  `kiwi_propose` never writes to the served branch; the protection is what makes review
  binding.

## The two command lines

Kiwi has two command lines, both called `kiwi`, whose commands never overlap:

- **The authoring CLI** (`kiwi check`, `lint`, `build`, `policy test`, `query`, `bench`), a
  native binary for authors and CI. Each release attaches it for `x86_64-unknown-linux-gnu`,
  `aarch64-unknown-linux-gnu` and `aarch64-apple-darwin`, each listed in the release's
  `SHA256SUMS`:

  ```sh
  curl -fsSLO https://github.com/cooly-me/cooly-kiwi/releases/download/v0.3.2/kiwi-0.3.2-x86_64-unknown-linux-gnu.tar.gz
  curl -fsSLO https://github.com/cooly-me/cooly-kiwi/releases/download/v0.3.2/SHA256SUMS
  sha256sum --check --ignore-missing SHA256SUMS
  tar -xzf kiwi-0.3.2-x86_64-unknown-linux-gnu.tar.gz   # kiwi-0.3.2-x86_64-unknown-linux-gnu/kiwi
  ```

  From a clone, `cargo install --path crates/kiwi-cli` builds it (Rust 1.95 or newer).

- **The operator CLI** (`kiwi connect`, `token`, `secret`, `serve`, `upgrade`), the
  `cooly-kiwi` package each release attaches as `cooly-kiwi.tgz`. npx runs it from the latest
  release, with Node 22.5 or newer:

  ```sh
  npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz <command>
  ```

  `kiwi connect`, `kiwi token`, `kiwi secret`, `kiwi serve` and `kiwi upgrade` below mean
  that command. A pre-release is not the latest release: run its own tag's asset
  (`…/releases/download/v0.3.0-rc.1/cooly-kiwi.tgz`). In a clone, `pnpm kiwi <command>` builds
  and runs the clone's own version.

## Deploy on Cloudflare

You need a Cloudflare account on the Workers Paid plan (the Worker with the engine's wasm
modules is about 6 MB compressed, above the Free plan's 3 MB), and Node 22.5 or newer with
pnpm on your machine for the operator CLI.

### 1. Create the Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cooly-me/cooly-kiwi)

The button reads [`wrangler.jsonc`](../wrangler.jsonc) at the repository's root, copies the
repository into your GitHub account and builds it with Workers Builds, which then deploys
every push to your copy. On its setup page you name the Worker and its resources, and set the
variables (each is described there); keep `KIWI_FORGE` at `none` for now. Models are off
until you choose them: set `KIWI_EMBEDDER` (dense search) and `KIWI_RERANKER` to `workers-ai`
to use Workers AI, billed to your account; with both `off`, Kiwi answers lexically and sends
no text to a model.

| Binding           | Resource                                | Holds                                                                 | Created by                  |
| ----------------- | --------------------------------------- | --------------------------------------------------------------------- | --------------------------- |
| `KIWI_BLOBS`      | R2 bucket `kiwi-blobs`                  | segments, manifests, the compile cache, the telemetry archive         | the button                  |
| `KIWI_SHARD`      | Durable Object `ShardDO` (SQLite)       | a corpus shard: its hydrated segments, records, audit batches         | the button (migration `v1`) |
| `KIWI_CORPUS`     | Durable Object `CorpusDO` (SQLite)      | the corpus's lease, served snapshot, tokens, deny-list, audit anchors | the button (migration `v1`) |
| `KIWI_JOB_INDEX`  | Durable Object `JobIndexDO` (SQLite)    | one durable record per job                                            | the button (migration `v1`) |
| `KIWI_AI_GATE`    | Durable Object `AiGateDO` (SQLite)      | the account-wide Workers AI budget of background work                 | the button (migration `v1`) |
| `KIWI_EVENTS`     | Queue `kiwi-events`                     | audit and product events on their way to each destination             | the button                  |
| `KIWI_OAUTH_KV`   | KV namespace                            | the OAuth grants and tokens                                           | the button                  |
| `KIWI_AI`         | Workers AI                              | embeddings and rerank, once `KIWI_EMBEDDER` or `KIWI_RERANKER` chooses it | the button                  |
| `KIWI_JOBS`       | Workflow `kiwi-jobs`                    | builds, checks and other durable jobs                                 | the deploy                  |
| `KIWI_METRICS`    | Analytics Engine dataset `kiwi_metrics` | the deployment's metrics                                              | its first write             |
| `KIWI_RATE_LIMIT` | Workers Rate Limiting                   | 300 requests a minute: per principal on `/mcp`, per address elsewhere | the deploy                  |

The deploy also sets four cron triggers: every minute (audit batches), every five minutes
(the build reconcile tick), every hour (Connect's audit and OAuth clean-up) and every day
(token expiry notices and garbage collection).

Workers Builds runs `pnpm build`, then `pnpm run deploy` (`wrangler deploy`), and needs no Rust
toolchain: each release commit carries `host/packages/engine-wasm/wasm.lock`, the fingerprint
of the engine's sources and the SHA-256 of each wasm module built from them, and `pnpm build`
downloads the modules from the [release](https://github.com/cooly-me/cooly-kiwi/releases) and
accepts each only with the hash your tree's lock records. Deploy a released commit, as the
button does from `main`. Each module also carries a build-provenance attestation
(`gh attestation verify <file> --repo cooly-me/cooly-kiwi`). For engine sources no release
built, build the modules with Rust instead (`pnpm --filter @kiwi/engine-wasm build`, which
needs Rust and `wasm-bindgen-cli`).

What the button cannot do, and you do by hand: a bucket in a **location** or a
**jurisdiction** (step 2), the
**custom domain** (step 3), the **GitHub App** installation (step 4), the deployment's
**key** (step 5, which `kiwi connect` makes and sets) and the **secrets your governance
names** (step 6).

To deploy without the button: clone the repository, `pnpm install && pnpm build`, set the
variables in `wrangler.jsonc`, and run `pnpm run deploy`; wrangler creates what is missing.

### 2. Choose where data lives (optional)

**Near your readers.** Every request waits on the deployment's Durable Objects (its corpus
coordinator, its shards) and on its bucket, so they belong together, near the people and
agents who read the knowledge base. A Durable Object is created near the first request that
names it, and a new deployment's first requests come from crons, queue consumers and
Workflow steps that run anywhere, so without a hint its objects can land on different
continents and every call waits on each of them in turn. Set `KIWI_LOCATION_HINT` to one of
Cloudflare's location hints (`wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`,
`me`) on the button's form or in `vars`, before the first deploy, and create the bucket in
the matching location first, naming it in your copy's `wrangler.jsonc`:

```sh
npx wrangler r2 bucket create kiwi-blobs --location apac
```

The hint applies only to objects not yet created: an object never moves, so changing it
later places only objects made afterwards (a new corpus, a new shard). Moving a deployment
means a new one. A jurisdiction, when set, wins: objects then live in the jurisdiction,
wherever in it Cloudflare places them. An unknown hint fails every request rather than
placing anything.

**In a jurisdiction.** The jurisdiction is chosen together with a bucket that must exist
before the first deploy, and set in your copy's `wrangler.jsonc`. Data written before is not
moved.

1. Create the bucket in the jurisdiction (R2 has `eu` and `fedramp`):

   ```sh
   npx wrangler r2 bucket create kiwi-blobs-eu --jurisdiction eu
   ```

2. Name it, give the Workflow the same jurisdiction, and set `KIWI_JURISDICTION` (`eu`, `us`
   or `fedramp`):

   ```jsonc
   "vars": { …, "KIWI_JURISDICTION": "eu" },
   "r2_buckets": [{ "binding": "KIWI_BLOBS", "bucket_name": "kiwi-blobs-eu", "jurisdiction": "eu" }],
   "workflows": [{ "binding": "KIWI_JOBS", "name": "kiwi-jobs", "class_name": "KiwiJobs", "jurisdiction": "eu" }],
   ```

   A Workflow's jurisdiction is fixed when it is created, and `wrangler deploy` stops when it
   differs.

3. Push. `kiwi connect` refuses a configuration whose parts disagree (and says that R2 has no
   `us` jurisdiction, so a `us` deployment keeps its blobs elsewhere).

What it does:

- Every Kiwi Durable Object (shards, corpus coordinators, job records, the AI gate) is
  created in the jurisdiction and runs and stores its SQLite data only there.
- The deployment records its jurisdiction in the bucket (`residency.json`) and in each corpus
  coordinator on its first call. A coordinator refuses to serve when they disagree with
  `KIWI_JURISDICTION` or with each other: a jurisdiction changed after data was written, or a
  bucket swapped under the deployment, stops it instead of splitting its data.
- **Workers AI** runs wherever Cloudflare places it, so with a jurisdiction Kiwi does not use
  it unless `KIWI_WORKERS_AI` is `on`: it answers lexically and sends no text to a model.

The jurisdiction does not restrict the KV namespace (OAuth grants) or the queue (audit and
product events, which never hold content).

### 3. Give it a domain

Your deployment is identified by its https origin: it is the OAuth issuer, the MCP resource
is `<origin>/mcp`, and Connect delivers to it. Serve the Worker on a custom domain of a zone in
your account, in your copy's `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "kiwi.example.com", "custom_domain": true }],
"workers_dev": false,
```

and set `KIWI_ORIGIN` to `https://kiwi.example.com` (`kiwi connect --origin` sets it too). The
origin must be https on the default port; a `workers.dev` URL works as well.

### 4. Install the GitHub App

Install [Cooly Kiwi](https://github.com/apps/cooly-kiwi) on the account or organisation that
owns the knowledge repository, and select that repository. It asks for:

| Permission                | Access         | Why                                                                  |
| ------------------------- | -------------- | -------------------------------------------------------------------- |
| Contents                  | read and write | read each commit's tree and documents; write a proposal's branch     |
| Pull requests             | read and write | open a proposal's pull request                                       |
| Checks                    | read and write | post the pull-request check                                          |
| Metadata                  | read           | required by GitHub                                                   |
| Members (organisation)    | read           | check that the person registering a deployment owns the organisation |
| Email addresses (account) | read           | sign people in by their verified primary e-mail                      |

### 5. Register with Kiwi Connect

The Kiwi project runs [Kiwi Connect](../apps/connect/README.md) at
`https://connect.kiwi.cooly.me` for every deployment of the shared App. It relays GitHub's
signals to your deployment, mints one-hour installation tokens for requests your deployment
signs, and signs people in with GitHub; content flows directly between GitHub and your
deployment. Every token it mints is recorded, and `kiwi_admin connect_audit` reads that
record. [kiwi.cooly.me/privacy](https://kiwi.cooly.me/privacy) states what Connect receives
and stores.

Register from your copy of the repository, signed in to Cloudflare (`npx wrangler login`):

```sh
git clone https://github.com/<you>/<your copy> && cd <your copy>
pnpm install
kiwi connect --origin https://kiwi.example.com
```

It:

1. runs GitHub's device flow: open the address it prints and enter the code, as the
   installation's account or an owner of its organisation;
2. lists the installations of the App you administer and the repositories each covers, and
   asks which to serve (`--installation <id>` and `--repository owner/name` answer up front);
3. makes a new ES256 key and sets its private half as the Worker secret
   `KIWI_CONNECT_KEY_NEXT` (`wrangler secret put`, so the key never touches a file);
4. writes the forge into `wrangler.jsonc`: `KIWI_ORIGIN`, `KIWI_FORGE=connect`,
   `KIWI_CONNECT_URL`, `KIWI_INSTALLATION_ID`, `KIWI_REPOSITORY`;
5. waits until the deployment answers `/connect/verify` with the new key: commit and push
   `wrangler.jsonc` so Workers Builds deploys it (or pass `--deploy` to run `wrangler deploy`
   from your machine);
6. registers the origin and the public key with Connect, which asks `/connect/verify` the
   same question, so nobody can register a site they do not run;
7. only then sets the new key as `KIWI_CONNECT_KEY`, and deletes `KIWI_CONNECT_KEY_NEXT`
   (`wrangler secret delete`), so no second copy of the private key stays on the Worker.

The origin is your own: a name RFC 2606 reserves for examples (`example.com`, `.org` and
`.net`, `.example`, `.test`, `.invalid`, `.localhost`), as in these instructions and the
templates, is refused.

Run it again to replace the key: until the registration succeeds, requests to Connect keep
the key Connect knows. If it stops before the registration (the wait ran out, Connect refused),
nothing is registered, but the forge variables and `KIWI_CONNECT_KEY_NEXT` are already
written; run it again once the cause is fixed. If setting `KIWI_CONNECT_KEY` fails after the
registration, run it again: it registers another key.

If Connect is unreachable, builds, proposals and new sign-ins wait and queries keep working;
the reconcile tick compares GitHub's head with the served commit and catches up on any signal
that was lost.

### 6. Secrets your governance names

`.kiwi/kiwi.toml` names, never holds, the secrets of its sign-in provider and telemetry
destinations, each starting with `KIWI_USER_`. Set each one on the Worker; the value is read
from standard input or asked for without echo, and never printed:

```sh
kiwi secret set KIWI_USER_SIEM
```

### 7. Check it

`GET <origin>/healthz` answers `{"ok": true}`, and `GET <origin>/` names the MCP endpoint. Once
[an agent is connected](#connect-agents), an admin calls `kiwi_admin` with
`action: "status"` to see the origin, the served snapshot, the forge and the telemetry
destinations.

## Self-host with Node

The Node adapter runs the whole deployment in one process: the server, the shards and the
corpus coordinator as in-process actors over SQLite files (`node:sqlite`), durable jobs and an
event outbox in SQLite, and timers for the periodic work. Blobs live on the filesystem under
the data directory or in an S3-compatible bucket. It needs Node 22.5 or newer.

### Get it

Three ways to run the same server:

- **The container** ([`Dockerfile`](../Dockerfile)):

  ```sh
  git clone https://github.com/cooly-me/cooly-kiwi && cd cooly-kiwi
  docker build -t kiwi .
  docker run -p 8787:8787 -v kiwi-data:/data --env-file kiwi.env kiwi
  ```

  It serves HTTP on port 8787 with its data in `/data`: mount a volume there (or set the
  `KIWI_S3_*` variables and keep only the SQLite files on it), and give `kiwi.env`
  `KIWI_DATA_DIR=/data` or none, since the file's value replaces the image's.

- **The bundle**: one ES module and the engine's wasm modules beside it.

  ```sh
  git clone https://github.com/cooly-me/cooly-kiwi && cd cooly-kiwi
  pnpm install && pnpm build                  # the engine's released wasm modules
  pnpm --filter @kiwi/adapter-node build      # host/packages/adapter-node/{dist,wasm}
  ```

  Copy `dist/kiwi-node.mjs` and `wasm/` together (for example to `/opt/kiwi/`) and run
  `node /opt/kiwi/dist/kiwi-node.mjs`.

- **The operator CLI**: `kiwi serve --env-file kiwi.env` runs the same server from the
  `cooly-kiwi` package, which carries the bundle and the wasm modules.

### Configure

The process reads its variables from its environment.
[`deploy/node/kiwi.env.example`](../deploy/node/kiwi.env.example) is an environment file to
start from, which systemd (`EnvironmentFile=`), `docker run --env-file` and
`kiwi serve --env-file` all read; [configuration.md](configuration.md#deployment-variables)
lists every variable. Write values unquoted: Docker takes them verbatim while systemd strips
quotes. Keep the file readable by its owner only.

Secrets are files, `<KIWI_DATA_DIR>/secrets/<NAME>`, which `kiwi connect` and `kiwi secret
set` write ([configuration.md](configuration.md#secrets) says when each is read).

Outbound requests reach public addresses only, like a Worker with
`global_fetch_strictly_public`: every address a host resolves to is checked, and private IP
literals are refused, so a URL a caller names (a client metadata document, a webhook) can
never reach your network. The S3 bucket and the embedding and rerank endpoints are reached by
their own clients only, on their own host and port, and the OpenTelemetry collector by its
exporter. Any other internal host every request may reach (an OIDC provider) goes in
`KIWI_INTERNAL_HOSTS`.

### Connect

Start the process once (systemd's `StateDirectory` creates the data directory, owned by
`kiwi`), then point `kiwi connect` at its environment file, as root or as the user that owns
the data directory. It writes the key under `<KIWI_DATA_DIR>/secrets/` and the forge to the
file, and tells you when to restart the process: once so it reads the forge variables, and
once the key is registered.

```sh
sudo npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz connect --env-file /etc/kiwi/kiwi.env --origin https://kiwi.example.com
sudo systemctl restart kiwi    # when it asks
```

The same command's `secret set <NAME> --env-file /etc/kiwi/kiwi.env`, run with `sudo`, writes
a secret file the same way; `--data-dir` names the data directory when the file does not.

### Run

```sh
node dist/kiwi-node.mjs --port 8787 --host 127.0.0.1    # HTTP, the defaults
node dist/kiwi-node.mjs --stdio --principal alice       # one person's MCP session over stdio
kiwi serve --env-file kiwi.env [--port 8787] [--host 127.0.0.1]
kiwi serve --env-file kiwi.env --stdio --principal alice
kiwi serve --stdio --corpus ~/my-kb --principal alice    # a local repository, no GitHub
```

Over stdio, the person is the one `--principal` names and the client is `--client` (default
`cli`): a client listed in `principals.yaml` gets its grant, any other the `default_client`
grant. Whoever starts the process chooses the principal, so stdio is for a person's own
machine, never a shared service.

A session opened before the first snapshot answers `initialize` and lists its tools; each
tool call is refused with the typed error `no_snapshot` (the tool result's
`structuredContent.error`), which says where the first snapshot comes from, until one is
served, and the same session then reads it. Every call reads the snapshot served at that
moment, so a session follows each new commit. Its tool list lists `kiwi_admin` while the
principal administers through the session's client, as over HTTP; when a new snapshot
changes that, the client is sent `notifications/tools/list_changed`.

### Serve a local repository

`--corpus <dir>` serves a local Git repository with no GitHub, no App and no environment file:
the quickest way to try a knowledge base, on your own machine.

```sh
kiwi serve --stdio --corpus ~/my-kb --principal <your-login>
```

The server builds the commit checked out in `<dir>` when it starts and again whenever it
changes; uncommitted edits are not served until you commit them. Its data goes in
`<dir>/.kiwi/build/serve` (ignore `.kiwi/build/` in Git), and its origin is
`http://localhost:<port>`. There is no forge, so `kiwi_propose`, pull-request checks and
GitHub sign-in are off, and it says so. `KIWI_SOURCE` (an absolute path) does the same from
the environment, and `KIWI_FORGE` must then be `none`.

To give Claude Code the knowledge base this way, from the repository's directory:

```sh
claude mcp add kiwi-local -- npx -y https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz \
  serve --stdio --corpus "$PWD" --principal "$(gh api user --jq .login)"
```

A local session's channel is `stdio`, so it reads what the policy grants a principal over
`stdio` (the template's policy keeps restricted sections from it).

Put the HTTP listener behind a reverse proxy that terminates TLS for `KIWI_ORIGIN` (Caddy,
nginx, a load balancer) and rate-limits it. `KIWI_ORIGIN` must be https on the default port for
Connect, OAuth redirects and agents; only `http://localhost` and `http://127.0.0.1` are
accepted as plain http, for local use.

### systemd

[`deploy/node/kiwi.service`](../deploy/node/kiwi.service) is a hardened unit: it runs
`/opt/kiwi/dist/kiwi-node.mjs` as the user `kiwi`, with `/etc/kiwi/kiwi.env` as its environment
and `KIWI_DATA_DIR=/var/lib/kiwi` (`StateDirectory` creates it, owned by `kiwi`), and does not
restart on exit code 78:

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin kiwi
sudo install -D -m 600 deploy/node/kiwi.env.example /etc/kiwi/kiwi.env   # then edit it
sudo cp deploy/node/kiwi.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now kiwi
```

The process stops cleanly on `SIGTERM`. Jobs and undelivered events are kept in SQLite and
continue after the restart.

## Use your own GitHub App

A deployment may skip Kiwi Connect and use a GitHub App of its own: it then holds the App's
private key, client secret and webhook secret, and talks to GitHub alone.

1. **Create the App** (GitHub: Settings → Developer settings → GitHub Apps → New GitHub App),
   under the account or organisation that owns the knowledge repository:
   - **Callback URL**: `https://kiwi.example.com/oauth/callback`. Keep "Expire user
     authorization tokens" on, and leave "Request user authorization (OAuth) during
     installation" off.
   - **Webhook**: active, URL `https://kiwi.example.com/connect/signal`, with a random secret
     (`openssl rand -hex 32`). The deployment verifies `X-Hub-Signature-256` itself.
   - **Repository permissions**: Contents read and write, Pull requests read and write, Checks
     read and write, Metadata read.
   - **Account permissions**: Email addresses read-only.
   - **Subscribe to events**: Push, Pull request.
   - **Where can this App be installed**: only on this account.
2. **Generate a private key** (a `.pem`) and a **client secret**, and install the App on the
   knowledge repository.
3. **Configure the deployment**: set the variables `KIWI_FORGE=github-app`,
   `KIWI_GITHUB_APP_ID` (the App's id or client id), `KIWI_GITHUB_CLIENT_ID` and
   `KIWI_INSTALLATION_ID`, and the secrets:

   ```sh
   kiwi secret set KIWI_GITHUB_APP_KEY < app.private-key.pem
   kiwi secret set KIWI_GITHUB_CLIENT_SECRET
   kiwi secret set KIWI_GITHUB_WEBHOOK_SECRET
   ```

   (On Node, add `--env-file <path>`; on Cloudflare, `npx wrangler secret put` works too.)

`KIWI_CONNECT_URL` and `KIWI_CONNECT_KEY` are then unused, and `kiwi_admin connect_audit`
answers that the deployment does not use Connect.

## Connect agents

The MCP endpoint is `https://kiwi.example.com/mcp`. People's agents sign in with OAuth 2.1;
the deployment publishes its metadata at `/.well-known/oauth-authorization-server` and
`/.well-known/oauth-protected-resource`.

- **Claude Code**: `claude mcp add --transport http kiwi https://kiwi.example.com/mcp`, then
  `/mcp` in a session to sign in.
- **claude.ai**: Settings → Connectors → Add custom connector, with the same URL.

Only clients listed under `clients` in `.kiwi/principals.yaml` may authorize; there is no
consent page and no dynamic client registration, so the list is the consent, given in review.
A client is listed by the URL of its client metadata document (CIMD). Claude Code's is
`https://claude.ai/oauth/claude-code-client-metadata`:

```yaml
clients:
  - id: https://claude.ai/oauth/claude-code-client-metadata
    admin: true   # only if admins act through it
```

Claude on the web, desktop and mobile signs in through custom connectors as
`https://claude.ai/oauth/mcp-oauth-client-metadata` (redirect
`https://claude.ai/api/mcp/auth_callback`); list it beside Claude Code to let people use it.
List any other client by its own CIMD URL. A client without one gets an id an
admin creates with `kiwi_admin` (`action: "register_client"`, with `client_name` and
`redirect_uris`), which answers the id to list. A client listed with `admin: true` carries
`kiwi:admin` only through a loopback redirect, as native clients such as Claude Code use; the
same client signs people in elsewhere without it.

**Autonomous agents** use Kiwi tokens: an admin issues one for an agent principal (`kind:
agent` with an `owner`), and the agent sends it as `Authorization: Bearer kiwi_…`. A person
whose client has no OAuth issues a personal token with `kiwi_token`. From a terminal:

```sh
kiwi token create --agent release-bot --scopes kiwi:read,kiwi:propose --days 90
kiwi token create --agent release-bot,docs-bot --scopes kiwi:read --days 90   # one sign-in, "<agent> <token>" lines
kiwi token list [--owner release-bot] [--json]
kiwi token revoke <id>
```

An agent's token answers to the admin who issued it: it stops once that person is no longer
an admin. It needs no person to renew: the agent, or the machine that holds its token,
rotates it before it ends, and installs the new one in its place:

```sh
kiwi token rotate --origin https://kiwi.example.org < old-token > new-token
```

The new token lives `[tokens] agent_max_days` from then; the old one keeps working for a
day, then is refused (`token_retired`); never present it to rotate again once the new one
is in use (that revokes both, as a suspected theft).
A sign-in is needed only for an agent's first token, or after a revocation.

The commands sign the admin in through the browser with the CLI's own OAuth client, a
loopback redirect and PKCE; list that client once:

```yaml
clients:
  - id: https://kiwi.cooly.me/cli/client.json
    admin: true
```

In scripts, `KIWI_ADMIN_TOKEN` replaces the browser sign-in
([configuration.md](configuration.md#operator-cli)).

## Operate

Day-to-day operation goes through `kiwi_admin`, from an admin's agent
([configuration.md](configuration.md#kiwi_admin) lists every action):

- **Status**: `status` names the served snapshot, the forge and the destinations.
- **Shut someone out**: `deny` a principal, a client, a token or one OAuth grant for a time;
  `allow` lifts it; `revoke_token` ends a token for good.
- **Telemetry**: destinations are named in `.kiwi/kiwi.toml`. `telemetry` pauses a
  destination whose receiver is down (its events wait), resumes it, or replays the archive.
- **Knowledge gaps**: `gaps` lists the queries agents found nothing for, so writers know what
  to add.
- **Cursor key**: `rotate_cursor_key` replaces the key cursors are sealed with.
- **Records**: a service writes a record corpus through `POST <origin>/ingest/<corpus>` with
  a Kiwi token carrying `kiwi:ingest:<corpus>`.

Governance changes (people, clients, policy, destinations) take effect with the snapshot of
the commit that makes them, without a redeploy.

## Upgrades

**On Cloudflare**, a deployment is one Worker, so an upgrade is one deploy of the new release.
In your copy:

```sh
kiwi upgrade
```

fetches the latest release's tag (`--tag vX.Y.Z` for another), merges it into a new branch
`kiwi-upgrade/<tag>`, and prints the changes it brings. It never deploys and never touches
data: push the branch and merge it into your production branch, and Workers Builds deploys
it. When the merge stops at conflicts, it leaves you on that branch with the files to resolve;
when git cannot merge otherwise, it goes back to the branch you started from. A copy that
shares no history with Kiwi's repository (the button may copy the files without it) is
upgraded once with `--allow-unrelated-histories`: the release its files are from is recorded
as merged with every file kept, so only the new release's changes are merged.

Nothing else is migrated by hand:

- A deploy resets the Durable Objects' memory, not their SQLite storage, so shards reload
  their segments locally.
- Durable Objects switch to new code lazily, within minutes, so for a while a new Worker talks
  to old objects and the reverse. Every call between them is versioned, and each release reads
  what the previous one sends.
- The engine reads the previous segment format. After a release that changes how documents
  compile, the next commit's build rebuilds the snapshot in full while the old one keeps
  serving.

**On Node**, stop the process, replace `dist/kiwi-node.mjs` and `wasm/` (or rebuild the image),
and start it. The SQLite files and blobs stay.
