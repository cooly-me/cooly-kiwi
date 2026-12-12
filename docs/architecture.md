# Kiwi 0.3 architecture

This document is the contract Kiwi 0.3 is built to: one engine, a platform-neutral
server, and adapters for the platform it runs on, with Cloudflare the primary platform
and a self-hosted Node server the second. [design.md](design.md) explains the principles,
the snapshot format, governance and retrieval; [configuration.md](configuration.md)
lists every file, key, variable and command.

## Contents

- [Goals and bar](#goals-and-bar)
- [Shape of the system](#shape-of-the-system)
- [Repository layout](#repository-layout)
- [The engine (Rust)](#the-engine-rust)
- [Snapshots: manifest and segments](#snapshots-manifest-and-segments)
- [Incremental builds](#incremental-builds)
- [Record corpora](#record-corpora)
- [Queries](#queries)
- [Ports and adapters](#ports-and-adapters)
- [Identity](#identity)
- [GitHub and Kiwi Connect](#github-and-kiwi-connect)
- [Telemetry, audit and hooks](#telemetry-audit-and-hooks)
- [Configuration](#configuration)
- [What 0.3 removes](#what-03-removes)
- [Proof: tests and benchmarks](#proof-tests-and-benchmarks)

## Goals and bar

- **Easy to host.** On Cloudflare: the Deploy button, install the Kiwi GitHub App on the
  knowledge repository, `kiwi connect` (the operator CLI). Self-hosted: one Node process (or container)
  with a data directory or an S3 bucket. No web console; governance is code.
- **Correct.** An incrementally built snapshot answers every tool byte-for-byte like a
  fresh build of the same commit, for every principal, whatever the shard layout, within
  one engine version. Hidden content changes nothing a principal receives: not results,
  snippets, scores, counts or (statistically) latency.
- **Fast.** Server-side, shard loaded: lexical p95 < 100 ms, hybrid p95 < 250 ms; a
  restarted shard p95 < 1 s. A commit changing ≤ 10 documents is served p95 < 10 s; a
  record is searchable p95 < 5 s.
- **Cheap.** Idle costs nothing beyond the platform's base plan. A change costs work in
  proportion to what changed, never to the corpus.
- **Accurate.** At least Kiwi 0.2's quality on Kiwi-Bench (BM25 recall@5 0.848, MRR
  0.677); 0.3 scores 0.848 and 0.678 ([design.md](design.md#results)).
- **Portable by construction.** Everything platform-specific sits behind a port with a
  conformance suite that every adapter passes.

## Shape of the system

```
 agents of people (OAuth)    autonomous agents (Kiwi tokens)    services (HTTP / Service Binding)
            \                          |                                 /
             ▼                         ▼                                ▼
  ┌──────────────────────────── server (TypeScript, platform-neutral) ─────────────────────────┐
  │ MCP (stateless) · OAuth AS · tokens · query orchestration (view, 2-phase scatter, fusion,   │
  │ rerank) · build orchestration · ingest · propose · telemetry · kiwi_admin                    │
  └───────┬────────────────────────────────────────────────────────────────────────────────────┘
          │ ports: BlobStore · ShardHost · CorpusCoordinator · JobRunner · EventBus · Scheduler ·
          │        Embedder · Reranker · Secrets · OAuthKV · ForgeCredentials · Telemetry · Clock
   ┌──────┴───────────────────────────────┐        ┌──────────────────────────────────────────┐
   │ adapter-cloudflare (primary)         │        │ adapter-node (self-host)                 │
   │ R2 · Durable Objects (SQLite) ·      │        │ filesystem or S3 · SQLite · in-process   │
   │ Workflows · Queues · cron ·          │        │ jobs with a SQLite outbox · intervals ·  │
   │ Workers AI · Analytics Engine · KV   │        │ OpenAI-compatible AI · OTel SDK          │
   └──────────────────────────────────────┘        └──────────────────────────────────────────┘
          │ both run the same engine: Rust compiled to wasm (sans-IO)
```

- **The engine** is Rust, compiled to wasm for both servers and natively for the CLI. It
  does no I/O: the host hands it bytes and a synchronous block reader.
- **The server** is TypeScript and knows nothing about Cloudflare or Node; it talks to
  ports.
- **The CLI** (`kiwi`, native Rust) is for authors and CI: `build`, `lint`, `check`,
  `query`, `bench` on a directory or a commit; each release attaches it for Linux and macOS.
  The operator CLI (TypeScript, the `kiwi` command of the `cooly-kiwi` package, which each
  release attaches as `cooly-kiwi.tgz`: `npx
  https://github.com/cooly-me/cooly-kiwi/releases/latest/download/cooly-kiwi.tgz <command>`)
  operates a deployment: `connect`, `token`, `secret`, `serve` (Node, HTTP or stdio),
  `upgrade`. `kiwi connect` and the other operator commands below mean that command.

## Repository layout

```
crates/
  kiwi-core      ids, model, manifest and segment formats (read and write), text, dates
  kiwi-compile   Markdown → CompiledDoc, compile keys (pure)
  kiwi-policy    labels, chains, directory, Cedar gate (no audit, no sinks, no network)
  kiwi-index     the analyzer, BM25F postings, dense (binary + int8), live statistics, trigram,
                 paragraph hashes
  kiwi-lint      rules with dependency keys; lint state
  kiwi-engine    build planner (delta, merge, key checks), shard engine over a BlockSource,
                 query coordinator (rounds, fusion, budget cut, federation)
  kiwi-wasm      wasm-bindgen bindings of kiwi-engine: a build module and a query module
                 without the compiler
  kiwi-cli       the native authoring CLI
host/                      pnpm workspace
  packages/ports           port interfaces and their conformance suites
  packages/engine          the KiwiEngine interface the server calls, and its deterministic fake
  packages/server          the platform-neutral server, and the suite every adapter runs it with
  packages/adapter-cloudflare   Worker entry, ShardDO, CorpusDO, Workflow, Queue consumers
  packages/adapter-node    Node entry: HTTP and stdio
  packages/cli             the operator CLI, the `cooly-kiwi` package
apps/
  connect                  Kiwi Connect (a Cloudflare Worker run by the Kiwi project)
  site                     the landing page (static)
skills/                    kiwi-answer, kiwi-write, kiwi-author
bench/                     Kiwi-Bench: quality, latency, memory, cost; synthetic corpora
fixtures/                  the Acme corpus and its principals
```

Library crates never touch `std::fs`, threads, sockets, clocks or randomness directly;
the CLI and the hosts inject them. Every engine crate builds for `wasm32-unknown-unknown`
in CI.

## The engine (Rust)

The wasm API is small and sans-IO:

| Call | Input | Output |
| --- | --- | --- |
| `plan(manifest, tree)` | the served manifest, the commit's tree (path, blob id) and its governance files | which documents compile (with their compile keys and `KIWIOWNERS` defaults), how many keep their place, which are removed |
| `compile_key(input)` | path, bytes hash (the blob id), defaults, compile config | the content-addressed key |
| `compile(input)` | path, bytes, KIWIOWNERS defaults, compile config | a `CompiledDoc` (bytes) |
| `passages(doc, governance, embedder)` | a `CompiledDoc`, governance, the embedder | the text of each atom the embedder's policy lets it read, and the hash its vector is supplied under |
| `kept_passages(manifest, paths, embedder)` | the served manifest, a plan's `refresh`, over a `BlockSource` | the same for kept documents, read from their segments |
| `assemble(plan)` | previous manifest, compiled docs, removed paths, governance, vectors by passage hash, the previous segments over a `BlockSource` | new segment bytes, new manifest bytes, key-check result, lint delta, whether a merge is due |
| `backfill(manifest, embedder, vectors)` | the served manifest, vectors by passage hash, over a `BlockSource` | a delta rewriting the vectors of kept documents (no compile), new manifest |
| `merge(manifest, segments)` | a manifest and its segment readers | merged base segment, new manifest |
| `manifest_summary(manifest)` | a manifest | its segments (to hydrate), lineage, lint state |
| `view(manifest, identity, governance?)` | a manifest, an identity, and optionally the manifest whose governance judges it (a pinned snapshot under the current policy) | the view: the allowed classes |
| `embedder_classes(manifest, embedder)` | a manifest, the embedder | the classes the embedder may read: their atoms have vectors, and only they are scanned densely |
| `ShardEngine(snapshot, segments, read_block).query(op, request)`, `setMemtable(rows)` | one shard's segments of a snapshot over a `BlockSource`, and its memtable's rows; an operation (a JSON envelope) | the shard's part of an answer, about visible atoms by global ordinal: `lookup` (exact keys), `incoming` (edges by key), `atoms` (by ordinal range, bodies and edges on request), `stats` (phase 1: live document frequencies of the view, and the dense candidates by Hamming distance), `search` (phase 2: BM25F with the global statistics, int8 rescoring, a listing by filters), `map`, `literal` (a page from a cursor), `paragraphs`, `overlay` (the memtable's state) |
| `QueryRun(call).step()` | the corpora (snapshot, shard layout, view, settings), the tool and its request; the replies so far | the next round of calls (to shards, and to the `Embedder` and `Reranker` ports), or the answer: its byte-stable JSON, its cursor's payload and pointer, and each corpus's audit part |
| `governance_info(files)`, `governance_view(files, identity)` | governance files, an identity | the directory, labels and namespace the server reads; the labels an identity reads without group limits |
| `manifest_info(manifest)`, `doc_facts(doc)` | a manifest, a `CompiledDoc` | what the orchestration needs: id, lineage, segments, documents and their compile keys, governance files, lint; a document's path, id and whether it declares `access:` |
| `policy_tests(files)` | governance files | `kiwi policy test`'s cases, run |
| `propose_targets(manifest, request)`, `propose(manifest, request)` | the served manifest, the caller's identity and changes (and, for `propose`, the targets' text at the base), over a `BlockSource` | the files to read; then the whole-file changes with hidden sections put back, `direct` or `review`, lint on the caller's view, and the conflicts for an owner's review |

Key checks and lint read other documents' keys and edges, so `assemble` reads the
previous segments by range through the same `BlockSource` queries use. `kiwi-wasm` builds
two modules: the build module (everything above `view`, and the calls below the table) and
the query module, which has no compiler and no tokenizer data; a shard loads only the query
module.

Outside a shard (builds, merges, backfills, PR checks, proposals) the segments are in the
blob store, which answers asynchronously, while the engine reads synchronously. The host
runs the call against the 64 KiB blocks it has fetched, records every block a run missed,
fetches them and runs the call again; calls are pure, so a run that missed changes nothing,
and a run that went on past a miss is never trusted. Incremental calls read a few small
ranges and settle in a few rounds; a merge fetches its segments whole first.

`host/packages/engine-wasm` builds both modules (`pnpm --filter @kiwi/engine-wasm
build`: cargo, wasm-bindgen's `no-modules` glue wrapped in a factory, `wasm-opt -Oz`) and
binds them: Workers import them as precompiled modules, Node compiles them from the
package. The factory gives every engine its own instance and memory, so no module state
holds one. `WasmEngine` binds builds, governance and manifests to the build module and the
query side (views, `QueryRun`) to the query module; `WasmShardEngines` is the shards'
`ShardEngineFactory`: one instance of the query module per shard, reused from one manifest
to the next, the active manifest decoded once (`Snapshot`, checked against its id) and the
dense cap a deployment may lower. Wasm memory never shrinks, so an instance that holds more
than 20 MiB after an operation, or that went unused for five minutes, is dropped; the
shard's next operation opens a fresh one from the manifest it kept.

**A query is a coordinator in rounds.** The coordinator (`QueryRun`) runs in the server
and does no I/O: it answers a tool call by rounds of shard operations, merging each
round's answers before it decides the next (search: exact keys; the query embeddings;
phase 1; phase 2 with the graph neighbours; the successors of deprecated atoms when any
rank; the ranked atoms; the reranker when it is not skipped). It is deterministic, so the
server keeps the replies and steps it again with them (a replay); the server's loop is
`step → scatter the round → step` until the answer. Every shard answer is ordered by
global ordinal, every merge by score then ordinal, every float summed in a fixed order,
so an answer is the same whatever the shard layout. Every shard request is an envelope
naming the manifest the run reads (and, for a record corpus, the memtable version it
read); a shard serving another refuses it as `stale_manifest`, the run stops as `stale`,
and the server runs the call again on what is served now, so no answer mixes two
snapshots. The replies are kept per round, each round's count checked, and the answers
decoded from them cached between steps, so a step decodes nothing twice. Natively
(`kiwi query`, `kiwi bench` and the tests) the shards answer in the same process.

The server's loop (`ShardQueries`) answers each call of a round by its target: a shard
through the `ShardHost` (the request bytes with the manifest's key, so the actor refuses
another manifest before its engine reads anything), the `Embedder` on the query lane
through the AI gate (`{"texts"}` → `{"vectors"}`), the `Reranker` likewise; a port that is
degraded is answered with its reason and the answer says `degraded`. A stale run is run
again from the start on the snapshots served then, after 20, 100 and 400 ms; a call still
stale after that is refused as `busy`, which the caller may retry. An `invalid` step is
the caller's tool error. The server keeps the decoded snapshots of the manifests it served
last (each decoded once, counted while calls use it, closed only once evicted and unused);
the manifests' bytes, their parsed governance, each caller's view and each plugin's
classes per manifest and governance are kept in the isolate's `ImmutableCache`, across
requests. A call that reads one corpus on one shard, with no pinned snapshot, runs on that
shard in one round trip (`ShardClient.run`): the shard's engine steps the same
coordinator over its own snapshot of the manifest, answers each round's shard calls where
the segments are, and reaches the query embedder and reranker through the same plugin
calls as the server (`QueryPluginCalls`); a call that reads more, or a shard that cannot,
runs round by round from the server, with the same answer (a test compares the two). A
search's query embedding is asked for as its run starts, so the embedder works while the
first round runs; the run takes it when it asks for exactly those texts (the search's
distinct trimmed queries), and asks the embedder itself otherwise. Query embeddings are
kept in the `ImmutableCache` by model, dimensions and text. A run that
asks an empty round 1,024 times in a row, or takes more than 4,096 rounds, fails instead
of spinning. Builds activate and queries read the same shard layout, from one setting
(`KIWI_SHARDS`).

`BlockSource` is a synchronous `read(segment, offset, len) -> bytes`, backed by SQLite in
both hosts (a Durable Object's storage on Cloudflare, a file on Node). Shards hydrate
segments from the blob store into SQLite before reading them, so a query never waits on
the network once its shard is warm.

## Snapshots: manifest and segments

A snapshot is a **manifest** plus immutable **segments**, all content-addressed in the blob
store, under `manifests/<id>` and `segments/<id>.seg` (`BLOB_LAYOUT` in the server). Engine
ids are the BLAKE3 of the bytes, and every reader checks them: a shard hashes a segment as
it hydrates it, the server hashes a manifest before decoding it. The blob store's
verification is explicit per key family: `<…>/<64 hex>.seg` is BLAKE3, a bare `<…>/<64 hex>`
SHA-256. A snapshot's governance files are kept as JSON under `governance/<SHA-256 of it>`,
and the pointer that publishes the snapshot names that hash, so a request reads them
(checked) and never reads a manifest to learn who may call.

- **Segments** hold a group of whole documents, sorted by path: the document and atom
  tables (L0, L1, token counts, chain hash), L2 bodies compressed per block
  (`lz4_flex`), postings by term partitioned by class, field lengths, binary and int8
  vectors laid out by class, the key dictionary, symbolic outgoing edges and the
  reverse-edge table keyed by target, the glossary, paragraph hashes, and the trigram
  index. Each section has an offset in the header so it can be read by range; the
  document, atom and glossary tables are record tables (one record is two small reads),
  and the term, key and reverse-edge dictionaries are keyed tables of 64-entry blocks
  with a sparse index of first keys, so a lookup reads a few small ranges, never a whole
  section. A segment is a pure
  function of its documents: a merge of every segment is byte-identical to a fresh
  build's base.
- **Edges are symbolic**: an edge stores the folded key it names, never a position, and
  resolves when read against the live documents' keys; two edges that resolve to one
  target are one. A segment's edges never change when another document does.
- **The manifest** holds: the document table ordered by `(path, atom index)`, which is the
  snapshot's single global order (every tie, successor choice, literal walk and trace
  order follows it); the segments and their tombstone bitmaps; live statistics per
  `(segment, class)` (live atom count, total field lengths); the governance
  (`policy.cedar`, `principals.yaml`, `KIWIOWNERS`, `kiwi.toml`); lineage (`commit`,
  `parent`); the path → blob table (each document's blob id and compile key, and the
  governance files' blobs); each document's contribution to the live statistics and its
  `review_by`; the lint state (findings with their dependency keys); the embedder (name,
  model, dimensions, network, and the classes its policy let it read) and per document
  how many atoms want a vector and how many have one; for a record corpus, the
  governance hash it uses.
- **Classes** are identified by the hash of their access chain (the first 16 bytes of
  its BLAKE3), never by rank, so adding a chain renumbers nothing.
- **Two tiers**: one base segment plus at most N deltas (default 8). Past N, or past a
  tombstone ratio, the deltas and base are merged into a new base.
- **Versions**: `format_revision` (how segments and manifests are read) and
  `compile_revision` are separate. The compile revision covers everything a segment is
  derived with: how documents compile, the analyzer, the index derivations (plain text,
  trigrams, paragraph hashes, passages, quantisation, key folding) and how access is
  matched; a snapshot of another compile revision or configuration is rebuilt in full,
  and an incremental assembly on it is refused. The engine reads format N−1 (the manifest
  reader does, and the segment reader reads revisions 2 and 3) and re-encodes in the
  background. Segment revision 3 puts each postings record's partition directory (class,
  field, posting count, byte length) ahead of the pairs, so a reader fetches the directory
  and then only the partitions of the caller's classes, and adds a keyed paragraph index
  (paragraph hash → atoms); on a revision-2 segment a record is read whole and paragraphs
  are found by scanning. "Byte-identical" is defined within one
  engine version.
- **Vectors** belong to an embedder: each is supplied under the hash of the embedder's
  model, the dimensions and the passage, and only for atoms whose class the embedder's
  policy allows. An atom whose vector the embedder could not give (it was down) is
  counted as missing; a build re-indexes, from its segment and without compiling, every
  kept document whose vectors are missing, whose classes the policy now allows or denies,
  or whose embedder changed (`refresh`), so once the embedder answers the snapshot is the
  one a fresh build would make.

## Incremental builds

One writer per corpus at a time, held by a lease in the corpus coordinator. A build is a
durable job with id `<corpus>/<commit>` (`<corpus>/<commit>/g<generation>` when it lost a
race and builds again on the newer head, `<corpus>/<commit>/<hour>` when the reconcile tick
retries a failed one), in steps whose outputs are keys: `plan` (the tree, the governance
and the engine's plan, kept in the job's scratch in the blob store), `compile-<n>` (64
documents a step; a build of many documents reads the commit's archive in one
`compile-archive` step instead of one request per blob), `embed`, `assemble`, `hydrate`,
`publish`, `activate` and `follow`. The lease is renewed on a timer inside every step and
once more when it ends: a step that lost it fails and is retried, taking the lease again,
so nothing is written as if it were still held. A build pins the compiled documents it
will read until it ends, so garbage collection keeps them.

1. **Diff**: read the commit's tree (with the forge credentials); compare blob shas with the
   served manifest. A truncated tree is walked subtree by subtree.
2. **Compile**: each changed document's compile key (its path, blob id, `KIWIOWNERS`
   defaults and the compile configuration) is looked up in the compile cache (blob
   store, per deployment, `compile/<key>`); only misses are fetched and compile.
   Proposals, PR checks, record ingest and merges share the cache, so a document compiles
   once. With the same `KIWIOWNERS` and configuration, a document whose blob is unchanged
   keeps its place without computing its key. The passages of compiled documents whose
   classes the embedder may read are embedded on the backfill lane; when the embedder is
   unavailable they stay missing and a backfill writes them.
3. **Assemble**: the changed documents become a delta segment; their old versions become
   tombstones. Merges always start from the newest manifest under the lease.
4. **Key checks**: only new keys are looked up across segments. A duplicate id fails the
   build; the previous snapshot keeps serving.
5. **Lint** is state per manifest, kept in the manifest: each finding carries the
   dependency keys of its rule (the subject document, the keys its links and references
   name, the edges that target its keys, the terms it defines). A change re-evaluates
   only the subjects it can affect, found through the segments' key FSTs, reverse-edge
   tables and the findings' keys, from the keys a changed or removed document had or
   has, its outgoing edges and its glossary terms; `review-overdue` rescans the
   manifest's `review_by` dates each snapshot. Lint never blocks publishing.
6. **Publish**: write the manifest, hydrate the shards, move the pointer forward only to a
   descendant of the served commit (its lineage from the forge's comparison, every page of
   it), then activate the shards at the pointer's generation, in one step that hydrates
   whatever a shard lacks first. A served snapshot that is no longer the one the build
   planned on (another commit, or the same commit rebuilt by a merge or a backfill) starts
   the build again on it. A force-push re-roots explicitly, and only to the commit the
   branch points at (commits with no common ancestor too); a build of a commit the branch
   has moved past publishes nothing. A merge is started when due, a backfill when vectors are missing, and every open
   pull request is checked again on the new base.
7. **Reconcile**: a scheduled tick (every five minutes) compares the forge head with the
   served commit and rebuilds a lost signal; it starts a backfill of a snapshot missing
   vectors (so vectors return once the AI gate lets backfills through), flushes record
   memtables, activates the served manifest on any shard behind its pointer's generation,
   and runs the deployment's reconcile hooks.
8. **GC**: mark-and-sweep (daily) over manifests within retention (default one year, so
   `@rev` citations resolve), the served one, the base of every open pull request's check,
   and the pins of running builds; live are their governance files, segments and
   documents' compiled forms. A key is deleted only when it is still unreferenced at a
   collection at least a day after the first that found it (a week for check results), so
   what a running build, check, proposal or reconcile session wrote before it is referenced
   is never taken from it. The sweep streams: prefixes are listed page by page and merged
   in key order with the previous collection's first sightings, kept as pages too.
9. **Governance**: a policy or principals change is a new manifest only; a KIWIOWNERS
   change recompiles documents whose defaults changed; a config change rebuilds fully,
   fanned out in batches, while the old snapshot serves.

**PR checks** are keyed by `(head tree, base manifest)`: full-corpus lint, key checks and
`kiwi policy test` on the head merged with the current base (GitHub's test merge commit),
posted as the `kiwi` check run on the head, each finding annotated at its atom's line. A
check fails on invalid governance, documents that do not compile, duplicate ids, failing
policy tests and new lint errors; existing findings are annotated, never held against the
pull request. What exceeds a check run (65,535 characters of summary or text, 50
annotations) is cut with a notice. Each open pull request keeps
a record of its latest check's base, which GC keeps; a closed one drops it.
**Proposals** (`kiwi_propose`) are planned by the engine on the caller's view: every touched
file is cut to the sections the caller reads, the changes apply there, permissions are
decided per access chain (`propose` before and after; `direct` only with `merge` on every
touched chain, no new file and no access change; an access change needs `merge` on the new
chain and review), lint runs on the snapshot as the caller sees it, and only then are the
real files made, every hidden section put back after the visible one it followed. The
change is written through the forge's API (blobs, a tree on the base's, a commit with a
`Proposed-by:` trailer, a branch, a pull request), keeping today's behaviour: a draft with
`kiwi:owner-review` when hidden content conflicts (and the owners of the files in conflict
requested one by one), look-up before retry, and fail-closed diffs (the commit must change
the planned files and nothing else before the branch exists). The conflicts are the call's
audit `note`, kept by the corpus coordinator only; the call's record carries `note_mac`
(HMAC-SHA-256 of the note under a nonce kept beside it), `kiwi.proposal.opened` counts them,
and a failure whose cause may concern hidden content is logged as the bare fact.

## Record corpora

A record corpus is declared in the knowledge repository's `kiwi.toml`
(`[records.<corpus>] prefixes = [...]`, `max_rows`) and takes upserts and deletes by path with
a monotonic `version`, through the HTTP ingest API (`POST /ingest/<corpus>`, Kiwi token with
`kiwi:ingest:<corpus>`) or an RPC binding on the same platform account (the `KiwiIngest`
entrypoint on Cloudflare: the binding is the credential, the caller names a principal of the
directory). A body is one call: `write` (upserts and deletes), `begin`, `put`, `commit`,
`abort`.

- Records compile through the shared compile cache into the memtable of the corpus's
  shard 0 (SQLite) and are searchable as soon as they are embedded, which the ingest call
  does at once; a background flush (batched by minute and keyed by the corpus's pointer
  generation, at most 2,000 rows each, chained while records keep arriving) turns them into
  a segment, publishes it and drops the rows it holds. A record corpus is read from its
  first flush on: until it has published a snapshot, no shard serves a manifest for it. It
  is governed by its repository's current policy, whatever governance its last flush
  pinned: the caller's view of it, its memtable's classes and its embedder's and
  reranker's classes are all judged by the primary's served governance. Its records took
  their access from `KIWIOWNERS` (and their atoms from `kiwi.toml`) when they were
  compiled; together these are the governance's compile stamp. Every record carries the
  stamp it was compiled under and its source (the Markdown as written, gzipped: in its
  memtable row, then in the blob store once flushed). The server reads no record corpus
  whose snapshot was built under another stamp than the primary's, and a shard shows no
  memtable record compiled under another stamp than its active manifest's (it counts them
  in `memtableStale`): both fail closed. When the primary publishes a new stamp, its build
  starts a `rewrite` job for each record corpus (keyed by the stamp; the reconcile tick
  starts any missing one): it compiles the memtable's stale records again from their
  sources, builds the corpus's snapshot again from every record's kept source, publishes
  and activates it, and emits `kiwi.reconcile.done`; a record with no source left is
  dropped and said so (`kiwi.ingest.rejected`). A flush compiles a stale record again
  before it writes it. A shard's memtable holds at most 8 MiB of records; past it, writes are
  refused as `busy` (`503` with `retry-after`) while a flush drains it. A record whose ids another record
  holds is refused at ingest (against the served records and the call's earlier records),
  and a flush refuses and drops one that arrived concurrently, so it never blocks the rest.
- Over RPC the caller is checked against the deny-list, and a session's calls must come
  from the principal that began it.
- A **reconcile session** (`begin`, `put`…, `commit(count, version)`) deletes absent records
  only when complete and counted; an empty set or more than `max_rows` is refused.
- Paths must fall under the corpus's declared prefixes; frontmatter `access:` is refused.
  Every refused record emits `kiwi.ingest.rejected`; a committed session emits
  `kiwi.reconcile.done`.
- The corpus's governance is files in the knowledge repository; its manifest pins the
  governance hash.
- **Reading the memtable.** The shard holding it gives its rows (`MemtableReader.scan()`:
  path with `.md`, version, tombstone, the compiled record, its vector records) to its
  engine when the engine opens (`setMemtable`), then only what changed since the version
  the engine read (`MemtableReader.changes(version)`: rows written, paths flushed or no
  longer shown; `applyMemtable`): the engine indexes those records alone and keeps the
  others it indexed, then builds the segment it holds in memory from them all and reads
  it like the snapshot's, under the same view. The version is durable, in the shard's
  SQLite. A run's first round
  asks that shard for the memtable's state (`overlay`: its version, the snapshot documents
  its records replace or delete, its documents and statistics, and the classes the snapshot
  does not list with their chains); every later request carries the version, and the run
  leaves out the replaced documents on every shard. Memtable documents take the ordinals
  after the snapshot's, in path order, so until a flush a record ranks among ties as the
  last documents, not where a fresh build would put it. A memtable class the snapshot does
  not list is judged during the run for the caller, the embedder and the reranker when the
  query names them (`identity`, `embedder_plugin`, `reranker_plugin`); a view given as bare
  classes reads none of them.

## Queries

1. **View**: identity → groups → allowed classes (Cedar, cached per governance version) →
   a bitmap. Classes are access-chain fingerprints, so source ACLs do not explode them.
2. **Two-phase scatter** across a corpus's shards: phase 1 gathers the view's live
   statistics (df counts only live postings in allowed classes; N and lengths from live
   statistics), phase 2 scores with the global statistics. Float sums run in a fixed order.
   A partition stores its posting count, which is its live document frequency when its
   segment has no tombstones; otherwise the count walks the partition, skipping
   tombstoned atoms (bounded by the partition, and merges bound the dead share).
   Results do not depend on the shard layout. Exact-key lookups say which kinds each key
   needs (an id or a term for a one-word window; a whole query also its headings and
   titles), and a shard skips holders of other kinds unread.
3. **BM25F** over title, breadcrumb, abstract and body (weights 3.0, 1.5, 0.25 and 1.0;
   length normalisation 0.3, 0.3, 0.5 and 0.75; `k1` 1.2), each field with its own
   document frequency and saturation, summed. One analyzer for every language: a token's
   main term is folded to ASCII and stemmed (English Snowball), so Vietnamese typed
   without diacritics matches; a token with diacritics adds its exact form (`^toán`),
   weighted 0.25 at query time (`exact_weight`), which tells `toán` from `toàn`; a
   Vietnamese atom adds its syllable bigrams, weighted 0 by default (`bigram_weight`: on
   Kiwi-Bench's catalogue of near-duplicate records they cost recall at every weight
   tried, so a deployment turns them on from its own labels).
4. **Dense** (optional): query embedding through the `Embedder` port (Matryoshka 256);
   in phase 1 each shard scans the codes of the allowed vectors exactly (Hamming
   distance) and returns its nearest 200; the coordinator keeps the global nearest 200,
   and in phase 2 the shards holding them rescore them with int8 values, so the
   candidates do not depend on the layout. A shard holding more than 250,000 live
   vectors in the view that pass the filters (`setDenseCap` lowers it) does not scan: the
   other shards' candidates still count, and the answer says `degraded`, tier `vec`, for
   that corpus only. This is the one place an answer may depend on the layout: which
   shard holds more than the cap. Shards are sized below it, and an IVF partitioned by
   class is the step beyond it, once its recall is proven against the exact scan. Sub-queries are embedded in one call; when the
   embedder is unavailable or over quota the query falls back to lexical and says
   `degraded`.
5. **The embedder is a principal** (`plugin:<name>`): it only ever receives classes its
   policy allows; other classes are lexical-only.
6. **Fusion**: RRF; a convex weight once a deployment has labels from its Kiwi-Bench
   (`lexical_weight`: the lexical and dense lists then count by their score over their
   best, at their shares).
7. **Adaptive rerank** through the `Reranker` port: skipped on a clear margin (the
   first fused score at least `rerank_margin` times the second's) or an exact match on
   top; otherwise the top `rerank_top_k` abstracts the reranker's policy lets it read.
8. **Answers** at L1 within the budget, breadcrumbs of readable ancestors only. A
   cursor (`more.next.after`, a literal page's `next.after`) leaves the engine as a
   plain payload with its JSON pointer; the server seals it (AES-256-GCM under a key
   derived with HKDF from a platform secret, `kc1.` and base64url) with the principal, the
   client and every corpus of the call with the manifest it read as additional data, and
   opens it again. A cursor that does not open (another principal, client, corpus set or
   snapshot, a changed byte, a plain payload) stands for no section, so the engine refuses
   it exactly as it refuses a cursor naming nothing. Literal search uses trigrams to skip atoms, then matches exact lines;
   a page reads at most 8,192 visible atoms (in global order, so whatever the layout) and
   ends with a cursor when it stops there, which bounds a needle of fewer than three
   letters. A map is read level by level, each shard answering in chunks of 512 nodes in
   breadth-first order; the walk stops once nothing more fits or 64 nodes in a row did
   not, and a federated map asks every corpus's level in the same rounds. A trace asks for
   the edges of only the nodes that will expand. `kiwi://atom/{id}@{rev}` reads the atom in
   the pinned snapshot the server names and checks its paragraph hashes against the
   current one through the paragraph index. The coordinator resolves `rev` (in full, or by
   at least seven hex digits naming one commit) through its commit index to the newest
   manifest published for it along the served lineage: since the last reroot, so a commit
   of a branch a force-push left is never cited. An id qualified with a corpus's namespace
   is looked for in that corpus only. The server reads
   it with a shard engine of its own over blocks it fetches from the blob store, judged by
   the current policy (the pinned manifest's view under the current manifest's
   governance). Federation answers several corpora in one call, ids qualified
   `namespace:id`: the server's corpus with every record corpus its governance declares
   that has published a snapshot, each record corpus named by its corpus (it shares its
   repository's governance and so its `[corpus] namespace`). The call's audit record
   carries each corpus's sections, withheld matches and `degraded`, and each record
   corpus keeps the call in its own audit chain too.
9. **Isolation inside a shared process**: a shard holds at most 20 MiB in memory: a
   block cache of 8 MiB in front of the `BlockSource` (64 KiB blocks; reads of 256 KiB
   or more, the dense scan's codes and rescored values bypass it), 4 MiB of decoded
   rows, and one operation's working set; it reads by range and never loads a section
   whole. It has its own wasm instance, and no module-scope mutable state exists anywhere
   in the server (a lint rule and a test) but the isolate's cache of content-addressed
   values ("Module-scope state"). A bench (`pnpm --filter @kiwi/engine-wasm
   bench:memory`) holds a shard of 100,000 atoms within it at every tool's largest budget.

## Ports and adapters

Each port is an interface in `host/packages/ports` with a conformance suite. An adapter is
complete when it passes every suite.

| Port | Contract | Cloudflare | Node |
| --- | --- | --- | --- |
| `BlobStore` | immutable content-addressed objects (verified per key family: BLAKE3 or SHA-256); range reads; conditional put; list by prefix; delete for GC | R2 | filesystem or S3 |
| `ShardHost` | addressable single-threaded shard actors per `(corpus, shard)`: query phases, a whole read run on one shard, hydrate, memtable ingest, audit batch append | Durable Object `ShardDO` (SQLite) | in-process actors, one SQLite file per shard |
| `CorpusCoordinator` | write lease, pointer CAS with lineage (naming the governance's hash), commit → manifest, lint state, feedback and knowledge gaps, token hashes, deny-list, a request's session (pointer, token and denied caller subjects in one call), single-use claims (replay guards), audit anchors, audit notes | Durable Object `CorpusDO` | SQLite |
| `JobRunner` | durable, idempotent jobs by id with retried steps; step outputs are hashes and keys | Workflows | SQLite job table and a worker loop |
| `EventBus` | at-least-once topics with one consumer per destination | Queues | SQLite outbox |
| `Scheduler` | periodic ticks | cron triggers | intervals |
| `Embedder`, `Reranker` | batch embed / rerank with quota signals | Workers AI, or an OpenAI-compatible endpoint | an OpenAI-compatible endpoint (`/embeddings`; `/rerank` in the shape vLLM, TEI and Jina serve) |
| `Secrets` | named secrets | Worker secrets | environment |
| `OAuthKV` | the OAuth library's storage | KV | SQLite |
| `ForgeCredentials` | short-lived installation tokens and sign-in assertions | Kiwi Connect, or the deployment's own GitHub App | the same |
| `Telemetry` | spans, structured logs, metrics | Workers logs and traces (OTLP export), OTLP metrics push | OpenTelemetry SDK |
| `Clock`, `Random` | injected for determinism | runtime | runtime |

How the ports are built:

- **Platform-neutral logic lives once in `ports`**, over a synchronous SQLite primitive
  (`SqlStore`) that both platforms provide natively (a Durable Object's `ctx.storage.sql`,
  Node's `node:sqlite`): the shard actor (hydration into 64 KiB blocks, the `BlockSource`,
  the memtable, the audit chain), the corpus coordinator (lease with fencing tokens,
  pointer compare-and-set with lineage, commit → manifest, lint state, feedback and knowledge gaps, token
  hashes, deny-list, audit anchors), the job table, the outbox, the tick dispatcher, the AI
  lanes and the OpenAI-compatible transports. Adapters provide storage and transport only.
- **Actors speak one versioned call.** The shard and corpus actors take a request envelope
  `{v, op, …}` and answer `{ok, value} | {ok: false, error: {code, message}}`, so a
  `PortError` survives RPC. Shapes change by expand and contract over two releases: a
  release first reads the new version while still sending the current one, and only the
  next release sends it. `RPC_RELEASES` records what each release sends and reads, and a
  test holds every consecutive pair to reading what the other sends (a new Worker meeting
  an old object, and the reverse). On Node the call is in-process but structured-cloned,
  as Durable Object RPC copies it.
- **The engine is opaque to the host**: the shard opens a `ShardEngine` per activated
  manifest (once for concurrent queries, possibly asynchronously: it reads the manifest's
  bytes from the blob store) with a synchronous `BlockSource` and the live memtable, whose
  `version` moves with every applied write so the engine indexes the rows again only then,
  and passes query bytes through (`query(op, request) → bytes`). Queries name their manifest; a shard serving
  another one answers `stale_manifest`, so a two-phase query never mixes snapshots.
- **Shards are fenced by the pointer generation.** `activate(manifest, generation,
  segments)` refuses a generation older than the active one (`superseded`), so a late
  activation never moves a shard back or drops newer blocks; `markFlushed(generation, …)`
  drops memtable rows only for a manifest that is active or older. A block read checks
  every block of its range is present and whole.
- **Audit batches** are RFC 6962 Merkle trees chained by
  `SHA-256(prevChain ‖ root ‖ seq ‖ count)`; the coordinator anchors each receipt and
  refuses gaps and forks. A shard trims its batches only up to a receipt the coordinator
  anchored (`trimAudit(anchoredReceipt)`), so an unanchored batch is never lost. Hashing is a synchronous SHA-256 so an actor never yields between
  reading and writing its state.
- **Job steps** see their attempt number; outputs are strings of at most 1 KiB. A job's
  status carries its id, state, output and error, not its kind: a Workflow instance does
  not return its parameters. On the job table each run holds a claim
  (`<worker>:<run>`, a worker per loop); every step and outcome it writes is refused once
  the claim is lost, a run that cannot renew its lease stops at its next step, and a job
  that keeps losing its lease fails after `maxRuns` runs.
- **Leases and the pointer**: every acquire mints a new fencing token, so two writers
  sharing a holder name never both hold the lease; a commit published before (other than
  the served one) is never a descendant, and going back to it takes an explicit re-root.
- **Events** carry at most 64 KiB of data, measured as UTF-8 JSON.

- **Module-scope state**: the lint rule `kiwi/no-module-state` (`eslint/no-module-state.js`)
  holds `host/packages/*/src` and `apps/*/src` to this contract. Module-scope bindings are
  `const`. Their initializers (and `export default`) are immutable expressions: literals;
  template, unary, binary, logical and conditional expressions of immutable parts;
  identifier and member reads; functions and classes; `Object.freeze(x)` where every object
  or array literal inside `x` is frozen too (spreads of immutable values allowed); zod
  schemas (call chains rooted at `z` imported from `zod`); and calls of module-local arrow
  functions whose body is such an expression. Static class fields are `readonly` and
  immutable, and static blocks are refused. Anything else (`new`, other calls, IIFEs,
  `Object.create`, bare literals) lives on an instance. One exception: `new
  ImmutableCache(...)` of `@kiwi/ports`, which the Worker's module (`main.ts`) makes once
  so the isolate keeps what it derived from content-addressed inputs across requests:
  parsed governance (by the hash the pointer names), manifests' bytes (by id, checked once),
  callers' views and plugins' classes (by both manifests' ids and every field of the
  identity), and query embeddings (by the model, its dimensions and the text, which name
  everything a vector is a function of). It stays safe where a mutable module value would not: a value is a pure
  function of the inputs its key names, so a hit is what computing it again would give, for
  any request, corpus or caller; values are frozen (bytes copied out), failures are not
  kept, and the cache is bounded in bytes (16 MiB by default) and dropped with the isolate,
  so a new release never reads an older one's values. Every key is content-addressed, so
  no corpus or caller reads another's values. Anything that can change (the pointer,
  tokens, the deny-list) is read fresh on every request: the coordinator answers it in one
  call (`session`).

Cloudflare-specific notes:

- **Jobs on Workflows**: one Workflow class runs every job kind; an instance is named
  `job-<SHA-256 of the job id>` because instance ids allow only letters, digits, `_` and
  `-`. Workflows keeps an instance only for its retention period, so each job also has a
  durable record (`JobIndexDO`, one per job id): it is registered before the instance is
  created and the run writes its outcome to it in a last step, so "the first input wins"
  and the outcome hold without a time limit. A non-retryable step failure is recorded as the step's outcome and fails the job
  outside the step, so the job keeps its error message and a replay fails the same way.
- **Events on one queue**: a queue has one consumer, so a publish sends one message per
  event and the consumer fans it out into one message per subscribed destination; each is
  acknowledged, retried with backoff and dead-lettered to R2 on its own. Messages go as
  JSON and are batched by count and by bytes within Queues' limits (128 KB a message,
  256 KB and 100 messages a batch); a fan-out that keeps failing is dead-lettered to every
  destination on its last attempt instead of being dropped by the platform.
- **Telemetry**: spans and logs are structured JSON lines with OpenTelemetry field names,
  which Workers Logs exports over OTLP; metrics are aggregated per invocation and pushed
  as OTLP/HTTP JSON at `flush`, and written to Analytics Engine.
- **Workers AI**: embeddings use `@cf/google/embeddinggemma-2` with `dimensions: 256` and
  its task prefixes; rerank uses `@cf/baai/bge-reranker-base`. The quota is per account,
  so the backfill budget (pauses after quota or rate signals, slots in flight) lives in
  one `AiGateDO` that every isolate asks before a backfill call; the query lane is decided
  in the isolate, so a person's query never waits on it. Error codes 3036 (allocation
  used up) and 3040 (capacity) map to `quota` and `rate_limited`.

- **One Worker** holds the server and every class, so a deployment is one `wrangler
  deploy`. A deploy resets Durable Object memory, not SQLite, so shards reload locally.
  Durable Objects switch to new code lazily (up to five minutes), so the RPC between the
  Worker and its objects, and the segment format, read version N−1.
- **Internal calls go through bindings**: CIMD needs `global_fetch_strictly_public`, which
  applies to the whole Worker. On Node the same holds by construction: the entry makes the
  process's `fetch` strictly public (resolved addresses checked, IP literals refused) and
  lets through only the hosts the operator names (`KIWI_INTERNAL_HOSTS`, the S3 endpoint,
  the OTLP collector), which also enables CIMD in the OAuth library. The OpenTelemetry
  exporters do not use `fetch`, so an OTLP destination named in governance is checked first
  (every address its host resolves to must be public) and its exporters connect through
  HTTP agents whose DNS lookup applies the same check on every connection.
- **The Worker entry** (`src/worker.ts`) is handlers (`handleFetch`, `handleQueue`,
  `handleScheduled`) and base classes (`KiwiShardDO`, `KiwiJobsWorkflow`) over the
  deployment's components; the deployment's module, `src/main.ts`, binds the engine and
  subclasses them with two-argument constructors, so it holds no module state. Everything is
  built per invocation from the bindings.
- **Telemetry destinations are queue consumers**: they come from the served governance, so
  each invocation builds its event bus from it; a fan-out reaches the destinations configured
  when it is consumed. On Node the outbox's consumers are replaced when the governance
  changes, and deliveries to a removed destination are dropped.
- **Workers AI** is an account-wide quota: queries and backfills take separate lanes, and a
  backfill is throttled first.
- **Jurisdiction**: `KIWI_JURISDICTION` (`eu`, `us`, `fedramp`) restricts every Kiwi
  Durable Object to it (`residentEnv` applies it to the bindings wherever ports are built),
  and the R2 bucket and the Workflow are created in the same one (their bindings'
  `jurisdiction`). The bucket (`residency.json`) and each corpus coordinator record it on
  the first call, and a coordinator refuses to serve when the records and the configuration
  disagree.
  With a jurisdiction, Workers AI is off unless `KIWI_WORKERS_AI` is `on`, so Kiwi answers
  lexically and sends no text to a model.

## Identity

Two kinds of principal, three credentials, one access token on the wire.

| Case | Principal | Credential |
| --- | --- | --- |
| A person's agent (Claude Code, claude.ai, Cursor…) | the person | **delegated OAuth 2.1**: the person signs in once; the agent holds short-lived access tokens and a rotating refresh token. Rights = the person's ∩ the client's grant. |
| The same, from a client without OAuth | the person | a **personal token** the person issues to themselves (fallback) |
| An autonomous agent (bot, CI, scheduled agent, a service pushing records) | the agent: `kind: agent` with an `owner` in `principals.yaml` | an **agent token** an admin issues |

- **OAuth** is `@cloudflare/workers-oauth-provider` on both platforms (its storage behind
  `OAuthKV`): OAuth 2.1, PKCE, CIMD, RFC 8707 audience binding, RFC 9728 metadata, rotating
  refresh tokens with an idle TTL, revocation. There is no web page beyond OAuth redirects,
  so no consent is ever asked: `/authorize` goes straight to sign-in, and only for a client
  listed in `principals.yaml`. That list is the consent, given in review: a client nobody
  listed (an unknown CIMD URL, an id nobody registered) is refused at `/authorize` before
  anything is fetched or anyone is sent upstream, and there is no dynamic client
  registration (MCP 2026-07-28 deprecates it). Otherwise anyone could register a client with
  their own redirect, send a person the authorize link, and receive a code the forge's
  remembered approval signs at once: the confused deputy the MCP security guidance warns of.
- **Sign-in**: GitHub by default, through the Kiwi GitHub App via Kiwi Connect (principals
  matched by GitHub's numeric user id, or a verified email); Google or any OIDC provider
  optionally, configured in `kiwi.toml` (matched by verified email). With no page to choose
  on, a deployment signs in through one provider, `[signin] provider`. The OAuth library's
  browser-bound transaction handle is the upstream `state` and its PKCE verifier stays in the
  transaction. A principal must have `sso: true`; an unknown one is refused. A refresh
  re-checks the person and the client against the current governance and the deny-list;
  the upstream account itself is checked again at the next sign-in, since Connect never
  hands the deployment a GitHub token: a grant idles out after seven days and ends after
  thirty. A person or client gone from governance ends the grant (`invalid_grant`); a deny,
  which is temporary, refuses the refresh (`access_denied`) and keeps the grant; with no
  served snapshot the refresh waits (`temporarily_unavailable`). A GitHub identity matches
  by e-mail only an entry without a `github` id, so a second GitHub account holding a known
  person's address is not that person.
- **Clients** are identified by CIMD URL or pre-registered id in `principals.yaml`, the
  only clients that authorize. CIMD names software, not an installation, so a client grant
  can only narrow a person's access, and `kiwi:admin` reaches a client only when its entry
  says `admin: true` (never by default, CIMD or not). `client_name` is never an identity.
  The authorization server mints every client id, so a pre-registered client is one an
  admin registers (`kiwi_admin register_client`) and then lists. `default_client` is the
  grant of a credential that names no listed client (a local stdio session, an agent token
  issued without a client).
- **Kiwi tokens** (`kiwi_<id>_<secret>`): shown once, stored hashed in the corpus
  coordinator, scoped (`kiwi:read`, `kiwi:propose`, `kiwi:ingest:<corpus>`,
  `kiwi:label:<l>`, `kiwi:admin`), expiring (required; personal tokens at most 90 days),
  owned, last use recorded, revocable at once. Issued through MCP (`kiwi_token` for a
  person's own, `kiwi_admin` for agents) or `kiwi token`. Accepted on `/mcp` and the
  ingest API through `resolveExternalToken` (the ingest API takes Kiwi tokens only). A token
  never holds more than the credential that issued it: its scopes are within the issuer's,
  it keeps the issuing credential's client (`kiwi:client:<stamp>`, a hash of the listed
  client's id, so the client's grant still narrows it), and it never outlives the issuer
  (the issuing token, or the OAuth grant's thirty-day policy). A credential that names no
  listed client issues no personal token; an agent token names its client only when the
  admin gives one, and never carries `kiwi:admin`. A token whose client is no longer listed
  is refused. Tokens from any other issuer are never accepted.
- **Every request** resolves the principal again against the current manifest; the audit
  records the principal, the client (actor) and the credential id. `scopes_supported` lists
  the corpus's real labels. `kiwi_admin` `revoke_token` and `deny` take effect at once through a deny-list
  checked on every request and every refresh: a principal, a client, a Kiwi token, or one
  OAuth grant (`credential:<grant id>`).
- **Later, when asked for**: workload identity federation (GitHub Actions OIDC), client
  credentials with `private_key_jwt`, SAML, SCIM, ID-JAG.

## GitHub and Kiwi Connect

A deployment uses the **Kiwi GitHub App**: users install it on the knowledge repository
and grant its permissions (contents write, pull requests write, checks write, metadata read,
the organisation permission members read, and the account permission email addresses read);
the
documentation requires branch protection on `main`. A GitHub App has one webhook URL and
its installation tokens are signed with its private key, so the project runs **Kiwi
Connect** (`apps/connect`, a Worker and a Durable Object):

1. **Signal relay**: it verifies every webhook and forwards only a minimal signal
   (installation, repository, sha, event kind) to the deployment registered for that
   installation. No content or commit messages.
2. **Installation tokens**: a deployment signs a request with its registered key and gets a
   one-hour token limited to its installation's repositories and permissions; content then
   flows directly between GitHub and the deployment.
3. **Sign-in**: Connect performs the GitHub code exchange (the App's client secret lives
   there) and returns a signed identity assertion (GitHub id, verified email, audience the
   deployment, five minutes).

Builds, checks and proposals honour GitHub's rate limits: a short wait (`retry-after`, or
until `x-ratelimit-reset`, with a margin that grows per attempt) is sat out in the request,
a longer one fails the step, which the job retries later.

Registration has no web page: `kiwi connect` runs GitHub's device flow to prove the
person administers the installation, then registers the deployment's URL and public key.
Every token Connect mints is audited and visible to the deployment through `kiwi_admin`.
If Connect is down, builds, proposals and new sign-ins pause and queries keep working; the
reconcile tick catches up. A deployment may instead configure **its own GitHub App**
(`ForgeCredentials` reads its id and key from secrets) and skip Connect entirely.

The protocol (`host/packages/connect-client`, which Connect and every deployment share;
[apps/connect/README.md](../apps/connect/README.md) has the endpoints):

- A deployment is identified by its **https origin** and its **ES256 key**. Signals and
  assertions name the origin as their audience. Each one carries its own JOSE `typ`, so none
  can be replayed as another.
- **Registration** accepts only a GitHub user token issued to the Kiwi App (checked with
  GitHub's token API before any installation's state is touched). The token's user must be
  the installation's own account or an active owner of its organisation (a check GitHub
  answers only for Apps holding members read). The deployment must then prove it holds the
  key it registers: Connect sends a nonce to `<origin>/connect/verify`, and the answer must
  be that nonce and installation signed with the key. The origin is https on the default
  port; redirect URIs must be https URLs on it.
- **Rate limits** count unauthenticated traffic per client IP and authenticated traffic per
  installation (tokens, audit) or per GitHub user (registration), so failures never spend an
  installation's allowance.
- **Requests** to Connect are JWTs signed with the registered key. Each is bound to one
  endpoint (`htu`), lives at most 60 s and is accepted once (`jti`). Token permissions never
  exceed the App's.
- **Signals** are JWTs signed with Connect's key, posted to `<origin>/connect/signal`.
- **Sign-in** uses PKCE end to end. Connect redirects to the exact registered URI with the
  assertion, which names the installation. The assertion's `nonce` binds it to the
  deployment's `state` and PKCE challenge, so only the session that started the sign-in can
  use it.
- `ForgeCredentials` is defined in `connect-client`, with both implementations, until
  `host/packages/ports` takes it over.

## Telemetry, audit and hooks

Three streams, three open standards, never mixed:

| Stream | Standard | Out |
| --- | --- | --- |
| Logs and traces | OpenTelemetry semantic conventions, `kiwi.*` attributes; spans for view, scatter, fusion, rerank, build steps, ingest | Cloudflare: Workers logs and traces exported over OTLP to any destination. Node: the OpenTelemetry SDK. |
| Metrics | OTLP metrics (counters, histograms, aggregated per minute): calls and latency by tool, empty results, `degraded`, budgets, build durations, segment counts, AI quota, estimated cost | pushed to any OTLP `/v1/metrics`; on Cloudflare also written to Analytics Engine when the Worker binds `KIWI_METRICS`, for its SQL API and dashboards |
| Audit and product events | **CloudEvents 1.0**, signed per **Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature`) | webhooks in batches, at least once, retried with backoff, idempotent by record hash, dead letters in the blob store, replay from a `seq`; R2/filesystem NDJSON archive on by default; OTLP logs for SIEMs. Audit is never sampled. |

- **Audit records**: principal, client, credential, tool, returned sections, snapshot,
  `call`, chain hash. The server appends one record per call to its corpus's audit shard
  (shard 0), which keeps it durably before the call is answered, and anchors the batch
  right after, in the background (`AuditLog.record`): the next append anchors any batch
  whose anchoring was lost first (the coordinator answers `gap`), and so does the minute's
  flush, which moves only anchored batches; product events are records of the same
  chain. A batch's `seq` is what a replay starts from: anchored batches are archived as
  NDJSON (`telemetry/<corpus>/<shard>/<seq>.ndjson`), published as CloudEvents whose `id` is
  the record's SHA-256 (with `kiwiseq` and `kiwicorpus`), then trimmed from the shard. Shards append hash-chained batches; the corpus coordinator anchors
  their Merkle roots. `note` never leaves the coordinator (`note_mac` outside);
  queries are recorded only with `record_requests`.
- **Product events**: `kiwi.build.published`, `kiwi.build.failed`, `kiwi.proposal.opened`,
  `kiwi.lint.findings`, `kiwi.ingest.rejected`, `kiwi.reconcile.done`, `kiwi.ai.degraded`,
  `kiwi.token.expiring`, `kiwi.token.revoked`, `kiwi.connect.token_minted`.
- **Turning it on remotely**: destinations live in `kiwi.toml` (reviewed, applied with the
  next snapshot, no redeploy); their secrets are platform secrets set with `kiwi secret
  set`. `kiwi_admin telemetry pause|resume <destination>` is an audited kill switch that
  expires after 24 hours. Paused means "later": the destination's events stay on the bus,
  retried with backoff (`TELEMETRY_DELIVERY`: twelve attempts over about 27 hours, so they
  outlast a full pause) and delivered after the resume, or dead-lettered once the attempts
  run out; `kiwi_admin telemetry replay` sends the archive again from a `seq`. Each destination is delivered independently. No telemetry ever
  goes to the Kiwi project.

## Configuration

- **Governance as code** in the knowledge repository's `.kiwi/`: `kiwi.toml` (`[corpus]`
  and `[atoms]`, read by the engine; `[retrieval]`, `[signin]`, `[telemetry]` and
  `[records]`, read by the server; any other key is an error; a secret it names starts with
  `KIWI_USER_`, a prefix no platform or adapter secret uses, so governance can never point
  at the deployment's own keys), `principals.yaml` (`principals`: people with `sso` and
  GitHub ids or emails, agents with `kind: agent` and an `owner`, each with its groups;
  `clients`, the only clients that may sign in, with their label grants and `admin: true`
  for a client that may carry `kiwi:admin`; the `default_client` grant of a credential that
  names no client; `admins`), `policy.cedar` with
  `policy.tests.yaml`, `KIWIOWNERS`. The policy must validate against the Kiwi Cedar
  schema (principals `Kiwi::User` with `groups` and `kind` in `Kiwi::Group`s, resources
  `Kiwi::Content` with `label` and `groups`, actions `read`, `propose`, `merge`, a context
  with `client` and `channel`); one that names anything else is refused, so a condition
  on an attribute that does not exist can never fail open.
- **Deployment configuration**: hostname (`KIWI_ORIGIN`), the corpus (`KIWI_CORPUS_NAME`;
  `KIWI_CORPUS` is the coordinator's binding), the forge (`KIWI_FORGE`, `KIWI_CONNECT_URL`,
  `KIWI_INSTALLATION_ID`, or an own App's ids), the knowledge repository (`KIWI_REPOSITORY`,
  `owner/name`) and the branch served (`KIWI_BRANCH`, default `main`), the jurisdiction
  (`KIWI_JURISDICTION`), platform secrets. On Cloudflare this is the Worker's configuration; on Node, environment variables.
  The embedder is the policy's principal `plugin:embedder`.

## What 0.3 removes

0.3 is a breaking release.

- The Rust MCP server and its HTTP transport (`kiwi serve`), JWT bearer auth flags,
  `--follow`, the on-disk pack store for serving, the audit file and its sinks: the server
  is now the TypeScript server on either adapter.
- Pack format 3: 0.3 rebuilds from Git.
- The wasmtime plugin host and the example plugin, the enrichers, and in-process
  fastembed embeddings and rerank: embeddings and rerank go through the `Embedder` and
  `Reranker` ports (Workers AI or any OpenAI-compatible endpoint).
- The box-oriented parts of [deploy.md](deploy.md).

Self-hosting stays first-class through the Node adapter; fully air-gapped use needs an
OpenAI-compatible embedding endpoint inside the air gap, or runs lexical-only.

## Proof: tests and benchmarks

- **Equivalence property test**: for random commit sequences, an incrementally built
  snapshot answers all tools byte-identically to a fresh build, for every principal, under
  random shard layouts.
- **Leak suites** (`leak`, `federation`) on the engine, over random layouts of a base,
  deltas, shards and a memtable, with a canary (every answer byte-identical with and
  without a section nobody may read); the server's read-tool suite runs on both adapters
  over the real engine, hiding from each principal what it may not read.
- **Port conformance suites** for every adapter.
- **OAuth and token tests**: audience binding, CIMD narrowing, replay, revocation, Connect
  registration takeover attempts.
- **Kiwi-Bench** (`bench/run.sh`, on every release and by hand): quality (recall@k, MRR)
  per mode on the example corpus and a Vietnamese catalogue, leaks per principal, latency
  per tool, bytes read and shard heap at synthetic scale points of 100,000 and 250,000
  atoms, checked against `bench/baselines/`. `cargo bench -p kiwi-engine --bench build`
  measures the cost of one changed document, and `pnpm --filter @kiwi/engine-wasm
  bench:memory` (in CI) holds a shard within its memory budget.
