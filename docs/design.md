# Kiwi design

This document describes how Kiwi works and why it is built that way. It is written from the
code in this repository; where it names a number, the number is a constant in the code or a
measurement from Kiwi-Bench ([Results](#results) has the machine and the full tables). Every
file format, key, variable, tool argument and command is listed in
[configuration.md](configuration.md); [deploy.md](deploy.md) sets a deployment up.

## Contents

- [Principles](#principles)
- [Shape of the system](#shape-of-the-system)
- [Snapshots: manifest and segments](#snapshots-manifest-and-segments)
- [Builds](#builds)
- [Atoms and zoom levels](#atoms-and-zoom-levels)
- [Documents, metadata and the typed graph](#documents-metadata-and-the-typed-graph)
- [Governance compiled into the index](#governance-compiled-into-the-index)
- [Identity](#identity)
- [Queries over shards](#queries-over-shards)
- [The retrieval cascade](#the-retrieval-cascade)
- [Budgets, reading on and citations](#budgets-reading-on-and-citations)
- [Record corpora and federation](#record-corpora-and-federation)
- [Writes through Git](#writes-through-git)
- [Embeddings and rerank](#embeddings-and-rerank)
- [Audit and telemetry](#audit-and-telemetry)
- [Ports and adapters](#ports-and-adapters)
- [GitHub and Kiwi Connect](#github-and-kiwi-connect)
- [Results](#results)

## Principles

These principles settle design arguments.

1. **Markdown in Git is the only source of truth.** Indexes, embeddings and bitmaps are
   caches: delete them and they can be rebuilt from any commit.
2. **Compile, do not serve.** Work that grows with the size of the corpus happens at build
   time. At query time Kiwi only does work that grows with the size of the answer: range
   reads of a few blocks, small scans and merges of short lists.
3. **Tokens are the unit of cost.** An agent's turn costs seconds and thousands of tokens.
   Saving a millisecond matters less than saving a few thousand tokens of context, so every
   response is cut to a token budget. A budget is sized for the work, not for thrift: an
   answer too small to use sends the agent to read the files, and loses the governance and
   citations Kiwi exists for.
4. **The agent is the brain; the engine is a cheap sense.** No generative model runs in the
   query path. Query expansion and the final choice of what to read are left to the calling
   agent, which is already a capable model; the only models a query may touch are small
   encoders (a query embedding, an optional cross-encoder).
5. **Governance comes before retrieval.** The default is deny. Content is filtered to what
   the caller may see before anything is ranked, never after.
6. **One engine, many hosts.** The engine (compiler, snapshot format, policy gate, query
   coordinator) is Rust that does no I/O; the server and the native CLI hand it bytes. Models
   are optional: without an embedder Kiwi answers lexically, and without any index it still
   answers by map, read and exact lookups.
7. **Every answer is pinned to a snapshot.** Responses carry the commit they were computed
   from, so they are reproducible, cacheable without invalidation, and can answer "what did
   we know then".
8. **Idle costs nothing.** Snapshots are immutable blobs and a shard's state is a cache of
   them, so a shard can be dropped and opened again in milliseconds, and a deployment scales
   to zero.

## Shape of the system

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/architecture-dark.svg">
  <img alt="Build: a Git commit's changed documents are compiled by the engine into a delta segment and a manifest in the blob store. Query: an MCP call passes identity and the Cedar view, and the coordinator scatters rounds to shards that read the snapshot's segments by range, then fuses and cuts the answer. The server reaches its platform through ports, implemented by the Cloudflare and Node adapters." src="../assets/diagrams/architecture-light.svg">
</picture>

- **The engine** is Rust, compiled to WebAssembly for the server and natively for the CLI.
  It does no I/O: the host hands it bytes and a synchronous block reader, and stores what it
  returns. It ships as two modules: a build module, and a query module without the compiler,
  which is the one a shard loads.
- **The server** is TypeScript and knows nothing about the platform it runs on: it serves
  MCP and OAuth, runs builds, proposals and record ingest, and writes the audit, all through
  [ports](#ports-and-adapters).
- **Two adapters** implement the ports: Cloudflare (one Worker with R2, Durable Objects,
  Workflows, Queues, KV and Workers AI) and Node (one process with SQLite files, the
  filesystem or S3, and OpenAI-compatible model endpoints). Both run the same server and
  engine and pass the same conformance suites.
- **Two command lines**, both called `kiwi`: the native authoring CLI (`build`, `lint`,
  `check`, `policy test`, `query`, `bench`) runs the engine on a directory or a commit, and
  the operator CLI (`connect`, `token`, `secret`, `serve`, `upgrade`) operates a deployment.

## Snapshots: manifest and segments

A build turns one commit of a corpus into one **snapshot**: a manifest and the segments it
names, immutable and addressed by the BLAKE3 hash of their bytes, in the deployment's blob
store. Every reader checks the hash: a shard hashes a segment as it loads it, and the server
hashes a manifest before decoding it.

A **segment** (`kiwi-core/src/segment.rs`, `kiwi-index`) holds whole documents, sorted by
path, and their atoms in document order. It is a container of sections, each with its offset
and length in the header, so a reader fetches the header, then only the sections, or the
single records, it needs:

| Section | Contents |
| --- | --- |
| classes | the permission classes of the segment's atoms, each with its access chain |
| documents, atoms | record tables, read one record at a time: path, id, title, metadata, blob, compile key; per atom its id, anchor, parent, L0, L1, token counts, content hash, class |
| bodies | L2 text in `lz4` blocks of about 32 KiB; one body is one block read |
| field lengths | per atom, the analysed length of title, breadcrumb, abstract and body |
| postings | BM25F postings: a keyed table from term to its partitions by (class, field), each with its posting count and a list of (local id gap, frequency) varints |
| vectors | binary codes (256 bits) and int8 values with a scale, laid out by class |
| trigrams | lowercased byte trigrams within lines, to the atoms that contain them, for literal search |
| paragraph hashes | the hash of each paragraph of each atom, keyed, to find a cited paragraph again at another revision |
| keys | a keyed table from folded key (ids, aliases, paths, document ids, titles, headings, glossary terms) to atoms, each with the kinds of the key |
| edges, reverse edges | outgoing edges by source atom, and a keyed table from target key to the edges that name it |
| glossary | each definition: term, aliases, atom |

A **keyed table** holds its entries sorted by key in blocks of 64, behind a sparse index of
each block's first key: a lookup reads a few small ranges whatever the table's size. An
atom's plain text is a function of its stored body, so every index of a document can be
derived again from its segment alone. A segment is a pure function of its documents, so
merging every segment of a snapshot gives the same bytes as a fresh build's base.

Edges are **symbolic**: a link, a reference or an id written in the text keeps the folded key
it names, never a position, and resolves when it is read against the keys of the live
documents. A segment's edges therefore never change when another document does, and a
document that comes to define a key resolves every edge that names it. Two edges that resolve
to the same target are one.

A **permission class** is identified by the first 16 bytes of the BLAKE3 hash of its access
chain, never by its rank, so a new chain renumbers nothing and a class keeps its id across
segments and snapshots.

The **manifest** (`kiwi-core/src/manifest.rs`) holds the snapshot:

| Section | Contents |
| --- | --- |
| meta | revisions, namespace, source (`git`, `dir`, `records`), lineage (`commit`, `parent`), the snapshot date, the compile-configuration hash, for a record corpus the governance hash it uses, the merge policy |
| governance | the governance files as bytes: `kiwi.toml`, `KIWIOWNERS`, `policy.cedar`, `policy.tests.yaml`, `principals.yaml` |
| segments | the base, then the deltas oldest first: id, length, counts, tombstone bitmap |
| classes | every class with live atoms, sorted by id, with its chain |
| statistics | per `(segment, class)`: live atoms and total field lengths |
| documents | the document table ordered by path, the snapshot's single global order (every tie, successor choice, literal walk and trace follows it): segment, position, atoms, blob, compile key, `review_by`, statistics by class |
| files | the governance files' blob ids |
| lint | the findings, each with its dependency keys |
| embedder | its name, model, dimensions and network, the classes its policy let it read, and per document how many atoms want a vector and how many have one |

Statistics are integers summed in a fixed order, so a query's view gives the same document
counts and average lengths whatever the segment layout. Two kinds of revision are recorded: the
format revisions of segments and manifests (how they are read; a reader accepts the previous
one too) and `compile_revision` (how documents compile, how atoms are analysed and indexed, and
how access is matched; a snapshot of another compile revision is rebuilt in full).
"Byte-identical" is defined within one engine version.

**Untrusted bytes.** Every reader checks its bounds and arithmetic, caps an `lz4` block's
claimed size by what `lz4` can expand to, and answers corrupt bytes with an error; a property
test feeds corrupted and random segments, manifests and compiled documents to every reader.

## Builds

A build of a commit on top of the served snapshot (`kiwi-engine`):

1. **Plans** (`plan.rs`). The host lists the commit's tree: every Markdown file and
   governance file with its Git blob id. Each document's **compile key** is the hash of
   everything its compilation depends on: its path, its blob id, the access and default owner
   `KIWIOWNERS` gives its path, and the compile configuration (atom sizes and the compile
   revision). A document whose key is unchanged keeps its place; the others compile; paths no
   longer in the tree are removed. An edit compiles one document, a `KIWIOWNERS` change the
   documents whose defaults changed, a policy or principals change none (it is a new manifest
   only), and a change of the compile configuration every document.
2. **Compiles** (`kiwi-compile`) each planned document, first looking its key up in the
   compile cache that builds, pull-request checks, proposals and record ingest share, so a
   document compiles once. Compiling is pure: parse frontmatter and Markdown with
   `pulldown-cmark`, split into atoms, resolve access, count tokens, and write the edges
   symbolically.
3. **Assembles** (`assemble.rs`): the compiled documents become one **delta segment**; their
   old versions, and removed documents, become **tombstones** in the segments that hold them.
   Then **key checks** look up only the new documents' ids, aliases, document ids and paths in
   every segment (an id that names two atoms fails the build, and the served snapshot keeps
   serving); **lint** re-evaluates only the documents whose dependency keys the change
   touches ([Writes through Git](#writes-through-git)); and the new manifest is written.
4. **Merges** (`merge.rs`) when there are more than 8 deltas or more than 30 % of the stored
   atoms are dead: the base and every delta become one new base holding the live documents.
   The snapshot is the same; only its layout changes.

A one-document change costs one compile, a delta of one document, the lookups of its keys,
the lint subjects it touches and the manifest, whose size grows with the number of
documents, not atoms. The equivalence property test (`kiwi-engine/tests/equivalence.rs`)
builds random sequences of commits (documents added, edited, removed and renamed;
`KIWIOWNERS`, policy and configuration changes) incrementally and fresh and requires the same
snapshot, down to postings, vectors, statistics and lint findings; a build that fails must
fail the same way.

**In a deployment**, a push to the served branch reaches the server as a signal (through
Kiwi Connect, or the deployment's own App's webhook), and the build runs as a durable job
with steps whose outputs are keys in the blob store: plan, compile (64 documents a step, or
the commit's archive in one step for a large build), embed, assemble, hydrate, publish,
activate. One writer per corpus holds a lease in the corpus coordinator from the plan to the
publish, renewed within each step; a step that lost it fails and is retried. The build
publishes by moving the corpus's pointer to the new manifest by compare-and-set, only to a
descendant of the served commit; a force-push re-roots explicitly, to the commit the branch
points at. A build publishes nothing when the served snapshot already holds its commit, or
when its commit is off the served lineage and the branch no longer points at it; when the
served snapshot moved while it ran, it starts again on the new one. Then the shards activate
the new manifest, fenced by the pointer's generation so a late activation never moves a shard
back.

A build reads the repository through a `RepositorySource`: commits, trees and blobs by Git
id, a comparison for the lineage, and the commit to serve. One reads GitHub's REST API; on
Node, another reads a local Git repository with `git` (`KIWI_SOURCE`, `kiwi serve --corpus`).
A local repository's checked-out commit is built when the server starts and whenever it
changes (the server looks every second), and only committed files are read, so its snapshots
are pinned to commits like GitHub's. It has no forge: no proposals, pull-request checks or
GitHub sign-in.

- **Reconcile.** Every five minutes a tick compares the forge's head with the served commit
  and rebuilds a lost signal, backfills a served snapshot that misses vectors or was built
  under another embedder than the deployment's, flushes record memtables and activates the
  served manifest on any shard behind it.
- **Garbage collection.** A daily mark-and-sweep keeps the manifests within the retention
  (one year, so `@rev` citations resolve), the served one, the bases of open pull requests'
  checks and whatever running builds pin. A key is deleted only when it is still unreferenced
  at a collection at least a day after the first that found it, so a running build never loses
  what it wrote.
- **Pull-request checks.** Every pull request into the served branch is checked on GitHub's
  test merge commit against the served snapshot: full-corpus lint, key checks and the policy
  tests, posted as the `kiwi` check run with each finding annotated at its line. A check fails
  when the pull request does not merge, and on invalid governance, documents that do not
  compile, duplicate ids, failing policy tests and new lint errors; existing findings are
  annotated, never held against the pull request.

`kiwi build` runs the same build natively, on a directory or a Git commit (read from the
commit's tree with `gix`, without a checkout), into a local blob directory, `.kiwi/build`.
`kiwi lint` and `kiwi check` build without writing. `check` fails on what a pull-request check
fails on, except that every lint error counts, not only new ones.

## Atoms and zoom levels

The unit of knowledge is the **atom**: a section bounded by headings. Kiwi does not cut text
into fixed-size chunks; authors already divided their ideas with headings, and the atoms
follow that division.

- **Sizes.** Sections shorter than `min_tokens` (default 50) merge into their parent when
  they have the same access, in source order; sections longer than `max_tokens` (default
  800) split at paragraph boundaries. Split parts keep the original's parent. Whether a
  section merges never depends on sections its readers may not see: children with another
  access chain do not keep it apart, and they move up to its parent.
- **Ids.** An atom's id is `path#anchor` (`product/checkout/prd#pricing`), or the bare path
  for a document's introduction. An explicit `{#anchor}` on a heading keeps the id stable
  when the title changes. A heading without one gets its slug, numbered (`notes-1`) only
  among sections of the same access chain; two sections of different chains that would share
  an anchor stop the build. Ids, aliases, document ids and paths must name one atom each,
  ignoring case, so an id resolves the same whoever asks.
- **Three zoom levels**, each with a precomputed token count (cl100k, via `tiktoken-rs`):
  - **L0**: the title with its breadcrumb (about 10 tokens);
  - **L1**: an abstract, at most 320 characters: the document's `summary` for its first
    atom, otherwise the first sentence of the section's first paragraph;
  - **L2**: the full Markdown text.
- **Hash.** Each atom carries a BLAKE3 hash of its body and access chain, which keys
  incremental builds and embedding reuse.

An agent orients with L0 and L1 and opens L2 only for the atoms it needs.

## Documents, metadata and the typed graph

Frontmatter gives a document its identity and lifecycle
([configuration.md](configuration.md#frontmatter) lists every key):

```yaml
---
id: RFC-042
type: rfc            # vision | prd | rfc | adr | runbook | standard | glossary | your own
status: approved     # draft | review | approved | deprecated
owner: "@team-payments"
review_by: 2027-03-01
summary: Instalment payments use a saga over Kafka.
implements: [PRD-017]
supersedes: [RFC-031]
code: ["services/payment/**"]
access: { label: internal, groups: [eng, product] }
---
```

- **Types** are filterable metadata; only `glossary` is compiled differently. Its sections
  define terms, and a first paragraph `Aliases: a, b, c` adds aliases. Terms and aliases enter
  the key tables, so synonyms and entity names resolve without vectors.
- **Status** drives ranking and warnings: atoms of `approved` documents win near ties,
  `draft` and `review` atoms come with an `unapproved` warning, and `deprecated` atoms
  redirect to their successor.
- **`review_by`** is compared with the snapshot date; overdue atoms carry a warning.
- **Typed edges** come from frontmatter (`implements`, `supersedes`, `decided_by`,
  `depends_on`, `amends`, `amended_by`, `code`) and from links and id mentions in the text
  (`mentions`). `amends` is a document that changes part of another without replacing it; the
  amended document answers with `amended_by`. `kiwi_trace` walks the edges, which answers
  "why" questions along PRD → RFC → ADR → code.

## Governance compiled into the index

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/governance-dark.svg">
  <img alt="Access declared in KIWIOWNERS, frontmatter and heading attributes compiles into permission classes; at query time Cedar permits classes for the principal, the client's grant and the credential's labels, and their union is the caller's view, which every tier reads before ranking." src="../assets/diagrams/governance-light.svg">
</picture>

**Declarations, coarse to fine** (`kiwi-policy/src/access.rs`; the syntax is in
[configuration.md](configuration.md#kiwiowners)):

- `KIWIOWNERS` gives access and a default owner by path, CODEOWNERS style; the last matching
  line wins. Access and owner resolve separately, so no permission class depends on owners.
- `access:` in frontmatter replaces the path rule for one document.
- Heading attributes, such as `## Pricing {#pricing access=finance}`, **narrow** a section. A
  section is readable only by someone who may read its document and every narrowing above it,
  so a breadcrumb never reveals a heading its reader may not see.

Declarations fail closed: anything that could be read two ways (an unknown key, a repeated
attribute, an attribute that does not close its heading line, an anchor on a heading inside a
list or a quote) stops the build, so a document is never served under a broader rule than its
author wrote.

**Permission classes.** Atoms with the same chain of declarations form one class. A corpus
has few classes (the example corpus has 6), however many atoms it has; postings and vectors
are stored partitioned by class.

**The policy** (`.kiwi/policy.cedar`) is written in [Cedar](https://www.cedarpolicy.com/).
Resources are `Kiwi::Content` entities with a `label` and `groups`; principals are
`Kiwi::User` entities in their `Kiwi::Group`s; actions are `read`, `propose` and `merge`; the
context carries the `client` and the `channel`. The policy is validated in Cedar's strict
mode against that schema when a snapshot is built, so a condition on an attribute that does
not exist is refused instead of failing open. Nothing is readable unless a `permit` matches
and no `forbid` does. Policies have unit tests in `.kiwi/policy.tests.yaml`.

**The view.** At query time the gate (`gate.rs`) asks Cedar, once per governance and
identity, which classes the caller may read. The effective permission is an intersection of
what the policy allows the **principal** (a person, or an agent), the labels the **client's**
grant covers, and the labels the **credential** was granted (`kiwi:label:<label>` scopes). An
agent never sees more than the person it acts for. The union of the permitted classes is the
caller's **view**, and every retrieval tier works inside it:

- exact lookups drop atoms outside the view, and structural filters intersect with it;
- BM25 reads only the postings partitions of classes in the view, and its document count,
  average field lengths and document frequencies are sums over those classes, so a rare word
  in a hidden section shifts neither a score nor the postings a query reads;
- the vector scan visits only candidates in the view;
- the embedder and the reranker receive only atoms the policy lets them read.

Hidden atoms are invisible by default: a hidden id is reported like an absent one. With
`retrieval.hidden = "stub"`, responses carry a `redacted` count and stubs that name the owner
to ask.

**Leak tests hold the guarantee.** `crates/kiwi-engine/tests/leak.rs` adds adversarial
documents to the example corpus (a hidden document whose id and title equal visible keys, a
hidden amendment of a visible ADR, a hidden glossary, hidden sections between and under
visible ones, a hidden document superseding a visible one), builds it again for each
principal in `bench/principals.yaml` without everything that principal may not see, and
requires every search, literal page, map, read and trace to answer byte for byte as on the
full corpus, over two shards and a random layout of a base and deltas, with records in a
memtable, the dense tier and a reranker. A canary section nobody may read must change no byte
of any answer to anyone. Who may read each section is written down by hand, not derived from
the code under test. `federation.rs` does the same across corpora, and
`crates/kiwi-wasm/tests/propose.rs` plans proposals on content their authors cannot see.

## Identity

Every request names its principal through a credential the server checks against the
served governance, and resolves it again on every request.

| Caller | Principal | Credential |
| --- | --- | --- |
| A person's agent (Claude Code, claude.ai, Cursor…) | the person | an OAuth 2.1 access token: the person signs in once, the agent holds short-lived access tokens and a rotating refresh token |
| The same, from a client without OAuth | the person | a personal Kiwi token the person issues |
| An autonomous agent (a bot, CI, a service pushing records) | the agent, `kind: agent` with an `owner` | an agent token an admin issues, which the agent rotates itself |
| A local session over stdio (Node) | whoever `--principal` names | none: asserted by whoever starts the process |

**The deployment is its own authorization server.** It is both the OAuth issuer and the MCP
resource (`<origin>/mcp`), with PKCE, client metadata documents (CIMD), audience binding
(RFC 8707), protected-resource metadata (RFC 9728) and rotating refresh tokens. People sign
in with GitHub (through Kiwi Connect or the deployment's own App, matched by GitHub's numeric
user id, or a verified e-mail for an entry without one) or an OIDC provider (matched by
verified e-mail), and must be listed with `sso: true`.

**The client list is the consent.** There is no consent page and no dynamic client
registration: `/authorize` goes straight to sign-in, and only for a client listed in
`principals.yaml`. A client nobody listed is refused before anything is fetched or anyone is
sent upstream. Otherwise anyone could register a client with their own redirect, send a
person the authorize link, and receive a code the forge's remembered approval signs at once:
the confused deputy the MCP security guidance warns of. CIMD names software, not an
installation, so a client's grant only narrows what a person reads, and `kiwi:admin` reaches
a client only when its entry says `admin: true`, and only through a loopback redirect.

**Kiwi tokens** (`kiwi_<id>_<secret>`) are shown once, stored hashed in the corpus
coordinator, scoped, expiring, and revocable at once. A person's own token keeps the client
that issued it, so the client's grant still narrows it, and never holds more than the
credential that issued it nor outlives it. Tokens from any other issuer are never accepted.

**An agent's token is a service credential: it answers to its issuer, and rotates itself.**
An admin issues it within the admin's scopes, for up to `[tokens] agent_max_days`, however
soon the admin's own sign-in ends; a person's thirty-day sign-in would otherwise force a
person back every month for every agent. What bounds it instead is accountability checked
on every use: the token records its issuer and the credential it was issued through, and
stops once the issuer is no longer an admin of the served governance or that credential is
denied. The agent then renews it with no person: `rotate` mints a successor for the same
agent, client, scopes and issuer, and retires the token presented, which keeps working for
a day (what holds it in flight finishes) and never rotates again. This is OAuth's
refresh-token rotation with reuse detection (RFC 9700, section 4.14) applied to a
credential that is both the refresh and the access token. The refresh, rotating, is the
theft signal: a token rotated again once a later token of its chain has been used means two
parties hold one credential, and the whole family is revoked (`kiwi.token.reused`), cutting
off the thief and the holder alike until an admin issues a new one. It is judged even when
the token has stopped working, so a thief who rotates first is caught the next time the
holder rotates; a holder that only ever installs its newest token, and is told its token is
retired, rotates it on purpose to trip this. A retired token merely used
after its day is refused like an expired one (`token_retired`) and noted: sessions,
connectors and gateways hold a token in memory for longer than a day, and one stale session
must not cut an agent off. A lost answer is the one legitimate repeat, so a rotation
repeated while the successor is still unused supersedes that successor instead; the
superseded token never reached its holder, so presenting it is a theft too. A family rotates at most once a day, so a stolen token cannot be
churned. ([configuration.md](configuration.md#credentials-and-scopes) has the rules.)

**Refreshes are checked again.** A refresh re-checks the person and the client against the
served governance and the deny-list. A person or client gone from governance ends the grant;
a deny, which is temporary, refuses the refresh and keeps the grant. However often it is
refreshed, a grant ends `[signin] grant_days` after the sign-in that made it, and nothing it
issues outlives that end but an agent's token, which answers to its issuer instead. A deny-list (a principal, a client, a token or one OAuth grant) is
checked on every request.

**Stdio** keeps an agent inside its user's view on that user's machine; it is not
authentication, and that user can read the data directory anyway, so a policy should trust
the `stdio` channel no more than the files' own permissions (the example policy reads
`restricted` content only on `oauth`).

**Stateless HTTP.** `/mcp` serves Streamable HTTP without sessions: every POST carries its
credential, is authenticated and answered on its own. Every tool is a request and a response,
so a session would hold nothing Kiwi needs, while it would bring two failure modes long agent
work hits: an idle limit (an agent that thinks for minutes between calls finds its session
gone) and a cap on sessions held at once. Without sessions there is nothing to expire, a
deploy breaks no connected client, and any isolate or process can answer any request.

## Queries over shards

A corpus's segments are spread over its shards (`KIWI_SHARDS`, 1 by default). A shard is a
single-threaded actor (a Durable Object on Cloudflare, an in-process actor on Node) that
copies the segments it serves from the blob store into SQLite in 64 KiB blocks and reads them
by range through the engine's query module, so a query never waits on the network once its
shard is warm.

**A query is a coordinator in rounds.** The coordinator (`kiwi-engine/src/query/coord`) runs
in the server and does no I/O: it answers a tool call by rounds of shard operations, merging
each round's answers before it decides the next (for a search: exact keys; the query
embeddings; phase 1, the view's statistics and dense candidates; phase 2, scoring; the
reranker). It is deterministic, so the server keeps the replies and steps it again with them.
Every shard answer is ordered by global ordinal, every merge by score then ordinal, every
float summed in a fixed order, so an answer is the same whatever the shard layout.

**A read on one shard is one round trip.** When a call reads one corpus on one shard (one
`KIWI_SHARDS`, no record corpus with a published snapshot, no pinned `rev`), the server sends
the whole run to that shard: its engine steps the same coordinator over its own copy of the
snapshot, answers each round where the segments are, and reaches the embedder and reranker
through the server's own plugin calls, so the answer is the one the rounds would give (the
query suites run on both paths and a test compares them byte for byte). A call that reads
more runs round by round from the server.

**What a call costs.** Before it answers, a call asks the corpus coordinator once (the
served pointer, the presented token and the deny-list, together), reads the pointer of each
record corpus that has published, runs its read (one round trip on one shard), and appends
its audit record; governance, manifests, views and query embeddings come from the isolate's
cache once a call has read them. A test holds every call to that list.

**No answer mixes two snapshots.** A call takes one served snapshot, with the governance that
snapshot carries, and every shard request names the manifest it reads; a shard serving
another refuses it, and the server runs the call again on what is served then (after 20, 100
and 400 ms; a call still stale is refused as busy, which the caller may retry).

**Shards share a process safely.** A shard holds at most 20 MiB in memory: an 8 MiB block
cache in front of SQLite, 4 MiB of decoded rows, and one operation's working set. It reads by
range and never loads a section whole, has its own wasm instance, and the server keeps no
mutable state at module scope but one: the isolate's `ImmutableCache`, which holds only values
derived from content-addressed inputs (parsed governance by its hash, manifests by their id,
callers' views and plugins' classes by both manifests' ids and every field of the identity,
query embeddings by model, dimensions and text), frozen, filed under keys that name those
inputs, and bounded in bytes. A hit is what computing the value again would give, for any
call or caller, and a new release starts with an empty cache; what can change (the pointer,
tokens, the deny-list) is read on every call. A memory bench holds a shard of 100,000 atoms
within the budget at every tool's largest budget.

**Output is byte-stable.** Lists are sorted, field order is fixed, floats are summed in a
fixed order and scores are rounded, so the same snapshot and request produce the same bytes,
and an agent's prompt cache hits when it repeats a call.

## The retrieval cascade

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/retrieval-dark.svg">
  <img alt="The retrieval cascade inside the caller's view, in rounds over the shards: exact keys, query embeddings, phase 1 statistics and dense candidates, phase 2 BM25F and int8 rescoring with the graph neighbours, fusion, an adaptive rerank, the budget cut." src="../assets/diagrams/retrieval-light.svg">
</picture>

`kiwi_search` takes up to 8 queries written by the agent (keywords, synonyms, ids, a
hypothetical answer), optional filters, and a token budget and a limit, both for each query.
The coordinator (`kiwi-engine/src/query/coord/search.rs`) runs its tiers from cheap to
expensive:

1. **Exact.** Each whole query, and each window of up to four words in it, is looked up in the
   key tables: atom and document ids, paths, titles and glossary terms. What a whole query
   names by id, path or document title leads the answer. A matched glossary term or alias
   adds the term and its aliases to that query's lexical queries; it is a signal within the
   query, never a lookup that ends it, because an alias can be an everyday word of the
   corpus (a query that is only an alias is still searched by every tier). When a query
   names a document (`steps of RFC-010`), the rest of the query is also searched within
   that document.
2. **Structural.** Filters on `type`, `status`, `owner`, `tags`, `path` and `namespace`
   narrow the view. Documents one typed hop away from an exact match join as a graph prior.
3. **Lexical.** BM25F (k1 = 1.2) over title, breadcrumb, abstract and body. For each query
   term, an atom's counts in its fields are weighted 3.0, 1.5, 0.25 and 1.0, normalised by
   each field's length (b = 0.3, 0.3, 0.5 and 0.75), summed, and saturated once, with one
   idf for the term (from its document frequency in the field where it is most frequent).
   A word in a title and in its body is not counted twice, and a title word is not worth
   more because few titles hold it, so a long section holding every word of a query
   outranks a short one whose title holds one of them. Titles are a few words long, and the
   body's 0.75 would rank a shorter title that misses a query word above a longer one that
   has them all; the abstract mostly repeats the body, so it only nudges. Text
   is cut into alphanumeric runs, lowercased, folded to ASCII (Vietnamese `thanh toán` matches
   `thanh toan`) and stemmed with the Snowball English stemmer. A token with diacritics also
   indexes its exact form, which a query with diacritics adds at weight 0.25
   (`exact_weight`), so `toán` ranks above `toàn` for it; a Vietnamese atom also indexes its
   syllable bigrams, weighted 0 by default (`bigram_weight`: on the catalogue benchmark they
   cost recall at every weight tried, so a deployment turns them on from its own labels).
   Statistics are summed over the shards in phase 1 (only live postings of the view's
   classes count), and each shard scores its candidates with them in phase 2.
4. **Semantic.** Each atom's embedding is cut to 256 dimensions (Matryoshka) and stored as
   256 sign bits and as int8 values, only for classes the embedder's policy lets it read. A
   search embeds its queries in one call; every shard compares their bits with every allowed
   vector by Hamming distance, and the global nearest 200 per query are rescored with the int8
   dot product. There is no vector database and no approximate index: a shard scans at most
   250,000 live vectors that pass the view and the filters, and one holding more leaves its
   candidates out and the answer says `degraded`.
5. **Fusion**, in two levels. First each query ranks what it found: reciprocal rank fusion
   (`rrf_k`, 60) of its own lists, weighted by tier (a whole-query exact match 2, an id in a
   window 1.5, its lexical and dense lists 1, a glossary term in a window 0.75, the graph
   neighbours of its exact matches 0.5), or a convex fusion of its lexical and dense lists
   once a deployment sets `lexical_weight` from its own labels. Its glossary expansions count
   as one list at half weight, each atom's best rank among them, so synonyms widen a query
   and never outvote its own words. Atoms of approved documents get ×1.02 there, about one
   place near the top of a query's ranking, so status breaks near ties and never outranks
   relevance. Then the queries' rankings are fused by reciprocal rank with k = 5: an atom
   several queries rank high rises, which suits synonyms of one question, while one query's
   first atom (1/6) stays above an atom two queries both rank seventh or lower (2/12), so a
   query about something else is not buried by atoms that every query matches weakly. Each
   list is credited to its thirtieth atom whatever the `limit`, so a larger limit only adds
   atoms after the same order; atoms ranked deeper follow every credited one. Each query's
   own three best atoms are marked. A deprecated atom is replaced by the matching section of
   the document that supersedes it, unless it was asked for by id.
6. **Adaptive rerank** (off by default, `rerank_top_k = 0`). A cross-encoder scores the
   queries against the abstracts of the first `rerank_top_k` fused results and reorders them.
   It is skipped when the order is already clear (the first fused score at least
   `rerank_margin`, 1.5, times the second's) or an exact match is on top. It reads only atoms
   the policy lets `plugin:reranker` read; others keep their positions.
7. **Budget cut.** The search keeps its `limit` for each query times the number of queries,
   in fused order, except that a query's own three best found below that cut take the places
   of the lowest kept atoms that are no query's own best, so no query is crowded out of the
   answer by the others. Every kept result that fits gets its L0, then the best get
   their L1 while the budget lasts. The response reports how many results were omitted.

A tier that fails (an embedding service that is down or over quota) does not fail the search:
the other tiers answer and the response carries a `degraded` warning.

**Literal search lists every match.** Ranking answers "what is about this"; an audit, a
rename or a quotation asks "where does this exact string appear", and only a complete list
answers it. `kiwi_search` with `literal` scans every section in the caller's view, after the
same filters, in corpus order, and lists each line that contains the string as `{id, line,
text}`: `line` counts from 1 in the section's own text as `kiwi_read` gives it, and `text` is
the line, cut to 240 characters around the match. Trigrams skip atoms that cannot match. A
page is cut by the token budget (the read budget by default) and reads at most 8,192 visible
atoms; when it stops, the answer carries `next`, whose `after` is the cursor that lists on.
Lines are counted within sections, never in the source file: a file line would tell a caller
how much hidden text precedes a visible section.

**Navigation without an index.** `kiwi_map` returns the L0/L1 tree of a scope within a budget
and `kiwi_read` opens atoms, the way a person reads a table of contents. This mode is the
baseline every retrieval tier is measured against.

## Budgets, reading on and citations

Every answer is cut to a token budget, counted with cl100k. A request may name its own
(at least 50); when it names none, the corpus's `[retrieval]` default applies. No answer
exceeds 32,000 tokens. The defaults are sized for agents doing long research, and the tool
descriptions state them, so a model knows it can ask for more:

| Tool | Default | Why |
| --- | --- | --- |
| `kiwi_map` | 4,000 tokens | The titles of about 150 documents: one call orients in a corpus or a folder |
| `kiwi_search` | 1,000 tokens and 10 results for each query | Ten results with their abstracts per query; a search of five queries is as deep as five searches |
| `kiwi_search` with `literal` | the read default, for each page | A page holds a few hundred lines, and `next.after` lists on |
| `kiwi_read` | 12,000 tokens of text | A few long documents whole, under the 25,000-token ceiling Claude Code puts on a tool's output by default |

**Reads are whole and never cut silently.** At L2, an id is read with everything under it: a
document with all its sections, a section with its subsections, in document order, leaving
out any section hidden from the caller with everything under it. Sections are given whole
while the budget lasts; the first section of an answer always is, whatever its size, so
reading on always progresses. When the budget runs out the answer carries `more`: how many
sections and tokens were left out, `left_out` (the highest sections left out, each readable
whole by its id), and `next`, the exact arguments of the `kiwi_read` that reads on. An answer
without `more` is whole.

**Cursors are sealed.** A cursor leaves the engine as a plain position; the server seals it
(AES-256-GCM under a key derived with HKDF from the deployment's cursor secret) with the
principal, the client and every corpus of the call with the manifest it read as additional
data. A cursor that does not open (another principal, client or snapshot, a changed byte)
stands for no section, so it is refused exactly as a cursor naming nothing: a caller can
neither forge a position in text it cannot see nor carry one into another snapshot, and
reading on still needs no server state.

**Pinned citations.** `kiwi://atom/{id}@{rev}` needs the id to name an atom of the served
snapshot in the caller's view, and returns that atom's text at the pinned snapshot only when
the caller may read the chain it had then, under the current policy, and none of its
paragraphs is held now only by atoms hidden from the caller. A section narrowed or deleted
since is not reopened by an old citation, and text moved under a narrower declaration is not
read through its old place. `rev` is a full commit or at least seven hex digits naming one,
resolved to the newest snapshot published for it along the served lineage, so a commit a
force-push left is never cited.

## Record corpora and federation

A **record corpus** holds many short records pushed by a service (a catalogue, tickets)
rather than written in Git. It is declared in the knowledge repository's `kiwi.toml`
(`[records.<corpus>]`) and governed by the repository's files: one policy and one directory
judge every corpus. Records are upserts and deletes by path with a monotonic version, through
the ingest API (`POST /ingest/<corpus>`, a Kiwi token with `kiwi:ingest:<corpus>`) or, on
Cloudflare, the `KiwiIngest` RPC entrypoint another Worker binds.

- A record compiles through the shared compile cache into the memtable of the corpus's first
  shard. Once the corpus has published its first snapshot, a record is searchable as soon as
  it is embedded, which the ingest call does at once. A background flush turns the memtable
  into a segment and publishes it. A shard's memtable holds at most 8 MiB; past it, writes are
  refused as busy until a flush drains it.
- A **reconcile session** (`begin`, `put`…, `commit`) replaces the whole set: it deletes
  absent records only when it is complete and its count matches.
- Paths must fall under the corpus's declared prefixes, and frontmatter `access:` is refused: a
  record's access comes from `KIWIOWNERS`. When the repository's `KIWIOWNERS` or
  `.kiwi/kiwi.toml` changes, every record is compiled again from its kept source, and until
  then the corpus is not read at all, so a record is never served under rules it was not
  compiled under.

**Federation.** A server answers its repository's corpus together with every record corpus
that has published a snapshot, in one call. Every id in a federated answer is qualified with
its corpus's namespace (`acme:adr/adr-005-idempotency-keys#decision`; a record corpus's
namespace is its name); inputs may be qualified or bare, and a bare id must name an atom the
caller can see in exactly one corpus.

- **Search** ranks every corpus inside the caller's view of it, in the same rounds, merges
  the rankings, keeps each query's own best, and cuts to one budget; `filters.namespace`
  narrows the corpora.
- **Map, read, trace, literal pages and citations** resolve each id in its corpus.
- Responses carry `snapshot` (an id over the corpora the caller can see) and `snapshots`
  (each such corpus's own).
- A corpus the caller can see nothing of contributes nothing and answers exactly like a
  namespace that does not exist.

## Writes through Git

Agents never write to the served branch. `kiwi_propose` (planned by
`kiwi-engine/src/propose.rs`, written by the server's `builds/proposals.ts`) takes 1 to 20
changes, each one of: a new body for one section (its heading line, anchor and attributes are
kept); frontmatter keys to set on a document; a whole file to create or replace; a file to
delete. The engine decides the change on the served snapshot and lints the proposed corpus;
the server then writes it through GitHub's Git Data API (blobs, a tree on the base commit's,
a commit, a branch `kiwi/<principal>/<call>`) and opens a pull request into the served
branch. The commit carries a `Proposed-by:` trailer. Each step looks up what it may have
written before, so a step retried within a call finds the branch and pull request it opened
instead of creating them again.

**What the caller is told is a function of the request and of the caller's view alone**:
accepted or refused, every message, compile errors, lint findings and whether review is
needed. A proposal is decided on the base commit stripped of every document and section the
caller may not read, exactly as on a corpus that never held the hidden content, so no
proposal can probe what another would meet. Lint runs on that view, so a link to hidden
content looks broken like a missing one.

**Permissions per section.** Every section a change touches needs the policy's `propose`
action on its access chain before and after the change, and the `merge` action on all of them
decides whether the caller may merge without review. A change of access (frontmatter
`access:`, a heading attribute, a section moved under another declaration) also needs `merge`
on the new chain and always needs review, as does every new file.

**Hidden content is put back.** Only then are the real files built: each run of hidden
sections goes back by its own span, before the visible section that followed it, and the
result is compiled again and compared with what each side said. When it does not hold (an
anchor collides, a hidden section would move or change level, the change replaces a hidden
document or reuses a hidden id), the proposal still opens exactly as answered, but as a draft
labelled `kiwi:owner-review`, with the owners of the files in conflict asked to review; the
conflict itself is kept in the call's audit note, never told to the caller. Before the branch
is created, Kiwi compares the commit with the base: a commit that would change any path the
plan does not name fails closed. Review is binding only when the repository protects its
served branch.

**Lint** (`kiwi-lint`): `broken-link`, `broken-reference`, `missing-owner`,
`missing-summary`, `review-overdue`, `conflicting-decisions`, `deprecated-without-successor`,
`duplicate-term` and `amendment-unmatched`. Lint is state per snapshot, kept in its manifest.
Each finding carries the dependency keys of its rule (the subject, the keys its links name,
the edges that target its keys, the term it defines), so a build re-evaluates only the
subjects a change can affect; `review-overdue` rescans the `review_by` dates at every
snapshot. Lint never blocks publishing; `kiwi lint` and `kiwi check` exit with 1 on errors.

**Feedback and knowledge gaps.** `kiwi_feedback` records `useful`, `wrong` or `missing` with
the query, the ids of the atoms it names that the caller may read (an id naming nothing, or
hidden content, is dropped) and the snapshot; feedback is never an empty answer in the
metrics. `missing` and `wrong` verdicts, and ranked searches
that no word, id or term matched, become **knowledge gaps**: one per query, counted by kind,
so writers see where agents found nothing. A query tells what its asker was reading, so each
gap keeps the union of its askers' views, and an admin sees a gap only when they may read
every class of it. Gaps stay in the corpus coordinator; a feedback call's audit record, like
any other, carries its query only with `record_requests`.

## Embeddings and rerank

Models are optional adapters, off by default (`KIWI_EMBEDDER`, `KIWI_RERANKER`: `workers-ai`
on Cloudflare, `openai` on Node), so no text reaches a model unless the operator said so.
Kiwi is built for agents that form keyword queries themselves, several per call: the lexical
tiers and fusion across those queries are the search, and an embedder adds a dense tier beside
them, not a different kind of search. Each sits behind a port:

| Port | Cloudflare | Node | Without it |
| --- | --- | --- | --- |
| `Embedder` | Workers AI, `@cf/google/embeddinggemma-2` at 256 dimensions | an OpenAI-compatible `/embeddings` endpoint | answers are lexical |
| `Reranker` | Workers AI, `@cf/baai/bge-reranker-base` | a `/rerank` endpoint as vLLM, TEI and Jina serve | the fused order stands |

**Models are principals.** The embedder is the policy's principal `plugin:embedder` and the
reranker `plugin:reranker`, with the client `plugin` and the channel `network` (the authoring
CLI's `hash` embedder is `plugin:hash` on `local`): an atom is sent to a model only when its
whole access chain is one that principal may read. Atoms of other classes get no vector and are
searched lexically; the reranker leaves them where fusion put them. Each manifest records the
embedder and the classes it was allowed, so a change of policy or model re-embeds exactly the
documents it affects.

**Switching models on a running deployment.** The embedder is configuration, not content, so
turning it on, off or to another model needs no commit. A query uses the served snapshot's
vectors only when they were made by the configured model at its dimensions: turning the
embedder off or changing its model makes answers lexical at once, and vectors of two models
are never compared. The reconcile tick compares the embedder the served snapshot records with
the deployment's and, when they differ, starts a backfill of that snapshot to it, keyed by the
snapshot and the embedder: the documents that have or want vectors are re-indexed from their
segments with vectors of the new model (or none), nothing compiles, and the same commit is
published again; dense answers follow from then on. A backfill rather than a fresh build,
because only vectors change: the compile cache keys documents by their bytes and the compile
configuration, never by the embedder, so a rebuild would re-index the same documents with more
work and nothing gained. Every passage's vector is keyed by its text, model and dimensions,
and record memtables look vectors up by that key under the snapshot's model, so a row embedded
under another model has no vector there until the snapshot is of that model. The reranker is
called per search and keeps nothing in a snapshot: a change takes effect on the next call.

**Quota is a signal, not a failure.** An atom whose vector the embedder could not give (it
was down or over quota) is built lexical-only and counted as missing; a later build or
backfill re-indexes it from its segment, without compiling. Once the embedder answers, the
snapshot is the one a fresh build would make. Workers AI's allowance is per account, so
queries and background embedding take separate lanes and the background lane is throttled
first; a query that cannot embed answers lexically with `degraded`. With a data jurisdiction,
Workers AI is off unless the deployment turns it on, so no text reaches a model outside it.

**A query embeds once.** A search's embedding starts as its run starts, while the first round
goes to the shards, and is kept per isolate by model, dimensions and text, so a query asked
again is not embedded again; on Cloudflare, `KIWI_AI_GATEWAY` also sends every Workers AI
call through an AI Gateway, whose cache answers an input it has seen.

## Audit and telemetry

Three streams, each in an open standard, each sent only where the deployment says:

| Stream | Standard | Where it goes |
| --- | --- | --- |
| Logs and traces | OpenTelemetry semantic conventions, `kiwi.*` attributes | Cloudflare: Workers logs and traces, exported over OTLP. Node: the OpenTelemetry SDK |
| Metrics | OTLP: calls, latency and empty results by tool, degraded answers | any OTLP collector; on Cloudflare also Analytics Engine |
| Audit and product events | CloudEvents 1.0, signed per Standard Webhooks | webhooks in batches, at least once; an NDJSON archive in the blob store |

**Every call is audited, and no record holds content.** Every tool call and resource read of an
authenticated caller, answered, refused or failed, is one record of its corpus's audit chain
(and of each record corpus it read): who, through which client and credential, on which
channel, which tool and snapshot, how it ended, the ids of the atoms returned (only of atoms
the caller can see) or named, how many matches the policy withheld, and the tokens of the
answer. Requests refused before a tool runs (a credential refused, a rate limit, arguments that
fail validation) have no audit record. What the caller asked for is recorded only when
`[telemetry] record_requests` is on, since query text can itself be confidential. A refusal's
cause, which may concern content the caller cannot see, stays with the corpus coordinator.
Audit is never sampled.

**The record is kept before the answer, and anchored right after.** Shards append records in
batches hash-chained as RFC 6962 Merkle trees (`SHA-256(previous chain ‖ root ‖ seq ‖
count)`), and a call's record is durable in its shard before the call is answered. The
corpus coordinator anchors each batch right after, refusing gaps and forks; a batch whose
anchoring was lost is anchored by the next append or the minute's flush, and no batch leaves
the shard unanchored.
Anchored batches are archived as NDJSON in the blob store and delivered to the destinations
`kiwi.toml` names; an admin can pause a destination (its events wait) and replay the archive
from a batch. Destinations are governance: they change with the snapshot that names them,
without a redeploy, and no telemetry ever goes to the Kiwi project.
[configuration.md](configuration.md#audit-records-and-events) lists every record field and event.

## Ports and adapters

Everything platform-specific sits behind a port. The ports in `host/packages/ports` each have
a conformance suite, and an adapter is complete when it passes every suite; `ForgeCredentials`
lives in `host/packages/connect-client`, with one implementation for Kiwi Connect and one for
a deployment's own App, which both adapters share.

| Port | Provides | Cloudflare | Node |
| --- | --- | --- | --- |
| `BlobStore` | immutable content-addressed objects, verified on read; range reads; conditional put; list by prefix | R2 | filesystem or S3 |
| `ShardHost` | single-threaded shard actors per (corpus, shard): query operations, a whole read on one shard, hydration, memtable, audit batches | Durable Object `ShardDO` | in-process actors, one SQLite file per shard |
| `CorpusCoordinator` | the write lease, the pointer with its lineage, commits to manifests, lint state, feedback and gaps, token hashes, the deny-list, a request's session (pointer, token and denied subjects in one call), replay guards, audit anchors | Durable Object `CorpusDO` | SQLite |
| `JobRunner` | durable, idempotent jobs by id with retried steps | Workflows | a SQLite job table and a worker loop |
| `EventBus` | at-least-once topics, one consumer per destination | Queues | a SQLite outbox |
| `Scheduler` | periodic ticks | cron triggers | timers |
| `Embedder`, `Reranker` | batch embed and rerank, with quota signals | Workers AI | an OpenAI-compatible `/embeddings` endpoint; a `/rerank` endpoint |
| `Secrets` | named secrets | Worker secrets | the environment, or files under the data directory |
| `OAuthKV` | the OAuth library's storage | KV | SQLite |
| `ForgeCredentials` | installation tokens, verified signals, sign-in | Kiwi Connect, or the deployment's own GitHub App | the same |
| `RepositorySource` | what a build reads: commits, trees, blobs, comparisons, the commit to serve | GitHub's REST API | the same, or a local Git repository (`git`) |
| `Telemetry` | spans, structured logs, metrics | Workers logs and traces, OTLP metrics, Analytics Engine | the OpenTelemetry SDK |

The shard actor, the corpus coordinator, the job table, the outbox and the model transports
are written once in `ports`, over a synchronous SQLite primitive both platforms provide (a
Durable Object's storage, Node's `node:sqlite`); the adapters provide storage and transport
only.

## GitHub and Kiwi Connect

A deployment reaches GitHub through a GitHub App installed on the knowledge repository. A
GitHub App has one webhook URL and one private key, so the Kiwi project runs **Kiwi Connect**
for the shared [Cooly Kiwi](https://github.com/apps/cooly-kiwi) App. Connect relays a minimal
signed signal of each webhook to the deployment registered for the installation (its fields are
in [SECURITY.md](../SECURITY.md#kiwi-connect); never content, commit messages or authors),
mints one-hour installation tokens for requests the deployment signs with its key, and signs
people in with GitHub, handing the deployment a signed assertion of their GitHub id and
verified e-mail. Content flows directly between GitHub and the deployment.

If Connect is down, builds, proposals and new sign-ins wait and queries keep working; the
reconcile tick catches up. A deployment that must not depend on Connect uses a GitHub App of
its own ([deploy.md](deploy.md#use-your-own-github-app)).
[apps/connect/README.md](../apps/connect/README.md) specifies the protocol.

## Results

The benchmark suite, `bench/run.sh`, runs `kiwi bench` (the native CLI) on fixed corpora: the
example corpus, a 10,000-record catalogue generated with seed 7, and synthetic corpora of
100,000 and 250,000 atoms. It measures search quality per mode, leaks per principal, and
latency, bytes read and shard memory per tool, with the coordinator and the shards in one
process (no MCP transport, no network to the blob store). It takes a few minutes, is
separate from `cargo test`, and fails when a suite falls behind its baseline in
`bench/baselines/` by more than the tolerances written there; CI runs it on every release.

The figures below were measured with `bench/run.sh` on an **Apple M1 (8 cores, 16 GB), macOS
26.6**, with a release build of `kiwi-cli`, while other work ran on the machine; quality
figures are the same on every machine.
*recall@k* is the share of a question's answer atoms among the first k results; *MRR* the
mean reciprocal rank of the first answer among the first ten; *tokens / question* the search
with its default budget (or `kiwi_map` for navigation) plus `kiwi_read` of the top three
results, counted with cl100k on the exact JSON returned; *leaks* the hidden answers returned
to someone who may not see them, and each principal's checks of `bench/principals.yaml`
(an id of its `must_not_see` read, or a canary word, found only in sections it may not read,
in a ranked or literal search answer); every suite reports none.

**Example corpus** (`fixtures/acme-kb`): 146 atoms, 48 questions (some of whose answers are
hidden from the asker), 7 principal and client pairs. Vectors come from the `hash` embedder,
which needs no model and is not semantic: it is the suite's deterministic stand-in for a
model, so `bm25 + vec` measures the dense machinery, not a model's quality.

| Mode | recall@5 | recall@10 | MRR | tokens / question | p50 | p95 | p99 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| navigation (no index) | 0.621 | 0.621 | 0.491 | 7,146 | 1.20 ms | 1.25 ms | 1.29 ms | 0 |
| bm25 | 0.913 | 0.966 | 0.894 | 2,960 | 0.64 ms | 1.03 ms | 1.13 ms | 0 |
| bm25 + vec (`hash`) | 0.905 | 0.913 | 0.853 | 3,165 | 1.92 ms | 2.32 ms | 2.41 ms | 0 |

Full build 76 ms.

**Catalogue** (`bench/catalogue.py`): 10,000 one-record documents of a marketplace's services
and proposals, in Vietnamese, each a title, a group, a status, tags, a one-line summary, a
creator, dates and a link. 200 questions each look for a planted cluster: a record and one or
two rewordings of it by other creators, searched with a third wording, a third of the time
typed without diacritics. It measures duplicate detection among many short, similar records.

| Mode | recall@5 | recall@10 | MRR | tokens / question | p50 | p95 | p99 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| navigation | 0.254 | 0.254 | 0.411 | 9,408 | 2.49 ms | 2.75 ms | 2.90 ms | 0 |
| bm25 | 0.554 | 0.569 | 0.765 | 1,561 | 1.14 ms | 1.75 ms | 2.02 ms | 0 |
| bm25 + vec (`hash`) | 0.343 | 0.504 | 0.518 | 1,561 | 2.46 ms | 3.21 ms | 3.60 ms | 0 |

A rewording that shares no word with the query (`làm MC` for `dẫn chương trình`) is out of
reach of one lexical query, which bounds recall here, since the benchmark asks one wording per
question; an agent following the `kiwi-answer` skill sends such synonyms as further queries of
the same call. The `hash` embedder only adds noise to such records. Full build 1.8 s.

**Scale**: synthetic documents of twenty sections drawn from a fixed vocabulary with a
Zipf-like distribution, every tenth document confidential, on one shard; 50 timed calls per
tool. *Bytes read* is what the shard read from its segments per call.

| Tool | 100,000 atoms: p50 | p95 | bytes read | 250,000 atoms: p50 | p95 | bytes read |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| exact lookup | 0.13 ms | 0.15 ms | 0.47 MB | 0.16 ms | 0.20 ms | 0.55 MB |
| map | 0.10 ms | 0.11 ms | 0.08 MB | 0.10 ms | 0.11 ms | 0.07 MB |
| read | 0.24 ms | 0.27 ms | 0.60 MB | 0.25 ms | 0.29 ms | 0.70 MB |
| trace | 0.07 ms | 0.08 ms | 0.005 MB | 0.07 ms | 0.08 ms | 0 |
| search (lexical) | 15.8 ms | 19.5 ms | 8.1 MB | 41.4 ms | 53.0 ms | 14.6 MB |
| search (hybrid) | 21.9 ms | 26.3 ms | 21.1 MB | 54.3 ms | 65.8 ms | 40.5 MB |
| literal page | 22.6 ms | 57.5 ms | 17.0 MB | 41.0 ms | 105.3 ms | 20.0 MB |

At 100,000 atoms: segments 176.5 MB, full build 22.1 s, a shard opens in 3.9 ms, a cold
search takes 9.9 ms, and a shard's heap peaks at 15.5 MiB; at 250,000 atoms: 441.3 MB,
60.8 s, 12.8 ms, 26.4 ms and 18.0 MiB, within the 20 MiB a shard may hold. Past that size a
corpus spreads over more shards (`KIWI_SHARDS`), whose answers are the same.

**Build cost** (`cargo bench -p kiwi-engine --bench build`, the same machine): a synthetic
corpus of documents of 10 sections that link to and mention each other, one document edited
at a time, median of 7 edits. The one-file change covers the plan, the one compile, the
delta, key checks, lint and the manifest; documents are compiled in parallel for the fresh
build.

| Atoms | Fresh: compile / assemble | One-file change | of which plan | Lint subjects | Manifest | Merge |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 458 ms / 554 ms | 6.2 ms | 0.5 ms | 37 | 173 KiB | 117 ms |
| 100,000 | 4.06 s / 5.82 s | 16.5 ms | 5.6 ms | 37 | 1.7 MiB | 1.38 s |

Ten times the corpus costs a one-file change less than three times as much: what remains in
proportion to the corpus is the manifest's document table (read, rebuilt and written once per
build) and the plan's lookup of each path. A merge, due once there are more than 8 deltas,
rewrites the live documents.

**Latency of a deployment on Cloudflare** (`bench/latency.sh`): the read tools called over
MCP from Vietnam, 30 calls each, against Cooly's knowledge base (about 257 documents and
1,950 atoms, one shard). *Client* is curl's total time per call, each on a new connection
(TLS included), so it carries the network from the client and any isolate the call starts;
*server* is the request's span as the deployment's `Server-Timing` header gives it
(`KIWI_SERVER_TIMING=on`, which is off by default), from the session to the audit append.

Before: Kiwi 0.3.0-rc.1, whose objects had been created wherever their first requests came
from (the corpus coordinator in Amsterdam, the shard in San Jose, the record corpus's
coordinator in Ashburn) while calls landed in Singapore, with Workers AI embeddings on. A
search made about a dozen sequential calls to those objects and to R2 (the pointer, the
token, the deny-list, the record corpus's pointer, governance and the manifest from R2, four
or five shard rounds, the audit append and its anchor), each 150 to 250 ms away.

After: the same knowledge base on a deployment created with `KIWI_LOCATION_HINT=apac`, the
read on its one shard, one coordinator call per request, the isolate cache, and the audit
anchored after the answer; embeddings off (`KIWI_EMBEDDER=off`).

| Tool | Before: client p50 | p95 | After: client p50 | p95 | Before: server | After: server p50 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| search | 3,326 ms | 5,765 ms | 1,555 ms | 3,843 ms | 3,000–4,200 ms | 85 ms | 1,362 ms |
| read | 2,768 ms | 5,224 ms | 895 ms | 1,928 ms | 1,800–2,300 ms | 71 ms | 93 ms |
| map | 2,889 ms | 5,424 ms | 580 ms | 2,456 ms | | 76 ms | 1,263 ms |
| trace | 4,903 ms | 6,279 ms | 1,029 ms | 3,299 ms | | 98 ms | 127 ms |

Before, read, map and trace are 10 calls each, and the server column is single instrumented
calls. After, a server p95 above a second is a call that started an isolate (1.1 to 1.5 s:
the Worker's script and wasm modules, governance and the manifest read once); a warm call
spends about 10 ms on the coordinator, 10 to 40 ms on the shard's read and 10 ms on the audit
append, and until this release's record-corpus check, about 44 ms reading the pointer of a
record corpus that had not published. With a kept-alive connection from Vietnam, a search's
client p50 is 455 ms: most of what remains is the network between the client and the
nearest Cloudflare location, and the isolates a call meets.
