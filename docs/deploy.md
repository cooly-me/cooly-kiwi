# Deploy Kiwi

A Kiwi deployment serves one knowledge repository on GitHub to a team's agents. It runs
on Cloudflare as one Worker (the primary platform), or on your own machine as one Node
process. Both run the same server and engine, and both reach GitHub the same way: through
Kiwi Connect and the shared Cooly Kiwi GitHub App, or through a GitHub App of your own.
Every variable, secret and key named here is in [configuration.md](configuration.md).

- [Before you start](#before-you-start)
- [The two command lines](#the-two-command-lines)
- [Deploy on Cloudflare](#deploy-on-cloudflare)
- [Self-host with Node](#self-host-with-node)
- [Use your own GitHub App](#use-your-own-github-app)
- [Connect agents](#connect-agents)

## Before you start

- **A knowledge repository on GitHub**: Markdown documents and the governance files
  `.kiwi/kiwi.toml`, `.kiwi/policy.cedar` (with `.kiwi/policy.tests.yaml`),
  `.kiwi/principals.yaml` and `KIWIOWNERS`. The [`kiwi-author`](../skills/kiwi-author/SKILL.md)
  skill sets them up. Check the repository before the first push:

  ```sh
  kiwi check /path/to/kb    # compiles, unique ids, no lint errors, policy tests
  ```

  (`kiwi` here is the authoring CLI, [below](#the-two-command-lines).)

  Run `kiwi check` in the repository's CI too, so a pull request that breaks the policy or
  the ids never merges.

- **People in `principals.yaml`**: each person who signs in has `sso: true` and their
  GitHub numeric user id (`github`) or verified e-mails; list at least one person under
  `admins`.

- **Branch protection on `main`**: require pull requests, so that the only way knowledge
  changes is a reviewed pull request, whoever (or whatever) opened it. `kiwi_propose`
  never writes to `main`; the protection is what makes review binding.

## The two command lines

Kiwi has two command lines, both called `kiwi`, whose commands never overlap:

- **The authoring CLI** (`kiwi check`, `lint`, `build`, `policy test`, `query`, `bench`), a
  native binary for authors and CI. Each release attaches it as
  `kiwi-<version>-<target>.tar.gz` for `x86_64-unknown-linux-gnu`,
  `aarch64-unknown-linux-gnu` and `aarch64-apple-darwin`, each listed in the release's
  `SHA256SUMS`:

  ```sh
  curl -fsSLO https://github.com/cooly-me/cooly-kiwi/releases/download/v0.3.0/kiwi-0.3.0-x86_64-unknown-linux-gnu.tar.gz
  curl -fsSLO https://github.com/cooly-me/cooly-kiwi/releases/download/v0.3.0/SHA256SUMS
  sha256sum --check --ignore-missing SHA256SUMS
  tar -xzf kiwi-0.3.0-x86_64-unknown-linux-gnu.tar.gz   # ./kiwi
  ```

  From a clone, `cargo install --path crates/kiwi-cli` builds it (Rust 1.95 or newer).

- **The operator CLI** (`kiwi connect`, `token`, `secret`, `serve`, `upgrade`), the
  `cooly-kiwi` package, which each release attaches as `cooly-kiwi.tgz`. npx runs it from the
  latest release with Node 22.5 or newer:

  ```sh
  npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz <command>
  ```

  `kiwi connect`, `kiwi token`, `kiwi secret`, `kiwi serve` and `kiwi upgrade` below mean
  that command. A pre-release is not the latest release: run its own tag's asset
  (`…/releases/download/v0.3.0-rc.1/cooly-kiwi.tgz`). In a clone, `pnpm kiwi <command>`
  builds and runs the package of the clone's own version.

## Deploy on Cloudflare

You need a Cloudflare account on the Workers Paid plan (the Worker, with the engine's wasm
modules, is about 4 MB compressed, above the Free plan's 3 MB), and Node 22.5 or newer
with pnpm on your machine for the operator CLI.

### 1. Create the Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cooly-me/cooly-kiwi)

The button reads [`wrangler.jsonc`](../wrangler.jsonc) at the repository's root, copies the
repository into your GitHub account and builds it with Workers Builds, which then deploys
every push to your copy. On its setup page you name the Worker and its resources, and set
the variables (each one is described there); keep `KIWI_FORGE` at `none` for now.

| Binding           | Resource                                | Holds                                                                 | Created by                  |
| ----------------- | --------------------------------------- | --------------------------------------------------------------------- | --------------------------- |
| `KIWI_BLOBS`      | R2 bucket `kiwi-blobs`                  | segments, manifests, the compile cache, the telemetry archive         | the button                  |
| `KIWI_SHARD`      | Durable Object `ShardDO` (SQLite)       | a corpus shard: its hydrated segments, records, audit batches         | the button (migration `v1`) |
| `KIWI_CORPUS`     | Durable Object `CorpusDO` (SQLite)      | the corpus's lease, served snapshot, tokens, deny-list, audit anchors | the button (migration `v1`) |
| `KIWI_JOB_INDEX`  | Durable Object `JobIndexDO` (SQLite)    | one durable record per job                                            | the button (migration `v1`) |
| `KIWI_AI_GATE`    | Durable Object `AiGateDO` (SQLite)      | the account-wide Workers AI budget of background work                 | the button (migration `v1`) |
| `KIWI_EVENTS`     | Queue `kiwi-events`                     | audit and product events on their way to each destination             | the button                  |
| `KIWI_OAUTH_KV`   | KV namespace                            | the OAuth grants and tokens                                           | the button                  |
| `KIWI_AI`         | Workers AI                              | embeddings and rerank                                                 | the button                  |
| `KIWI_JOBS`       | Workflow `kiwi-jobs`                    | builds, checks and other durable jobs                                 | the deploy                  |
| `KIWI_METRICS`    | Analytics Engine dataset `kiwi_metrics` | the deployment's metrics                                              | its first write             |
| `KIWI_RATE_LIMIT` | Workers Rate Limiting                   | 300 requests a minute: per principal on `/mcp`, per address elsewhere | the deploy                  |

The deploy also sets four cron triggers for the server's periodic work: every minute
(audit batches), every five minutes (the build reconcile tick), every hour (Connect's audit
and OAuth clean-up) and every day (token expiry notices and garbage collection).

Workers Builds runs `pnpm build`, then `pnpm run deploy` (`wrangler deploy`). The build needs
no Rust toolchain. Each release commit carries `host/packages/engine-wasm/wasm.lock`: the
fingerprint of the engine's sources and the SHA-256 of each wasm module built from them.
`pnpm build` downloads the modules from the [release](https://github.com/cooly-me/cooly-kiwi/releases)
and accepts each only with the hash your own tree's lock records, so deploy a released
commit, as the button does from `main`. Each module also carries a build-provenance
attestation (`gh attestation verify <file> --repo cooly-me/cooly-kiwi`). A copy whose engine
sources no release built has no lock for them: build the modules with Rust instead
(`pnpm --filter @kiwi/engine-wasm build`, which needs Rust and `wasm-bindgen-cli`).

What the button cannot do, and you do by hand:

- the **custom domain** (step 3), on a zone of your account;
- a bucket in a **location** or a **jurisdiction** (step 2), which must exist before the
  first deploy that binds it;
- the **GitHub App** installation (step 4) and the deployment's **key** (step 5,
  `kiwi connect` makes and sets it);
- the **secrets your governance names** (step 6).

To deploy by hand instead: clone the repository, `pnpm install && pnpm build`, set the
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

**In a jurisdiction.** The jurisdiction is not on the button's form: it is chosen together with a bucket that must
exist first, before the first deploy, and set in your copy's `wrangler.jsonc`. Data written
before is not moved.

1. Create the bucket in the jurisdiction (R2 has `eu` and `fedramp`):

   ```sh
   npx wrangler r2 bucket create kiwi-blobs-eu --jurisdiction eu
   ```

2. Name it, give the Workflow the same jurisdiction, and set `KIWI_JURISDICTION` (`eu`,
   `us` or `fedramp`):

   ```jsonc
   "vars": { …, "KIWI_JURISDICTION": "eu" },
   "r2_buckets": [{ "binding": "KIWI_BLOBS", "bucket_name": "kiwi-blobs-eu", "jurisdiction": "eu" }],
   "workflows": [{ "binding": "KIWI_JOBS", "name": "kiwi-jobs", "class_name": "KiwiJobs", "jurisdiction": "eu" }],
   ```

   A Workflow's jurisdiction is fixed when it is created (wrangler 4.152 or newer; the
   repository's is newer), and `wrangler deploy` stops when it differs.

3. Push. `kiwi connect` refuses a configuration whose parts disagree (and says that R2 has
   no `us` jurisdiction, so a `us` deployment keeps its blobs elsewhere).

What it does:

- Every Kiwi Durable Object (shards, corpus coordinators, job records, the AI gate) is
  created in the jurisdiction and runs and stores its SQLite data only there. An unknown
  value fails every request rather than storing anywhere.
- The deployment records its jurisdiction in the bucket (`residency.json`) and in each
  corpus coordinator, on its first call. A coordinator refuses to serve when they disagree
  with `KIWI_JURISDICTION` or with each other: a jurisdiction changed after data was
  written, or a bucket swapped under the deployment, stops it instead of splitting its data.
- **Workers AI** runs wherever Cloudflare places it, so with a jurisdiction Kiwi does not
  use it unless `KIWI_WORKERS_AI` is `on`: it answers lexically (BM25 and exact lookups)
  and never sends text to a model.

The jurisdiction does not restrict the KV namespace (OAuth grants), the queue (audit and
product events, which never hold content) or a Workflow's settings.

### 3. Give it a domain

Your deployment is identified by its https origin: it is the OAuth issuer, the MCP
resource is `<origin>/mcp`, and Connect delivers to it. Serve the Worker on a custom
domain of a zone in your account, in your copy's `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "kiwi.example.com", "custom_domain": true }],
"workers_dev": false,
```

and set `KIWI_ORIGIN` to `https://kiwi.example.com` (`kiwi connect --origin` sets it too).
The origin must be https on the default port; Connect refuses anything else. A
`workers.dev` URL works as an origin as well.

### 4. Install the GitHub App

Install [Cooly Kiwi](https://github.com/apps/cooly-kiwi) on the account or organisation
that owns the knowledge repository, and select that repository. It asks for:

| Permission                | Access         | Why                                                                  |
| ------------------------- | -------------- | -------------------------------------------------------------------- |
| Contents                  | read and write | read each commit's tree and documents; write a proposal's branch     |
| Pull requests             | read and write | open a proposal's pull request                                       |
| Checks                    | read and write | post the pull-request check                                          |
| Metadata                  | read           | required by GitHub                                                   |
| Members (organisation)    | read           | check that the person registering a deployment owns the organisation |
| Email addresses (account) | read           | sign people in by their verified primary e-mail                      |

### 5. Register with Kiwi Connect

A GitHub App has one webhook URL and one private key, so the Kiwi project runs
[Kiwi Connect](../apps/connect/README.md) at `https://connect.kiwi.cooly.me` for every
deployment of the shared App. For your installation, Connect:

- verifies each GitHub webhook and forwards a minimal signed signal (installation,
  repository id and name, ref, sha, pull request number, event kind) to
  `<origin>/connect/signal`, never content or commit messages;
- mints one-hour installation tokens, limited to your installation, for requests your
  deployment signs with its key; content then flows directly between GitHub and your
  deployment;
- signs people in with GitHub and hands your deployment a signed assertion of their
  GitHub id and verified e-mail.

Every token Connect mints is recorded, and your deployment reads that record through
`kiwi_admin connect_audit`. [kiwi.cooly.me/privacy](https://kiwi.cooly.me/privacy) states
what Connect receives and stores.

Register from your copy of the repository, signed in to Cloudflare (`npx wrangler login`):

```sh
git clone https://github.com/<you>/<your copy> && cd <your copy>
pnpm install
kiwi connect --origin https://kiwi.example.com
```

(`pnpm kiwi connect …` runs the same command from the copy itself.) It:

1. runs GitHub's device flow: open the address it prints and enter the code, as the
   installation's account or an owner of its organisation;
2. lists the installations of the App you administer and the repositories each covers, and
   asks which to serve (`--installation <id>` and `--repository owner/name` answer up front);
3. makes a new ES256 key and sets its private half as the Worker secret
   `KIWI_CONNECT_KEY_NEXT` (`wrangler secret put`, so the key never touches a file), beside
   the key Connect knows, which keeps signing the deployment's requests meanwhile;
4. writes the forge into `wrangler.jsonc`: `KIWI_ORIGIN`, `KIWI_FORGE=connect`,
   `KIWI_CONNECT_URL`, `KIWI_INSTALLATION_ID`, `KIWI_REPOSITORY`;
5. waits until the deployment answers `/connect/verify` with the new key: commit and push
   `wrangler.jsonc` so Workers Builds deploys it (or pass `--deploy` to run
   `wrangler deploy` from your machine);
6. registers the origin and the public key with Connect, which asks `/connect/verify` the
   same question, so nobody can register a site they do not run;
7. only then sets the new key as `KIWI_CONNECT_KEY`.

`kiwi connect --help` lists its options (`--config`, `--connect-url`, `--timeout`). Run it
again to replace the key. If it stops before the registration (the wait ran out, Connect
refused), nothing changed for the deployment, which keeps the key Connect knows; it says
so and what to do. If setting `KIWI_CONNECT_KEY` fails after the registration, run it
again: it registers another key.

The deployment's variables for Connect:

| Variable               | Value                                  |
| ---------------------- | -------------------------------------- |
| `KIWI_ORIGIN`          | `https://kiwi.example.com`             |
| `KIWI_CORPUS_NAME`     | `default`, or your corpus's name       |
| `KIWI_FORGE`           | `connect`                              |
| `KIWI_CONNECT_URL`     | `https://connect.kiwi.cooly.me`        |
| `KIWI_INSTALLATION_ID` | the installation's id                  |
| `KIWI_REPOSITORY`      | the knowledge repository, `owner/name` |
| `KIWI_BRANCH`          | `main`, or the branch you serve        |

If Connect is unreachable, builds, proposals and new sign-ins wait and queries keep
working; a scheduled reconcile compares GitHub's head with the served commit and catches
up on any signal that was lost.

### 6. Secrets your governance names

`.kiwi/kiwi.toml` names, never holds, the secrets of its sign-in provider and telemetry
destinations. Each name starts with `KIWI_USER_`, a prefix no secret of the deployment
itself uses. Set each one on the Worker; the value is read from standard input or asked
for without echo, and never printed:

```sh
kiwi secret set KIWI_USER_SIEM
```

The command refuses any other name but your own GitHub App's secrets (below); `kiwi
connect` alone sets `KIWI_CONNECT_KEY`.

### 7. Check it

`GET <origin>/healthz` answers `{"ok": true}`, and `GET <origin>/` names the MCP
endpoint. An admin's agent calls `kiwi_admin` with `action: "status"` to see the origin,
the served snapshot, the forge and the telemetry destinations.

### Upgrading

A deployment is one Worker, so an upgrade is one deploy of the new release. In your copy:

```sh
kiwi upgrade
```

fetches the latest release's tag (`--tag vX.Y.Z` for another), merges it into a new branch
`kiwi-upgrade/<tag>`, and prints the changes it brings. It never deploys and never touches
data: push the branch and merge it into your production branch, and Workers Builds
deploys it. A copy that shares no history with Kiwi's repository (the button may copy the
files without it) is upgraded once with `--allow-unrelated-histories`: the release its files
are from (its packages' version) is recorded as merged with every file kept, so only the
new release's changes are merged; later upgrades need no flag. When git cannot merge, it
leaves you on the branch you started from. Nothing else is migrated by hand:

- A deploy resets the Durable Objects' memory, not their SQLite storage, so shards reload
  their segments locally.
- Durable Objects switch to new code lazily, within minutes, so for a while a new Worker
  talks to old objects and the reverse. Every call between them is versioned, and each
  release reads what the previous one sends.
- The engine reads the previous segment format and re-encodes in the background; a
  release that changes how documents compile rebuilds the snapshot in full while the old
  one keeps serving.

## Self-host with Node

The Node adapter runs the whole deployment in one process: the server, the shards and
the corpus coordinator as in-process actors over SQLite files (`node:sqlite`), durable
jobs and an event outbox in SQLite, and timers for the periodic work. Blobs live on the
filesystem under the data directory or in an S3-compatible bucket. It needs Node 22.5 or
newer.

### Get it

Three ways to run the same server:

- **The container** ([`Dockerfile`](../Dockerfile)):

  ```sh
  git clone https://github.com/cooly-me/cooly-kiwi && cd cooly-kiwi
  docker build -t kiwi .
  docker run -p 8787:8787 -v kiwi-data:/data --env-file kiwi.env kiwi
  ```

  It serves HTTP on port 8787 with `KIWI_DATA_DIR=/data` (mount a volume there, or set the
  `KIWI_S3_*` variables and keep only the SQLite files on it).

- **The bundle**: one ES module and the engine's wasm modules beside it.

  ```sh
  git clone https://github.com/cooly-me/cooly-kiwi && cd cooly-kiwi
  pnpm install && pnpm build                  # pnpm build: the engine's released wasm modules
  pnpm --filter @kiwi/adapter-node build      # host/packages/adapter-node/{dist,wasm}
  ```

  Copy `dist/kiwi-node.mjs` and `wasm/` together (for example to `/opt/kiwi/`) and run
  `node /opt/kiwi/dist/kiwi-node.mjs`.

- **The operator CLI**: `kiwi serve --env-file kiwi.env` runs the same server from the
  `cooly-kiwi` package ([the two command lines](#the-two-command-lines)), which carries the
  bundle and the wasm modules.

As on Cloudflare, `pnpm build` downloads the wasm modules a release built from the same
sources; for unreleased engine sources, build them with Rust instead
(`pnpm --filter @kiwi/engine-wasm build`).

### Configure

The process reads its variables from its environment.
[`deploy/node/kiwi.env.example`](../deploy/node/kiwi.env.example) lists every one, for an
environment file that systemd (`EnvironmentFile=`), `docker run --env-file` and
`kiwi serve --env-file` all read. Write values unquoted: Docker takes them verbatim while
systemd strips quotes, so `kiwi connect` refuses to write a value they would read
differently. Keep the file readable by its owner only.

Secrets are files: `<KIWI_DATA_DIR>/secrets/<NAME>`, one per secret, verbatim (a PEM key
keeps its line breaks), mode 600 and owned by the user Kiwi runs as. Kiwi reads one when the
environment has no variable of that name, at each use, so a key `kiwi connect` writes is
served without a restart. A secret file Kiwi may not read stops it at start with exit code
78 and a message naming the file; the systemd unit does not restart on that code.

| Variable                                                                                   | Meaning                                                                                                                  |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `KIWI_ORIGIN`                                                                              | the https origin your proxy serves (`http://localhost:<port>` for local use)                                             |
| `KIWI_DATA_DIR`                                                                            | where the SQLite files and, by default, the blobs live (required)                                                        |
| `KIWI_CORPUS_NAME`                                                                         | the corpus (default `default`)                                                                                           |
| `KIWI_FORGE`, `KIWI_CONNECT_URL`, `KIWI_INSTALLATION_ID`, `KIWI_REPOSITORY`, `KIWI_BRANCH` | as on Cloudflare                                                                                                         |
| `KIWI_CONNECT_KEY`, `KIWI_CONNECT_KEY_NEXT`                                                | the deployment's ES256 private JWK, and the one being registered (secrets, written by `kiwi connect`)                   |
| `KIWI_S3_BUCKET`, `KIWI_S3_ENDPOINT`, `KIWI_S3_REGION`, `KIWI_S3_PREFIX`                   | an S3 bucket instead of the filesystem (`KIWI_S3_REGION` defaults to `auto`)                                             |
| `KIWI_S3_ACCESS_KEY_ID`, `KIWI_S3_SECRET_ACCESS_KEY`                                       | its credentials                                                                                                          |
| `KIWI_EMBED_URL`, `KIWI_EMBED_MODEL`, `KIWI_EMBED_DIMENSIONS`                              | an OpenAI-compatible embedding endpoint (`POST <url>/embeddings`), its model and vector length; none answers lexically |
| `KIWI_EMBED_API_KEY`                                                                       | its key, sent as a bearer token (secret)                                                                                 |
| `KIWI_EMBED_QUERY_PREFIX`, `KIWI_EMBED_DOCUMENT_PREFIX`                                    | text put before each query and each passage (a model's task prompt, such as e5's `query: `)                              |
| `KIWI_RERANK_URL`, `KIWI_RERANK_MODEL`, `KIWI_RERANK_API_KEY`                              | a rerank endpoint (`POST <url>/rerank`, the shape vLLM, TEI and Jina serve), its model and key (secret)                  |
| `KIWI_INTERNAL_HOSTS`                                                                      | comma-separated `host[:port]`s (`[v6]:port`) on your private network every outbound request may reach; no port: 80 and 443 |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`                                | your OpenTelemetry collector, and its headers (`name=value,…`, values URL-encoded)                                       |
| `KIWI_COMPONENTS`                                                                          | a module whose default export is `(env) => components`, to replace the engine binding (default: the bundled engine)       |
| `KIWI_USER_*`                                                                              | the secrets `.kiwi/kiwi.toml` names                                                                                      |

Outbound requests reach public addresses only (resolved addresses are checked and IP
literals refused), like a Worker with `global_fetch_strictly_public`, so a URL a caller
names (a client metadata document, a webhook) can never reach your network. The S3 bucket
and the embedding and rerank endpoints are reached by their own clients only, on their own
host and port; the OpenTelemetry collector is reached by its exporter. Any other internal
host every request may reach (an OIDC provider) is listed in `KIWI_INTERNAL_HOSTS` with
its port.

To connect a Node deployment, start it once (systemd's `StateDirectory` creates the data
directory, owned by `kiwi`), then point `kiwi connect` at its environment file, as root or as
the user that owns the data directory. It writes the key under
`<KIWI_DATA_DIR>/secrets/`, owned by that user, and the forge to the file, and waits while
you restart the process the first time:

```sh
sudo npx https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz connect --env-file /etc/kiwi/kiwi.env --origin https://kiwi.example.com
sudo systemctl restart kiwi    # when it asks: the first time, and once the key is registered
```

The same command's `secret set <NAME> --env-file /etc/kiwi/kiwi.env`, run with `sudo`,
writes a secret file the same way (`KIWI_USER_*`, your own App's, and `KIWI_S3_SECRET_ACCESS_KEY`,
`KIWI_EMBED_API_KEY`, `KIWI_RERANK_API_KEY`); `--data-dir` names the data directory when the
file does not.

### Run

```sh
node dist/kiwi-node.mjs --port 8787 --host 127.0.0.1    # HTTP, the defaults
node dist/kiwi-node.mjs --stdio --principal alice       # one person's MCP session over stdio
kiwi serve --env-file kiwi.env [--port 8787] [--host 127.0.0.1]
kiwi serve --env-file kiwi.env --stdio --principal alice
```

Over stdio, the person is the one `--principal` names and the client is `--client`
(default `cli`), with the grant `default_client` gives in `principals.yaml`. Whoever
starts the process chooses the principal, so stdio is for a person's own machine, never a
shared service.

Put the HTTP listener behind a reverse proxy that terminates TLS for `KIWI_ORIGIN`
(Caddy, nginx, a load balancer). `KIWI_ORIGIN` must be https on the default port for
Connect, OAuth redirects and agents; only `http://localhost` and `http://127.0.0.1` are
accepted as plain http, for local use.

### systemd

[`deploy/node/kiwi.service`](../deploy/node/kiwi.service) is a hardened unit: it runs
`/opt/kiwi/dist/kiwi-node.mjs` as the user `kiwi`, with `/etc/kiwi/kiwi.env` (mode 600)
as its environment and `KIWI_DATA_DIR=/var/lib/kiwi` (`StateDirectory` creates it, owned
by `kiwi`), and does not restart on exit code 78 (a configuration it cannot run with):

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin kiwi
sudo install -m 600 deploy/node/kiwi.env.example /etc/kiwi/kiwi.env   # then edit it
sudo cp deploy/node/kiwi.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now kiwi
```

The process stops cleanly on `SIGTERM`. Jobs and undelivered events are kept in SQLite
and continue after the restart.

### Upgrading

Stop the process, replace `dist/kiwi-node.mjs` and `wasm/` (or rebuild the image), start
it. The SQLite files and blobs stay; the engine reads the previous segment format and
re-encodes in the background. In a clone, `kiwi upgrade` merges the latest
release into a branch first.

## Use your own GitHub App

A deployment may skip Kiwi Connect and use a GitHub App of its own: it then holds the
App's private key, client secret and webhook secret, and talks to GitHub alone.

1. **Create the App** (GitHub: Settings → Developer settings → GitHub Apps → New GitHub
   App), under the account or organisation that owns the knowledge repository:
   - **Callback URL**: `https://kiwi.example.com/oauth/callback`. Keep "Expire user
     authorization tokens" on, and leave "Request user authorization (OAuth) during
     installation" off.
   - **Webhook**: active, URL `https://kiwi.example.com/connect/signal`, with a random
     secret of at least 32 characters (`openssl rand -hex 32`). The deployment verifies
     `X-Hub-Signature-256` itself.
   - **Repository permissions**: Contents read and write, Pull requests read and write,
     Checks read and write, Metadata read.
   - **Account permissions**: Email addresses read-only.
   - **Subscribe to events**: Push, Pull request.
   - **Where can this App be installed**: only on this account.
2. **Generate a private key** (a `.pem`) and a **client secret**, and install the App on
   the knowledge repository.
3. **Configure the deployment**:

   | Variable               | Value                                   |
   | ---------------------- | --------------------------------------- |
   | `KIWI_FORGE`           | `github-app`                            |
   | `KIWI_GITHUB_APP_ID`   | the App's id (or its client id)         |
   | `KIWI_GITHUB_CLIENT_ID`| the App's client id                     |
   | `KIWI_INSTALLATION_ID` | the installation's id                   |

   | Secret                       | Value                                  |
   | ---------------------------- | -------------------------------------- |
   | `KIWI_GITHUB_APP_KEY`        | the private key, the whole `.pem`      |
   | `KIWI_GITHUB_CLIENT_SECRET`  | the client secret                      |
   | `KIWI_GITHUB_WEBHOOK_SECRET` | the webhook secret                     |

   Set each secret with `kiwi secret set KIWI_GITHUB_APP_KEY < app.private-key.pem`
   (on Node, add `--env-file <path>`), and the same for the other two; on Cloudflare,
   `npx wrangler secret put` works too.

`KIWI_CONNECT_URL` and `KIWI_CONNECT_KEY` are then unused, and `kiwi_admin
connect_audit` answers that the deployment does not use Connect. `KIWI_FORGE=none` runs
without GitHub at all: no builds from commits, no proposals and no GitHub sign-in.

## Connect agents

The MCP endpoint is `https://kiwi.example.com/mcp`. People's agents sign in with OAuth
2.1; the deployment publishes its metadata at
`/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`.

- **Claude Code**: `claude mcp add --transport http kiwi https://kiwi.example.com/mcp`,
  then `/mcp` in a session to sign in.
- **claude.ai**: Settings → Connectors → Add custom connector, with the same URL.

Only clients listed under `clients` in `.kiwi/principals.yaml` may authorize; there is no
consent page and no dynamic client registration, so the list is the consent, given in
review. A client is listed by the URL of its client metadata document (CIMD). Claude
Code's is `https://claude.ai/oauth/claude-code-client-metadata`, so listing it is all the first
client needs:

```yaml
clients:
  - id: https://claude.ai/oauth/claude-code-client-metadata
    admin: true   # only if admins act through it
```

`kiwi:admin` reaches a client only through a loopback redirect (`http://127.0.0.1`,
`localhost` or `[::1]`, as native clients such as Claude Code and the Kiwi CLI use): a
client listed with `admin: true` is described by a document its publisher can change, so a
request for `kiwi:admin` with any other redirect is refused on the spot. The same client
still signs people in elsewhere without the admin scope.

List claude.ai or any other client by its own CIMD URL. A client without one gets an id an
admin creates with `kiwi_admin` (`action: "register_client"`, with `client_name` and
`redirect_uris`), which answers the id to list. A client that may carry an admin's rights
says `admin: true`.

Autonomous agents use Kiwi tokens: an admin issues one with `kiwi_admin`
(`action: "issue_token"`, for an agent principal with `kind: agent` and an `owner`), and
the agent sends it as `Authorization: Bearer kiwi_…`. A person whose client has no OAuth
issues a personal token with `kiwi_token` (at most 90 days). Every token is shown once,
stored hashed, and revoked at once with `kiwi_admin` (`revoke_token`, or `deny` for a
principal, a client or one OAuth grant).

An admin issues, lists and revokes agents' tokens from a terminal too:

```sh
kiwi token create --agent release-bot --scopes kiwi:read,kiwi:propose --days 90
kiwi token list [--owner release-bot] [--json]
kiwi token revoke <id>
```

The commands call `kiwi_admin` on `<origin>/mcp` (`--origin`, or `KIWI_ORIGIN`, or the
`KIWI_ORIGIN` of `wrangler.jsonc` or `--env-file`). They sign the admin in through the
browser with the CLI's own OAuth client, a loopback redirect and PKCE, at the deployment's
own authorization endpoint only; list the client once, as one that may carry an admin's
rights:

```yaml
clients:
  - id: https://kiwi.cooly.me/cli/client.json
    admin: true
```

The access token serves that one command and is never stored. In scripts, set
`KIWI_ADMIN_TOKEN` to an admin's access token instead; it is sent only to an origin named
with `--origin` or `KIWI_ORIGIN`, never to one read from a configuration file. `token create` prints the new token
once, alone on standard output, and its details on standard error.
