# Deploy Kiwi

A Kiwi deployment serves one knowledge repository on GitHub to a team's agents. It runs
on Cloudflare as one Worker (the primary platform), or on your own machine as one Node
process. Both run the same server and engine, and both reach GitHub the same way: through
Kiwi Connect and the shared Cooly Kiwi GitHub App, or through a GitHub App of your own.
Every variable, secret and key named here is in [configuration.md](configuration.md).

- [Before you start](#before-you-start)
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
  cargo install --path crates/kiwi-cli   # Rust 1.95 or newer
  kiwi check /path/to/kb                 # compiles, unique ids, no lint errors, policy tests
  ```

  Run `kiwi check` in the repository's CI too, so a pull request that breaks the policy or
  the ids never merges.

- **People in `principals.yaml`**: each person who signs in has `sso: true` and their
  GitHub numeric user id (`github`) or verified e-mails; list at least one person under
  `admins`.

- **Branch protection on `main`**: require pull requests, so that the only way knowledge
  changes is a reviewed pull request, whoever (or whatever) opened it. `kiwi_propose`
  never writes to `main`; the protection is what makes review binding.

## Deploy on Cloudflare

### 1. Create the Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cooly-me/cooly-kiwi)

The button copies the repository into your GitHub account and deploys one Worker with
everything its configuration binds:

| Binding          | Resource                                                        | Holds                                                                |
| ---------------- | --------------------------------------------------------------- | -------------------------------------------------------------------- |
| `KIWI_BLOBS`     | R2 bucket `kiwi-blobs`                                          | segments, manifests, the compile cache, the telemetry archive         |
| `KIWI_SHARD`     | Durable Object `ShardDO` (SQLite)                               | a corpus shard: its hydrated segments, records, audit batches        |
| `KIWI_CORPUS`    | Durable Object `CorpusDO` (SQLite)                              | the corpus's lease, served snapshot, tokens, deny-list, audit anchors |
| `KIWI_JOB_INDEX` | Durable Object `JobIndexDO` (SQLite)                            | one durable record per job                                           |
| `KIWI_AI_GATE`   | Durable Object `AiGateDO` (SQLite)                              | the account-wide Workers AI budget of background work                |
| `KIWI_JOBS`      | Workflow `kiwi-jobs`                                            | builds, checks and other durable jobs                                |
| `KIWI_EVENTS`    | Queue `kiwi-events`                                             | audit and product events on their way to each destination            |
| `KIWI_OAUTH_KV`  | KV namespace                                                    | the OAuth grants and tokens                                          |
| `KIWI_AI`        | Workers AI                                                      | embeddings and rerank                                                |
| `KIWI_METRICS`   | Analytics Engine dataset `kiwi_metrics`                         | the deployment's metrics                                             |
| `KIWI_RATE_LIMIT`| Workers Rate Limiting                                           | 300 requests a minute: per principal on `/mcp`, per client address elsewhere |

Three cron triggers run the server's periodic work: every minute (audit batches), every
hour (Connect's audit and OAuth clean-up) and every day (token expiry notices).
[`host/packages/adapter-cloudflare/wrangler.template.jsonc`](../host/packages/adapter-cloudflare/wrangler.template.jsonc)
is the configuration, with every variable and secret explained.

To deploy by hand instead, copy that configuration into your own project and run
`npx wrangler deploy`; wrangler creates what is missing.

### 2. Choose where data lives (optional)

The R2 bucket can be created in a jurisdiction (`eu` or `fedramp`), which keeps the
segments, manifests, compile cache and telemetry archive in it. Create the bucket before
the first deploy and name the jurisdiction in the binding:

```sh
npx wrangler r2 bucket create kiwi-blobs --jurisdiction eu
```

```jsonc
"r2_buckets": [{ "binding": "KIWI_BLOBS", "bucket_name": "kiwi-blobs", "jurisdiction": "eu" }]
```

Workers AI runs wherever Cloudflare places it, so a deployment that must keep content in
one region removes the `ai` binding: without it, Kiwi answers lexically (BM25 and exact
lookups) and never sends text to a model.

### 3. Give it a domain

Your deployment is identified by its https origin: it is the OAuth issuer, the MCP
resource is `<origin>/mcp`, and Connect delivers to it. Serve the Worker on a custom
domain of a zone in your account, in the Worker's configuration:

```jsonc
"routes": [{ "pattern": "kiwi.example.com", "custom_domain": true }],
"workers_dev": false,
```

and set `KIWI_ORIGIN` to `https://kiwi.example.com`. The origin must be https on the
default port; Connect refuses anything else.

### 4. Install the GitHub App

Install [Cooly Kiwi](https://github.com/apps/cooly-kiwi) on the account or organisation
that owns the knowledge repository, and select that repository. It asks for:

| Permission      | Access         | Why                                                                     |
| --------------- | -------------- | ----------------------------------------------------------------------- |
| Contents        | read and write | read each commit's tree and documents; write a proposal's branch        |
| Pull requests   | read and write | open a proposal's pull request                                          |
| Checks          | read and write | post the pull-request check                                             |
| Metadata        | read           | required by GitHub                                                      |
| Members (organisation) | read    | check that the person registering a deployment owns the organisation    |
| Email addresses (account) | read | sign people in by their verified primary e-mail                         |

The installation's id is the number at the end of its settings page URL
(`https://github.com/settings/installations/<id>`, or under the organisation's settings);
it is `KIWI_INSTALLATION_ID`.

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

The deployment proves who it is with an ES256 key. Its private half is the secret
`KIWI_CONNECT_KEY`, a P-256 private JWK; `npx kiwi connect` registers the public half.
Registering runs GitHub's device flow, so you prove you are the installation's account or
an owner of its organisation, and Connect then asks `<origin>/connect/verify` to sign a
fresh nonce with the key, so nobody can register a site they do not run.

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

To make the key yourself and set it as the secret:

```sh
node -e 'const {generateKeyPairSync}=require("node:crypto");console.log(JSON.stringify(generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"})))' \
  | npx wrangler secret put KIWI_CONNECT_KEY
```

If Connect is unreachable, builds, proposals and new sign-ins wait and queries keep
working; a scheduled reconcile compares GitHub's head with the served commit and catches
up on any signal that was lost.

### 6. Secrets your governance names

`.kiwi/kiwi.toml` names, never holds, the secrets of its sign-in provider and telemetry
destinations. Each name starts with `KIWI_USER_`, a prefix no secret of the deployment
itself uses. Set each one on the Worker:

```sh
npx wrangler secret put KIWI_USER_SIEM
```

### 7. Check it

`GET <origin>/healthz` answers `{"ok": true}`, and `GET <origin>/` names the MCP
endpoint. An admin's agent calls `kiwi_admin` with `action: "status"` to see the origin,
the served snapshot, the forge and the telemetry destinations.

### Upgrading

A deployment is one Worker, so an upgrade is one deploy of the new release (with the
button's repository, merge the release into your copy; by hand, `npx wrangler deploy`).
Nothing else is migrated by hand:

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
filesystem under the data directory or in an S3-compatible bucket.

### Build

Node 22.5 or newer and pnpm:

```sh
git clone https://github.com/cooly-me/cooly-kiwi && cd cooly-kiwi
pnpm install
pnpm --filter @kiwi/adapter-node build    # writes host/packages/adapter-node/dist/kiwi-node.mjs
```

`kiwi-node.mjs` is one ES module: copy it anywhere and run it with `node`.

### Configure

The process reads everything from its environment. Secrets are environment variables too.

| Variable                                                     | Meaning                                                                       |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `KIWI_ORIGIN`                                                | the https origin your proxy serves (`http://localhost:<port>` for local use)  |
| `KIWI_DATA_DIR`                                              | where the SQLite files and, by default, the blobs live (required)             |
| `KIWI_COMPONENTS`                                            | the module that binds the engine: its default export is `(env) => components` (`@kiwi/adapter-node/main`) |
| `KIWI_CORPUS_NAME`                                           | the corpus (default `default`)                                                |
| `KIWI_FORGE`, `KIWI_CONNECT_URL`, `KIWI_INSTALLATION_ID`, `KIWI_REPOSITORY`, `KIWI_BRANCH` | as on Cloudflare                                             |
| `KIWI_CONNECT_KEY`                                           | the deployment's ES256 private JWK (secret)                                   |
| `KIWI_S3_BUCKET`, `KIWI_S3_ENDPOINT`, `KIWI_S3_REGION`, `KIWI_S3_PREFIX` | an S3 bucket instead of the filesystem (`KIWI_S3_REGION` defaults to `auto`) |
| `KIWI_S3_ACCESS_KEY_ID`, `KIWI_S3_SECRET_ACCESS_KEY`         | its credentials                                                               |
| `KIWI_INTERNAL_HOSTS`                                        | comma-separated hosts on your private network that outbound requests may reach |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                | your OpenTelemetry collector                                                  |
| `KIWI_USER_*`                                                | the secrets `.kiwi/kiwi.toml` names                                           |

Outbound requests reach public addresses only (resolved addresses are checked and IP
literals refused), like a Worker with `global_fetch_strictly_public`, so a URL a caller
names can never reach your network. The S3 endpoint and the OTLP collector are allowed
automatically; list any other internal host (an OIDC provider, an embedding server) in
`KIWI_INTERNAL_HOSTS`.

Embeddings and rerank go through an OpenAI-compatible endpoint (`/embeddings`, and
`/rerank` in the shape vLLM, TEI and Jina serve), so the deployment never runs a model
itself. Without one, it answers lexically.

### Run

```sh
node kiwi-node.mjs --port 8787 --host 127.0.0.1    # HTTP, the defaults
node kiwi-node.mjs --stdio --principal alice       # one person's MCP session over stdio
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

`/etc/systemd/system/kiwi.service`:

```ini
[Unit]
Description=Kiwi
After=network-online.target
Wants=network-online.target

[Service]
User=kiwi
Group=kiwi
EnvironmentFile=/etc/kiwi/kiwi.env
ExecStart=/usr/bin/node /opt/kiwi/kiwi-node.mjs --port 8787 --host 127.0.0.1
Restart=on-failure
StateDirectory=kiwi
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
SystemCallArchitectures=native
CapabilityBoundingSet=
UMask=0077

[Install]
WantedBy=multi-user.target
```

`/etc/kiwi/kiwi.env`, readable by root only (`chmod 600`), holds the variables and
secrets above, with `KIWI_DATA_DIR=/var/lib/kiwi` (`StateDirectory` creates it, owned by
`kiwi`). Then:

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin kiwi
sudo systemctl daemon-reload && sudo systemctl enable --now kiwi
```

The process stops cleanly on `SIGTERM`. Jobs and undelivered events are kept in SQLite
and continue after the restart.

### Container

The repository ships no image; a minimal one you build yourself:

```dockerfile
FROM node:22-slim
WORKDIR /opt/kiwi
COPY host/packages/adapter-node/dist/kiwi-node.mjs ./
USER node
ENV KIWI_DATA_DIR=/data
VOLUME /data
EXPOSE 8787
CMD ["node", "kiwi-node.mjs", "--port", "8787", "--host", "0.0.0.0"]
```

Build `kiwi-node.mjs` first (above), add the engine module `KIWI_COMPONENTS` names, pass
the variables and secrets with `--env-file`, and mount a volume on `/data` (or set the
`KIWI_S3_*` variables and keep the container stateless apart from its SQLite files).

### Upgrading

Stop the process, replace `kiwi-node.mjs`, start it. The SQLite files and blobs stay; the
engine reads the previous segment format and re-encodes in the background.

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

   On Cloudflare: `npx wrangler secret put KIWI_GITHUB_APP_KEY < app.private-key.pem`, and
   the same for the other two. On Node, the same names as environment variables.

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
