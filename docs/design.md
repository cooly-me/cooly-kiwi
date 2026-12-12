# Kiwi design

This document describes how Kiwi works and why it is built that way: the principles,
the snapshot format, governance and retrieval. It is written from the code in this
repository; where it names a number, the number is either a constant in the code or a
measurement from `kiwi bench` ([Results](#results) has the machine and the full tables).
[architecture.md](architecture.md) describes how the engine, the server and the platform
adapters fit together and run, and every configuration key, file format and flag is listed
in [configuration.md](configuration.md).

## Contents

- [Principles](#principles)
- [Two phases: build and query](#two-phases-build-and-query)
- [Snapshots: manifest and segments](#snapshots-manifest-and-segments)
- [Atoms and zoom levels](#atoms-and-zoom-levels)
- [Documents, metadata and the typed graph](#documents-metadata-and-the-typed-graph)
- [Governance compiled into the index](#governance-compiled-into-the-index)
- [The retrieval cascade](#the-retrieval-cascade)
- [Budgets](#budgets)
- [Federation](#federation)
- [Writes through Git](#writes-through-git)
- [Embeddings and rerank](#embeddings-and-rerank)
- [MCP tools](#mcp-tools)
- [Defaults](#defaults)
- [Results](#results)

## Principles

These principles settle design arguments.

1. **Markdown in Git is the only source of truth.** Indexes, embeddings and bitmaps
   are caches: delete them and they can be rebuilt from any commit.
2. **Compile, do not serve.** Work that grows with the size of the corpus happens at
   build time. At query time Kiwi only does work that grows with the size of the
   answer: range reads of a few blocks, small scans and merges of short lists.
3. **Tokens are the unit of cost.** An agent's turn costs seconds and thousands of
   tokens. Saving a millisecond matters less than saving a few thousand tokens of
   context, so every response is cut to a token budget. A budget is sized for the work,
   not for thrift: an answer too small to use sends the agent to read the files, and
   loses the governance and citations Kiwi exists for.
4. **The agent is the brain; the engine is a cheap sense.** No generative model runs in
   the query path. Query expansion and the final choice of what to read are left to the
   calling agent, which is already a capable model; the only models a query may touch
   are small encoders (a query embedding, an optional cross-encoder).
5. **Governance comes before retrieval.** The default is deny. Content is filtered to
   what the caller may see before anything is ranked, never after.
6. **One engine, many hosts.** The engine (compiler, snapshot format, policy gate, query
   coordinator) is Rust that does no I/O; the server and the native CLI hand it bytes.
   Models are optional ports: without an embedder Kiwi answers lexically, and without any
   index it still answers by map, read and exact lookups.
7. **Every answer is pinned to a snapshot.** Responses carry the commit they were
   computed from, so they are reproducible, cacheable without invalidation, and can
   answer "what did we know then".
8. **Idle costs nothing.** Snapshots are immutable blobs and a shard's state is a cache
   of them, so a shard can be dropped and opened again in milliseconds, and a deployment
   scales to zero.

## Two phases: build and query

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/architecture-dark.svg">
  <img alt="Build: a Git commit's changed documents are compiled by the engine into a delta segment and a manifest in the blob store. Query: an MCP call passes identity and the Cedar view, and the coordinator scatters rounds to shards that read the snapshot's segments by range, then fuses and cuts the answer. The server reaches its platform through ports, implemented by the Cloudflare and Node adapters." src="../assets/diagrams/architecture-light.svg">
</picture>

A build turns one commit of a corpus into one **snapshot**: a manifest and the segments
it names, all immutable and addressed by the BLAKE3 hash of their bytes. The engine
(`kiwi-engine`) does no I/O; the host (the server's build job, or the `kiwi` CLI)
hands it bytes and a synchronous reader of stored segments, and stores what it
returns. A build of a commit on top of the served snapshot:

1. **Plans** (`kiwi-engine/src/plan.rs`). The host lists the commit's tree: every
   Markdown file and governance file with its blob id (the Git blob id; the CLI names
   the files of a directory the same way). Each document's **compile key** is the hash
   of everything its compilation depends on: its path, its blob id, the access and
   default owner `KIWIOWNERS` gives its path, and the compile configuration (atom
   sizes and the compile revision, which covers the analyzer, the index derivations and
   how access is matched). A document whose key
   equals the key it was compiled under keeps its place; the others compile; paths no
   longer in the tree are removed. So an edit compiles one document, a `KIWIOWNERS`
   change exactly the documents whose defaults changed, a policy or principals change
   none (it is a new manifest only), and a change of the compile configuration or
   revision every document.
2. **Compiles** (`kiwi-compile`) each planned document, first looking its key up in
   the compile cache that builds, pull-request checks and proposals share, so a
   document compiles once. Compiling is pure: parse frontmatter and Markdown with
   `pulldown-cmark`, split into atoms, resolve access, count tokens, and write the
   document's edges symbolically (below).
3. **Assembles** (`assemble.rs`): the compiled documents become one **delta segment**;
   their old versions, and removed documents, become **tombstones** in the segments
   that hold them. Atoms are analysed for BM25F, and the dense vectors the host
   supplies are quantised (see *Vectors* below). Kept documents whose vectors must
   change are re-indexed from their segment into the same delta, without a compile.
   Then:
   - **key checks** look up only the new documents' ids, aliases, document ids and
     paths, in every segment, ignoring tombstoned atoms: an id that names two atoms
     fails the build, and the served snapshot keeps serving;
   - **lint** re-evaluates only the documents whose dependency keys the change touches
     (see [Writes through Git](#writes-through-git));
   - the new **manifest** records the document table in the snapshot's global order,
     the segments and their tombstones, live statistics per `(segment, class)`, the
     governance files, the lineage (`commit`, `parent`) and the lint state.
4. **Merges** (`merge.rs`) when there are more than 8 deltas or more than 30 % of the
   stored atoms are dead: the base and every delta become one new base holding the live
   documents. The snapshot is the same; only its layout changes. A segment is a pure
   function of its documents, so a merged base is byte-identical to the base a fresh
   build of the same commit writes.

The work of a one-document change is the one compile, a delta of one document, the
lookups of its keys, the lint subjects it touches and the manifest (whose size grows
with the number of documents, not atoms); [Results](#results) has the measurements.
The equivalence property test (`kiwi-engine/tests/equivalence.rs`) builds random
sequences of commits (documents added, edited, removed and renamed; `KIWIOWNERS`,
policy and configuration changes) incrementally and fresh, and requires the same
snapshot: global order, documents, atoms, bodies, postings, vectors, live statistics,
keys, edges, lint findings and governance; a build that fails must fail the same way.

The server's build job runs it when a push reaches the served branch, with the blob
store as the reader, and publishes the manifest by a compare-and-set of the corpus's
pointer. The `kiwi` CLI runs the same build natively on a directory or a Git commit (read
straight from the commit's tree with `gix`, without a checkout) into a local blob
directory, `.kiwi/build`, which keeps the served snapshot (segments, manifest, compile
cache and `HEAD`). `kiwi lint` and `kiwi check` build the same way without writing;
`check` also fails on duplicate ids, lint errors and failing policy tests, as a
pull-request check does (the server runs it as a check run on every pull request).

The server answers calls from the served snapshot of its corpus, pinned to its commit;
a call takes one snapshot, with the governance that snapshot carries, and answers from
it throughout, so no answer mixes a new index with an old policy. Shards serve the
snapshot's segments; a call's coordinator asks them in rounds, and a shard serving
another manifest refuses, so the call runs again on what is served now.

## Snapshots: manifest and segments

A **segment** (`kiwi-core/src/segment.rs`, `kiwi-index`) holds whole documents, sorted
by path, and their atoms in document order: an atom's position in its segment is its
*local id*. A segment is a container of sections, each with its absolute offset and
length in the header, so a reader fetches the header, then only the sections, or the
single records, it needs:

| Section | Contents |
| --- | --- |
| classes | the permission classes of the segment's atoms, each with its access chain |
| documents, atoms | record tables (readable one record at a time): path, id, title, metadata, blob, compile key; and per atom its id, anchor, parent, L0, L1, token counts, content hash, class |
| bodies | L2 text in `lz4` blocks of about 32 KiB; one body is one block read |
| field lengths | per atom, the analysed length of title, breadcrumb, abstract and body |
| postings | BM25F postings: a keyed table from term to its partitions by (class, field), each its posting count and a list of (local id gap, frequency) varints |
| vectors | binary codes (256 bits) and int8 values with a scale, laid out by class |
| trigrams | lowercased byte trigrams within lines, to the atoms that contain them, for literal search |
| paragraph hashes | the hash of each paragraph of each atom, to find a cited paragraph again at another revision |
| keys | a keyed table from folded key (ids, aliases, paths, document ids, titles, headings, glossary terms) to atoms, each with the kinds of the key |
| edges, reverse edges | outgoing edges by source atom, and a keyed table from target key to the edges that name it |
| glossary | each definition: term, aliases, atom |

A **keyed table** holds its entries sorted by key in blocks of 64, behind a sparse index
of each block's first key: a lookup binary-searches the index one key at a time and reads
one block, a few small ranges whatever the table's size. An atom's plain text is a
function of its stored body, so every index of a document (terms, lengths, trigrams,
paragraph hashes, passages) can be derived again from its segment alone.

Edges are **symbolic**: a link, a reference or an id written in the text keeps the
folded key it names, never a position, and resolves when it is read against the keys
of the live documents (a link to an atom id, alias or document; a frontmatter reference
or a mention to a document). A segment's edges therefore never change when another
document does, and a document that comes to define a key resolves every edge that names
it. A mention of the document itself is no edge; two edges that resolve to the same
target are one.

A **permission class** is identified by the first 16 bytes of the BLAKE3 hash of its
access chain, never by its rank, so a new chain renumbers nothing and a class keeps its
id across segments and snapshots.

The **manifest** (`kiwi-core/src/manifest.rs`) holds the snapshot:

| Section | Contents |
| --- | --- |
| meta | revisions, namespace, source (`git`, `dir`, `records`), lineage (`commit`, `parent`), the snapshot date, the compile-configuration hash, for a record corpus the governance hash it uses, the merge policy |
| governance | the governance files as bytes: `kiwi.toml`, `KIWIOWNERS`, `policy.cedar`, `policy.tests.yaml`, `principals.yaml` |
| segments | the base, then the deltas oldest first: id, length, counts, tombstone bitmap |
| classes | every class with live atoms, sorted by id, with its chain |
| statistics | per `(segment, class)`: live atoms and total field lengths |
| documents | the document table ordered by path, which is the snapshot's single global order (every tie, successor choice, literal walk and trace follows it): segment, position, atoms, blob, compile key, `review_by`, statistics by class |
| files | the governance files' blob ids |
| lint | the findings, each with its dependency keys |

Statistics are integers summed in a fixed order, so a query's view (the allowed
classes) gives the same document counts and average lengths whatever the segment
layout. Formats carry two revisions: `format_revision` (how segments and manifests are
read; a reader accepts the previous one too) and `compile_revision` (how documents
compile, how atoms are analysed and indexed, and how access is matched; a snapshot of
another one is rebuilt in full). "Byte-identical" is defined within one engine version.

**Vectors.** The embedder is a principal (`plugin:<name>`, on the `network` or `local`
channel): only atoms of classes its policy lets it read are ever given to it, and only
they get a vector. The host embeds the passages the engine lists (`passages`,
`kept_passages`) and supplies each vector under the hash of the embedder's model, the
dimensions and the passage text, so vectors of two models or two texts never mix. The
manifest records the embedder and the classes it may read, and per document how many
atoms want a vector and how many have one. An atom whose vector the embedder could not
give (it was down, or over quota) is built lexical-only and counted as missing; the next
build, or a `backfill`, re-indexes from its segment, without compiling, every kept
document whose vectors are missing, whose classes the policy now allows or denies, or
whose embedder or model changed. Once the embedder answers, the snapshot is the one a
fresh build would make (the equivalence test makes the embedder unavailable and changes
its policy and model at random).

**Untrusted bytes.** Every reader checks its bounds and arithmetic, caps an `lz4`
block's claimed size by what `lz4` can expand to, and answers corrupt bytes with an
error; a property test feeds corrupted and random segments, manifests and compiled
documents to every reader.

## Atoms and zoom levels

The unit of knowledge is the **atom**: a section bounded by headings. Kiwi does not cut
text into fixed-size chunks; authors already divided their ideas with headings, and
the atoms follow that division.

- **Sizes.** Sections shorter than `min_tokens` (default 50) merge into their parent
  when they have the same access, in source order; sections longer than `max_tokens`
  (default 800) split at paragraph boundaries. Split parts keep the original's parent.
  Whether a section merges never depends on sections its readers may not see: children
  with another access chain do not keep it apart, and they move up to its parent.
- **Ids.** An atom's id is `path#anchor` (for example `product/checkout/prd#pricing`),
  or the bare path for a document's introduction. An explicit `{#anchor}` on a heading
  keeps the id stable when the title changes; on the document's H1 it names the root.
  A heading without one gets its slug, numbered (`notes-1`) only among sections of the
  same access chain; two sections of different chains that would share an anchor stop
  the build. Ids, aliases, document ids and paths must name one atom each, ignoring
  case, so an id resolves the same whoever asks; a title or heading equal to an id
  never answers for it.
- **Three zoom levels**, each with a precomputed token count (cl100k, via
  `tiktoken-rs`):
  - **L0**: the title with its breadcrumb (about 10 tokens);
  - **L1**: an abstract, at most 320 characters: the document's `summary` for its
    first atom, otherwise the first sentence of the section's first paragraph;
  - **L2**: the full Markdown text.
- **Hash.** Each atom carries a BLAKE3 hash of its body and access chain, which keys
  incremental builds and embedding reuse.

An agent orients with L0 and L1 and opens L2 only for the atoms it needs.

## Documents, metadata and the typed graph

Frontmatter gives a document its identity and lifecycle:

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

- **Types** are filterable metadata; only `glossary` is compiled differently. Its
  sections define terms, and a first paragraph `Aliases: a, b, c` adds aliases. Terms and
  aliases enter the exact-match dictionary, so synonyms and entity names resolve
  without vectors.
- **Status** drives ranking and warnings: atoms of `approved` documents win near ties,
  `draft` and `review` atoms come with an `unapproved` warning, and `deprecated` atoms
  redirect to their successor.
- **`review_by`** is compared with the snapshot date; overdue atoms carry a warning.
- **Typed edges** come from frontmatter (`implements`, `supersedes`, `decided_by`,
  `depends_on`, `amends`, `amended_by`, `code`) and from links and id mentions in the
  text (`mentions`). `amends` is a document that changes part of another without
  replacing it (an ADR amending an earlier one); the amended document answers with
  `amended_by`, and each side declared without the other is the lint warning
  `amendment-unmatched`.
  `kiwi_trace` walks them (declared relations by default, mentions on request), which
  answers "why" questions along PRD → RFC → ADR → code.

## Governance compiled into the index

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/governance-dark.svg">
  <img alt="Access declared in KIWIOWNERS, frontmatter and heading attributes compiles into permission-class bitmaps; at query time Cedar permits classes and their OR is the caller's view." src="../assets/diagrams/governance-light.svg">
</picture>

**Declarations, coarse to fine** (`kiwi-policy/src/access.rs`):

- `KIWIOWNERS`, CODEOWNERS style: path patterns with `label=` and `groups=` (or the
  shorthand `access=`); the last matching rule wins. As in CODEOWNERS, a bare name
  (`hr`, or `/hr` at the root) covers a file of that name and everything under a
  directory of that name, and `hr/` (or `/hr/`) only a directory; a slash at the start
  or in the middle anchors a pattern to the root, as in CODEOWNERS. Matching ignores
  case. A line may also name, or only name,
  the default owner of the documents it covers (`product/ label=public
  owner=@team-product`). Access and owner resolve separately, each from the last
  matching line that declares it: a line with only `owner=` changes no access, so no
  chain and no permission class depends on owners. `owner=` takes one value, as
  frontmatter `owner:` does; a comma list is an error. The document's owner (in
  `kiwi_read`, the `owner` filter, stubs and the `missing-owner` lint) is its
  frontmatter `owner:`, or else that default.
- `access:` in frontmatter replaces the path rule for one document.
- Heading attributes, such as `## Pricing {#pricing access=finance}`, **narrow** a
  section: `access=finance,legal` is shorthand for `label=confidential
  groups=finance,legal`. A section is readable only by someone who may read its
  document and every narrowing above it, so a breadcrumb never reveals a heading its
  reader may not see. Attributes on the document's H1 narrow the whole document.

Declarations fail closed: anything that could be read two ways stops the build, so a
document is never served under a broader rule than its author wrote. Frontmatter opens
with `---` on the first line (after an optional byte order mark; trailing whitespace and
CRLF are accepted) and must be closed; a document whose first non-blank line starts with
`---` anywhere else is an error. Unknown frontmatter keys, unknown keys in `access:`,
unknown or repeated attribute keys on headings and in `KIWIOWNERS`, attributes that do
not close the heading line, and anchors or access on headings inside quotes, lists or
footnotes (which do not start sections) are all errors.

**Permission classes.** Atoms with the same chain of declarations form one class,
identified by the hash of the chain. A corpus has few classes (the example corpus has
6), however many atoms it has; postings and vectors are stored partitioned by class.

**The policy** (`.kiwi/policy.cedar`) is written in [Cedar](https://www.cedarpolicy.com/).
Resources are `Kiwi::Content` entities with a `label` and `groups`; principals are
`Kiwi::User` entities in their `Kiwi::Group`s, with `groups` and `kind` (`person`,
`agent`, or `unknown` for an id the directory does not list); actions are `read`,
`propose` and `merge`; the context carries the `client` and the `channel` (`oauth` for a
person's sign-in, `token` for a Kiwi token, `stdio` for a local session, and `local` or
`network` for the embedder and reranker). The policy is validated in Cedar's strict mode
against that schema when a snapshot is built, so a condition on an attribute that does
not exist is refused instead of failing open. Nothing is readable unless a `permit`
matches and no `forbid` does. Policies have unit tests in `.kiwi/policy.tests.yaml`, run
by `kiwi policy test`.

**The view.** At query time the gate (`gate.rs`) asks Cedar, once per manifest's
governance and identity, which classes the caller may read. The effective permission is
an intersection:

- what the policy allows the **principal** (a person, or an agent with its owner);
- the labels the **client's** grant covers (`principals.yaml`). Clients are an
  allow-list: only a listed client authorizes, and a credential that names no listed
  client (a local session, an agent token issued without one) gets the directory's
  `default_client` grant, which is empty unless set (`default_client: { labels: [public] }`);
- the labels the **credential** was granted (scopes `kiwi:label:<label>`).

An agent never sees more than the person it acts for. The OR of the permitted classes'
bitmaps is the caller's **view**, and every retrieval tier works inside it:

- exact lookups drop atoms outside the view;
- structural filters intersect with it;
- BM25 stores its postings partitioned by permission class and reads only the
  partitions of classes in the view. The document count, average field lengths and
  document frequencies are sums over those classes, so a rare word in a hidden section
  can shift neither a score nor the postings a query reads;
- the vector scan visits only candidates in the view;
- the embedder and the reranker (`plugin:embedder`, `plugin:reranker`) receive only
  atoms the policy lets them read on their channel.

Hidden atoms are `invisible` by default: a hidden id is reported like an absent one.
With `retrieval.hidden = "stub"`, responses carry a `redacted` count and stubs that
name the owner to ask.

**Leak tests are the contract.** `crates/kiwi-engine/tests/leak.rs` adds adversarial
documents to the example corpus (a hidden document whose id and title equal visible keys,
a hidden amendment of a visible ADR, a hidden glossary, hidden sections between and under
visible ones, a hidden document superseding a visible one), builds it again for each
principal in `bench/principals.yaml` without everything that principal may not see, and
requires every search, literal page, map, read (and the read that continues it) and trace
to answer byte for byte as on the full corpus, over two shards and a random layout of a
base and deltas, with records in a memtable, the dense tier and a reranker. A canary
section nobody may read must change no byte of any answer to anyone. Who may read each
section is written down by hand. `federation.rs` does the same across corpora, and
`crates/kiwi-wasm/tests/propose.rs` plans proposals on content their authors cannot see.

**Identity.** Every request names its principal through a credential the server
checks against the current governance (architecture.md, "Identity", has the details):

- a person's agent holds an **OAuth 2.1** access token from the deployment itself, which
  is both the authorization server and the MCP resource. The person signs in with GitHub
  (through Kiwi Connect or the deployment's own App) or an OIDC provider, matched by
  GitHub's numeric id or a verified e-mail against a principal with `sso: true`. Only
  clients listed in `principals.yaml` authorize, there is no consent page and no dynamic
  client registration: the list is the consent, given in review;
- an autonomous agent (`kind: agent`, with the person answerable for it as `owner`), or a
  client without OAuth, holds a **Kiwi token**: shown once, stored hashed, scoped,
  expiring, revocable at once, and never more than the credential that issued it (its
  scopes, its end; an agent's token is the issuing admin's to bound);
- a local session over stdio (`kiwi serve --stdio --principal <id>` on Node) is the
  principal its starter names. That is asserted, not proven, and that person can read the
  data directory anyway, so a policy should trust the `stdio` channel no more than the
  files' own permissions (the example policy reads `restricted` content only on `oauth`).

Every request resolves the principal again, and a deny-list (a principal, a client, a
token or one OAuth grant) is checked on every request and every refresh. A grant ends
`[signin] grant_days` after the sign-in that made it, whatever refreshes it.

**Stateless HTTP.** `/mcp` serves Streamable HTTP without sessions: every POST carries
its credential, is authenticated and answered on its own, as one `application/json`
body. Every tool is a request and a response, and the caller's identity comes from the
credential of each request, so a session would hold nothing Kiwi needs, while it would
bring two failure modes long agent work hits: an idle limit (an agent that thinks or
writes for minutes between calls finds its session gone) and a cap on sessions held at
once. Without sessions there is nothing to expire or exhaust, a deploy breaks no
connected client, and any isolate or process can answer any request. Reading on is
stateless too: a cut answer carries a sealed cursor (below) instead of server state.

**Audit.** Every tool call and resource read, answered, refused or failed, is one
record of its corpus's audit chain: who, through which client and credential, on which
channel, which tool and snapshot; how the call ended (`ok`, `refused`, `failed` with the
`reference` the caller was given); the stable ids and documents of the atoms returned
(only of atoms the caller can see), how many items came back, how many matches were
withheld, the tokens of the answer and the budget applied. What the caller asked for is
recorded only with `[telemetry] record_requests`, since query text can itself be
confidential. A record never holds content. The server appends the record to the
corpus's audit shard and the coordinator anchors the batch's Merkle root, hash-chained
to the previous batch, before the call is answered; anchored batches are archived as
NDJSON in the blob store and delivered to the destinations `kiwi.toml` names as
CloudEvents signed per Standard Webhooks. A refusal's or failure's cause (`note`), which
may concern content the caller cannot see, stays with the coordinator.

## The retrieval cascade

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/retrieval-dark.svg">
  <img alt="The retrieval cascade inside the caller's view, in rounds over the shards: exact keys, query embeddings, phase 1 statistics and dense candidates, phase 2 BM25F and int8 rescoring with the graph neighbours, fusion, an adaptive rerank, the budget cut." src="../assets/diagrams/retrieval-light.svg">
</picture>

`kiwi_search` takes up to 8 queries written by the agent (keywords, synonyms, ids, a
hypothetical answer), optional filters, a token budget and a limit, both for each query. The
coordinator (`kiwi-engine/src/query/coord/search.rs`) runs its tiers from cheap to
expensive, in rounds of calls to the corpus's shards and to the `Embedder` and `Reranker`
ports:

1. **Exact.** Each whole query, and each window of up to four words in it, is looked up
   in the segments' key tables: atom and document ids, paths, titles and glossary terms. A matched
   glossary term adds its term and aliases to the lexical queries. When a query names a
   document (`steps of RFC-010`), the rest of the query is also searched within that
   document.
2. **Structural.** Filters on `type`, `status`, `owner`, `tags`, `path` and (across
   corpora) `namespace` narrow the view. Documents one typed hop away from an exact match
   (through declared relations, not mentions or code links) join as a graph prior.
3. **Lexical.** BM25F (k1 = 1.2) over title, breadcrumb, abstract and body, weighted
   3.0, 1.5, 0.25 and 1.0, with length normalisation b = 0.3, 0.3, 0.5 and 0.75: titles
   are a few words long, and the body's 0.75 would rank a shorter title that misses a
   query word above a longer one that has them all; the abstract mostly repeats the
   body, so it only nudges. Text is cut into alphanumeric runs, lowercased, folded to
   ASCII (Lucene's folding table: Vietnamese `thanh toán` matches `thanh toan`) and
   stemmed with the Snowball English stemmer. A token with diacritics also indexes its
   exact form, which a query with diacritics adds at weight 0.25, so `toán` ranks above
   `toàn` for it; a Vietnamese atom also indexes its syllable bigrams, off by default at
   query time (`bigram_weight`). Postings live in segments as a keyed table from term to
   one partition per (permission class, field) of (local id gap, frequency) varints. A
   query's statistics are summed over the shards in phase 1 (only live postings of the
   view's classes count), and each shard scores its candidates with them in phase 2.
4. **Semantic.** Binary-quantized embeddings from the host's `Embedder` port: each
   atom's embedding is cut to 256 dimensions (Matryoshka), stored as 256 sign bits and
   as int8 values, only for classes the embedder's policy lets it read. A search embeds
   its queries in one call; every shard compares their bits with every allowed vector by
   Hamming distance, the global nearest 200 per query are rescored with the int8 dot
   product by the shards that hold them. There is no vector database and no approximate
   index; a shard scans at most 250,000 live vectors that pass the view and the filters,
   and one holding more leaves its candidates out (`degraded`) while the others' count.
   On Cloudflare the embedder is Workers AI's `embeddinggemma`; on Node, any
   OpenAI-compatible endpoint. Kiwi-Bench uses the deterministic `hash` embedder, which
   needs no model.
5. **Fusion.** Reciprocal rank fusion (`rrf_k`, 60) across tiers and queries, weighted
   by tier (whole-query exact matches highest), or a convex fusion of the lexical and
   dense lists once a deployment sets `lexical_weight` from its own labels. Every list is credited to the query that
   produced it (a glossary expansion to the query that matched the term), and each
   query's own three best atoms (`QUERY_FLOOR`) are marked. Atoms of approved documents get ×1.02,
   about one place near the top (fused scores there differ by about 1.6 % a rank), so
   status breaks near ties and never outranks relevance. A
   deprecated atom is replaced by the matching section of the document that supersedes
   it, unless it was asked for by id, in which case its successor ranks just below it.
6. **Adaptive rerank** (off by default: `rerank_top_k = 0`). The `Reranker` port (a
   cross-encoder: Workers AI's `bge-reranker-base`, or a `/rerank` endpoint as vLLM, TEI
   and Jina serve) scores the agent's queries against the abstracts of the first
   `rerank_top_k` fused results and reorders them; the budget cut then takes the first
   `limit` of the new order. It is skipped when the order is already clear (the first
   fused score at least `rerank_margin`, 1.5, times the second's) or an exact match is on
   top. It reads only atoms the policy lets `plugin:reranker` read (others keep their
   positions); on a failure the fused order stands and the response says `degraded`
   (tier `rerank`).
7. **Budget cut.** The search keeps its `limit` for each query times the number of
   queries, in fused order, except that a query's own three best found below that cut
   take the places of the lowest kept atoms that are no query's own best: fusion
   favours what several queries agree on, which suits synonyms of one question, and the
   floor keeps a query about something else from being crowded out. Every kept result
   that fits gets its L0, breadth first; then the best get their L1 while the budget
   (for each query, times the number of queries) lasts. The response reports how many
   results were omitted.

A tier that fails (an embedding service that is down or over quota) does not fail the
search: the other tiers answer and the response carries a `degraded` warning. When
nothing is in scope (an empty view, filters that match nothing) no query is embedded and
no shard is asked.

**Byte-stable output.** Lists are sorted, field order is fixed, floats are summed in a
fixed order and scores are rounded, so the same snapshot and request produce the same
bytes whatever the shard layout (with a reranker, as stable as its scores), and an
agent's prompt cache hits when it repeats a call.

**Literal search lists every match.** Ranking answers "what is about this"; an audit, a
rename or a quotation asks "where does this exact string appear", and only a complete
list answers it. `kiwi_search` with `literal` (instead of `queries`) scans the text of
every section in the caller's view, after the same filters, in corpus order, and lists
each line that contains the string (`ignore_case: true` compares the lowercase of both,
Unicode-aware): `{id, line, text}`, where `line` counts from 1 in the section's own text
as `kiwi_read` gives it, and `text` is the line, cut to 240 characters around the match.
Nothing ranks or folds, and `limit` does not apply. A page is cut by the token budget (the
read budget by default, since a page is read rather than skimmed); when it is full the
answer carries `next`, the exact arguments of the call that lists on, with `after` a
sealed cursor (below) where the page stopped. A page reads at most 8,192 visible atoms, in
the snapshot's global order, and ends with a cursor when it stops there, which bounds a
needle of fewer than three letters (trigrams skip atoms only from three on). A cursor
that does not open for the caller is refused with the words used for a section that does
not exist. Lines are counted within sections, never in
the source file: a file line would tell a caller how much hidden text precedes a visible
section.

**Navigation without an index.** `kiwi_map` returns the L0/L1 tree of a scope within a
budget and `kiwi_read` opens atoms, the way a person reads a table of contents. This mode,
`navigation` in Kiwi-Bench, is the baseline every retrieval tier is measured against.

## Budgets

Every answer is cut to a token budget, counted with cl100k. A request may name its own
(`budget`, at least 50); when it names none, the corpus's `[retrieval]` default applies,
and when that names none, the constant in `kiwi-engine/src/query/config.rs`. No answer exceeds
`MAX_BUDGET`, 32,000 tokens. The defaults are sized for agents doing long research, and
the tool descriptions state them, so a model knows it can ask for more:

| Tool | Default | Why |
| --- | --- | --- |
| `kiwi_map` | 4,000 tokens (`map_budget`) | The titles of about 150 documents: one call orients in a corpus or a folder |
| `kiwi_search` | 1,000 tokens and 10 results for each query (`search_budget`, `search_limit`) | Ten results with their abstracts per query; a search of five queries is as deep as five searches |
| `kiwi_search` with `literal` | the `kiwi_read` default for each page | Every match is listed; a page holds a few hundred lines, and `next` lists on |
| `kiwi_read` | 12,000 tokens of text (`read_budget`) | A few long documents whole, under the 25,000-token ceiling Claude Code puts on a tool's output by default |

**Reads are whole and never cut silently.** At L2, an id is read with everything under
it: a document with all its sections, a section with its subsections (and the parts a
long section was split into), in document order, leaving out any section hidden from
the caller with everything under it. The item's `sections` lists the atoms its text
holds, each citable. Sections are given whole while the budget lasts; the first section
of an answer always is, whatever its size, so reading on always progresses. When the
budget runs out the answer carries `more`: how many sections and tokens were left out,
`left_out` (the highest sections left out, each readable whole by its id, then the ids
not reached), and `next`, the exact arguments of the `kiwi_read` that reads on (the
same ids from the one cut, and `after`, a cursor naming where it stopped). An answer
without `more` is whole. The `kiwi://atom` resource stays one atom: a citation names
exactly one section.

**Cursors are sealed.** A cursor leaves the engine as a plain payload; the server seals
it (AES-256-GCM under a key derived with HKDF from the deployment's cursor secret, `kc1.`
and base64url) with the principal, the client and every corpus of the call with the
manifest it read as additional data. A cursor that does not open (another principal,
client, corpus set or snapshot, a changed byte, a plain payload) stands for no section,
so the engine refuses it exactly as it refuses a cursor naming nothing: a caller can
neither forge a position in text it cannot see nor carry one into another snapshot.
Reading on still needs no server state.

**Pinned citations.** `kiwi://atom/{id}@{rev}` needs the id to name an atom of the current
snapshot in the caller's view, and returns the same atom's text at the pinned snapshot
only when the caller may read the chain it had then, under the current policy, and none
of its paragraphs (blocks between blank lines, compared by BLAKE3 through the paragraph
index) is held now only by atoms hidden from the caller. A section narrowed or deleted
since is not reopened by an old citation, one opened since does not reveal what it said
while it was narrower, and text moved under a narrower declaration is not read through its
old place. `rev` is a full commit or at least seven hex digits naming one, resolved to the
newest snapshot published for it along the served lineage (since the last re-root, so a
commit a force-push left is never cited); others are reported as not available.

## Federation

A server answers its knowledge repository's corpus together with every record corpus its
governance declares (`[records.<corpus>]`) that has published a snapshot, in one call. In
a federated answer every id is qualified with its corpus's namespace
(`acme:adr/adr-005-idempotency-keys#decision`; a record corpus's namespace is its name);
inputs may be qualified or bare, and a bare id must name an atom the caller can see in
exactly one corpus. Record corpora share the repository's governance, so one policy and
one directory judge every corpus of the call, and a record corpus built under another
governance stamp is not read at all.

- **Search** ranks every corpus inside the caller's view of it (BM25 statistics
  included), in the same rounds, merges the rankings by fused score, keeps each query's
  own best, and cuts to one budget; `filters.namespace` narrows the corpora. The first
  corpus the caller can see sets the answer's settings.
- **Map** asks every corpus's levels in the same rounds; **read, trace, literal pages and
  the atom resource** resolve each id in its corpus, and a trace stays inside it.
- Responses carry `snapshot` (an id over the corpora the caller can see, `fed-…`) and
  `snapshots` (each such corpus's own); a citation names its corpus's snapshot.
- **Propose** changes the knowledge repository only; records are written through the
  ingest API.

A corpus the caller can see nothing of contributes nothing, is not listed in
`snapshots` or the map, and answers exactly like a namespace that does not exist. The
call's audit record carries each corpus's sections, withheld matches and `degraded`, and
each record corpus keeps the call in its own audit chain too. Internal failures reach an
MCP client only as `Kiwi could not answer (reference <id>)`; the details stay with the
deployment under that reference. The federation leak test
(`crates/kiwi-engine/tests/federation.rs`) builds both corpora again without what each
principal may not see and requires every federated answer to stay the same.

## Writes through Git

Agents never write to the main branch. `kiwi_propose` (planned by
`kiwi-engine/src/propose.rs`, written by the server's `builds/proposals.ts`) takes 1 to 20
changes, each one of:

- a new body for one section (its heading line, anchor and attributes are kept);
- frontmatter keys to set on a document;
- a whole file to create or replace, or a file to delete.

It needs the `kiwi:propose` scope and a deployment with a forge (Kiwi Connect or its own
GitHub App). The engine decides the change on the served snapshot and lints the proposed
corpus; the server then writes it through GitHub's Git Data API (blobs, a tree on the base
commit's, a commit, a branch `kiwi/<principal>/<call>`) and opens a pull request into the
served branch. The commit carries a `Proposed-by: <name> <principal>` trailer. A retry of
the same call finds the branch and pull request it opened before creating anything.

**What the caller is told is a function of the request and of the caller's view
alone**: accepted or refused, every message, compile errors with their text, lint
findings and `merge`. A proposal is decided on the base commit stripped of every
document and section the caller may not read (cut by the parser's spans, as the leak
suites cut it), every change of the proposal before any real file is built, exactly as
on a corpus that never held the hidden content: so no change of a proposal can probe
what another would meet. Section and document ids resolve in that view; a section's
own text (from its heading to the next heading, as the parser sees it) is replaced by
byte span, and a merged short section is edited in its own span. A new body, and the
end of a whole file, must close every block they open (a code fence, an HTML block),
the same refusal for every document. A path is refused when a directory on its way is
a file of the view, when it is a directory of one, when it runs into another new file
of the same proposal, when it is the root `README.md` (not a document) or when it runs
through `KIWIOWNERS`; `.kiwi/` and hidden segments are refused too. Paths are compared
after Unicode NFC normalisation and case folding, everywhere. The view is cut with a blank line at every cut, and before deciding
anything Kiwi checks that each document's view parses as the visible part of the real
document (the same sections, titles, levels and parents); a view that does not fails
the proposal closed. A heading indented by one to three spaces that
follows text ending in a list is moved to the margin, so it stays the heading it was.
Frontmatter keys are set in place, keeping line endings, and the result is parsed
again.

Every section a change touches needs the policy's `propose` action on its access chain
before and after the change, and the `merge` action on all of them decides whether the
user may merge without review. A change of access (frontmatter `access:`, a heading
attribute, a section moved under another declaration) also needs `merge` on the new
chain and always needs review, as does every new file. Paths that differ only in case
from a visible path are refused. Lint runs on the proposed view, so a link to hidden
content looks broken like a missing one.

Only then are the real files built. A document with sections the caller cannot see
gets each run of them back by its own span, before the visible section that followed
it (or the nearest later one that remains, at worst at the end); a document the change
leaves alone comes back byte for byte. The real file is compiled again and compared
with what each side said: every hidden section must keep its order, level, parent,
access and text, and every section the caller wrote must read as written. When it does
not (the file does not compile, an anchor collides, a hidden section would move, change
level or parent, or be taken in by the caller's text), or when the change replaces a
hidden document, deletes hidden sections, clashes in case with a hidden path or reuses
a hidden id, the proposal still opens exactly as answered, but its record says
`owner_review`, its commit and pull request say that an owner must review it (with no
hidden title, id or text, since the author may read them), and the conflict goes to
the call's `note`, which stays with the corpus coordinator. A file whose path runs into any entry of the base commit's
tree under the corpus that the caller's view does not hold (a hidden document, a
directory of them, a file Kiwi does not read such as a spreadsheet, a symbolic link, a
submodule) is left out of the commit, so it never replaces that entry. Such a pull
request is opened as a draft and labelled `kiwi:owner-review`, so it is not ready to
merge without them. The reviews of the owners of the files in conflict (frontmatter
`owner:`, else `KIWIOWNERS`) are then requested one by one: an owner written `@user` or
`@org/team` is that GitHub user or team, and any other owner (an e-mail address), like a
label or request GitHub refuses, is named in the answer's `note` as not applied. Branch
protection has to make review count (see [configuration.md](configuration.md)). Before the
branch is created, Kiwi compares the commit with the base: a commit that would change any
path the plan does not name fails closed. A proposal compiles only the documents it
changes, through the build's compile cache.

Built-in lint rules (`kiwi-lint`): `broken-link`, `broken-reference`, `missing-owner`
(no frontmatter `owner:` and no `KIWIOWNERS` `owner=`), `missing-summary`, `review-overdue`, `conflicting-decisions`,
`deprecated-without-successor`, `duplicate-term` and `amendment-unmatched` (an
`amends` or `amended_by` the other document does not answer). Lint is state per
snapshot, kept in its manifest. Each rule is evaluated for one subject document as a
function of the snapshot, and each finding carries the dependency keys of its rule: the
subject itself, the keys its links and references name, the edges that target its keys
(its successors), the term it defines. A build re-evaluates only the subjects a change
can affect, found through the snapshot's key dictionary, reverse-edge table and
glossary and through the findings' own keys; `review-overdue` rescans the documents'
`review_by` dates, which the manifest holds, at every snapshot. Lint never blocks
publishing; `kiwi lint` and `kiwi check` exit with 1 on errors.

`kiwi_feedback` records `useful`, `wrong` or `missing` verdicts, with the query, the ids
the caller may see (each id read as `kiwi_read` would, kept by its atom's id; one that
names nothing or hidden content is dropped) and the snapshot, in the corpus coordinator,
once per call. Feedback never counts as an empty answer. `missing` and `wrong` verdicts,
and ranked searches nothing answered, become **knowledge gaps**: one per query (folded to
NFC, lower case and single spaces), counted by kind, so writers see where agents found
nothing. A query tells what its asker was reading, so each gap keeps the union of its
askers' views, and `kiwi_admin gaps` shows a gap only to an admin who may read every class
of it, counting the others as withheld. Neither feedback nor gaps is ever sent to a
telemetry destination.

## Embeddings and rerank

Models are optional, and each sits behind a port of the server:

| Port | Cloudflare | Node | Without it |
| --- | --- | --- | --- |
| `Embedder` | Workers AI, `@cf/google/embeddinggemma-2` at 256 dimensions | an OpenAI-compatible `/embeddings` endpoint (`KIWI_EMBED_URL`) | answers are lexical |
| `Reranker` | Workers AI, `@cf/baai/bge-reranker-base` | a `/rerank` endpoint as vLLM, TEI and Jina serve (`KIWI_RERANK_URL`) | the fused order stands |

**Models are principals.** The embedder is the policy's principal `plugin:embedder` and
the reranker `plugin:reranker`, with the client `plugin` and the channel `network` (or
`local` for a model on the same machine): an atom is sent to a model only when its whole
access chain is one that principal may read. Atoms of other classes get no vector and
are searched lexically; the reranker leaves them where fusion put them. Every snapshot's
manifest records the embedder (name, model, dimensions, network) and the classes it was
allowed, so a change of policy or model re-embeds exactly the documents it affects.

**Quota is a signal, not a failure.** Workers AI's allowance is per account: queries and
background embedding take separate lanes, the background lane is throttled first through
one `AiGateDO`, and a quota or capacity error makes a query answer lexically with
`degraded` and a build count the vectors it lacks, which a later backfill supplies from
the segments without compiling. With a data jurisdiction, Workers AI is off unless the
deployment turns it on, so no text reaches a model outside it.

## MCP tools

Kiwi serves seven tools to every caller and an eighth to admins, deliberately few: every
tool definition costs tokens in the agent's context, and fewer tools are chosen correctly
more often.

| Tool | Main input | Returns |
| --- | --- | --- |
| `kiwi_map` | `scope`, `depth`, `budget` | The L0/L1 tree of a scope, to orient |
| `kiwi_search` | `queries[]`, `filters`, `budget`, `limit`; or `literal`, `ignore_case`, `filters`, `budget`, `after` | Ranked atoms at L1 or L0, why they matched, their status; every query answered. With `literal`: every line that contains the exact string, page by page |
| `kiwi_read` | `ids[]`, `level`, `context`, `budget`, `after` | Whole documents or sections at L2 (or L0/L1), typed links, optional parent, siblings and children; `more` when the budget cut it |
| `kiwi_trace` | `id`, `relation`, `direction`, `depth` | A walk of the typed graph |
| `kiwi_propose` | `changes[]`, `rationale`, `title` | The pull request, whether review is needed, lint findings |
| `kiwi_feedback` | `query`, `ids`, `verdict`, `note` | Records the verdict; `missing` and `wrong` become knowledge gaps |
| `kiwi_token` | `action` (`issue`, `list`, `revoke`), `scopes`, `expires_in_days`, `client` | The caller's own Kiwi tokens |
| `kiwi_admin` | `action` | Admins through a client listed with `admin: true`: status, agent tokens, deny and allow, telemetry pause, resume and replay, client registration, Connect's audit, cursor key rotation, knowledge gaps |

Every response carries `snapshot`, and when relevant `warnings` (overdue review,
unapproved, deprecated or redirected atoms, a degraded tier) and, in stub mode,
`redacted`. The resource template `kiwi://atom/{id}@{rev}` returns one atom at a pinned
snapshot, for citations that do not move.

## Defaults

| Question | Default |
| --- | --- |
| How hidden content is shown | `invisible`; `stub` with `retrieval.hidden` |
| Corpus scope | one knowledge repository, federated with the record corpora its governance declares |
| BM25 statistics | over the caller's view, always |
| L1 abstracts | frontmatter `summary`, else the first sentence |
| Embeddings | Workers AI on Cloudflare; on Node, none unless `KIWI_EMBED_URL` names an endpoint |
| Reranking | off (`rerank_top_k = 0`); when on, skipped on a clear margin (`rerank_margin`, 1.5) |
| Audit | every call, archived as NDJSON in the blob store; requests not recorded (`telemetry.record_requests`); no destination until `kiwi.toml` names one |
| Clients not in `principals.yaml` | refused at `/authorize`; a credential naming no listed client gets `default_client`, no labels unless set |
| Shards | 1 (`KIWI_SHARDS`, up to 64) |
| Answer budgets | map 4,000 tokens; search 1,000 tokens and 10 results for each query; read 12,000 tokens; at most 32,000 |
| HTTP sessions | none: stateless, every request answered on its own |
| Token counting | cl100k via `tiktoken-rs`, used to fit budgets |

## Results

The benchmark suite, `bench/run.sh`, runs `kiwi bench` (the native CLI) on fixed corpora:
the example corpus, a 10,000-record catalogue generated with seed 7, and synthetic
corpora of 100,000 and 250,000 atoms. It measures search quality per mode, leaks per
principal, and latency, bytes read and shard memory per tool, with the coordinator and
the shards in one process (no MCP transport, no network to the blob store). It takes a
few minutes, is separate from `cargo test`, and fails when a suite falls behind its
baseline in `bench/baselines/` by more than the tolerances written there; CI runs it on
every release.

The figures below were measured with `bench/run.sh` on an **Apple M1 (8 cores, 16 GB),
macOS 26.6**, with a release build of `kiwi-cli`; quality figures are the same on every
machine. *recall@k* is the share of a question's answer atoms among the first k results;
*MRR* the mean reciprocal rank of the first answer among the first ten; *tokens /
question* the search with its default budget (or `kiwi_map` for navigation) plus
`kiwi_read` of the top three results, counted with cl100k on the exact JSON returned.

**Example corpus** (`fixtures/acme-kb`): 146 atoms, 48 questions (some of whose answers
are hidden from the asker), 7 principal and client pairs. Vectors come from the `hash`
embedder, which needs no model and is not semantic: it is the suite's deterministic
stand-in for a model, so `bm25+vec` measures the dense machinery, not a model's quality.

| Mode | recall@5 | recall@10 | MRR | tokens / question | p50 | p95 | p99 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| navigation (no index) | 0.621 | 0.621 | 0.491 | 7,146 | 1.13 ms | 1.18 ms | 1.24 ms | 0 |
| bm25 | 0.848 | 0.936 | 0.678 | 2,994 | 0.61 ms | 0.98 ms | 1.04 ms | 0 |
| bm25 + vec (`hash`) | 0.871 | 0.913 | 0.727 | 3,093 | 1.77 ms | 2.17 ms | 2.24 ms | 0 |

*leaks*: hidden answers returned to someone who may not see them. Full build 72 ms.

**Catalogue** (`bench/catalogue.py`): 10,000 one-record documents of a marketplace's
services and proposals, in Vietnamese, each a title, a group, a status, tags, a
one-line summary, a creator, dates and a link. 200 questions each look for a planted
cluster: a record and one or two rewordings of it by other creators, searched with a
third wording, a third of the time typed without diacritics. It measures duplicate
detection among many short, similar records.

| Mode | recall@5 | recall@10 | MRR | tokens / question | p50 | p95 | p99 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| navigation | 0.254 | 0.254 | 0.411 | 9,408 | 2.23 ms | 2.39 ms | 2.48 ms | 0 |
| bm25 | 0.530 | 0.564 | 0.753 | 1,559 | 1.10 ms | 1.65 ms | 1.93 ms | 0 |
| bm25 + vec (`hash`) | 0.336 | 0.492 | 0.516 | 1,561 | 2.46 ms | 4.18 ms | 8.27 ms | 0 |

A rewording that shares no word with the query (`làm MC` for `dẫn chương trình`) is out
of reach of any lexical method, which bounds recall here; the `hash` embedder only adds
noise to such records. Full build 1.8 s.

**Scale**: synthetic documents of twenty sections drawn from a fixed vocabulary with a
Zipf-like distribution, every tenth document confidential, on one shard; 50 timed calls
per tool. *Bytes read* is what the shard read from its segments per call.

| Tool | 100,000 atoms: p50 | p95 | bytes read | 250,000 atoms: p50 | p95 | bytes read |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| exact lookup | 0.09 ms | 0.14 ms | 0.47 MB | 0.13 ms | 0.16 ms | 0.55 MB |
| map | 0.09 ms | 0.10 ms | 0.08 MB | 0.09 ms | 0.10 ms | 0.07 MB |
| read | 0.21 ms | 0.25 ms | 0.60 MB | 0.23 ms | 0.26 ms | 0.70 MB |
| trace | 0.07 ms | 0.08 ms | 0.004 MB | 0.07 ms | 0.08 ms | 0 |
| search (lexical) | 13.9 ms | 17.3 ms | 8.2 MB | 36.2 ms | 46.1 ms | 14.7 MB |
| search (hybrid) | 19.2 ms | 23.2 ms | 21.1 MB | 48.5 ms | 58.5 ms | 40.4 MB |
| literal page | 23.1 ms | 58.5 ms | 17.1 MB | 46.5 ms | 115.9 ms | 20.0 MB |

At 100,000 atoms: segments 176.5 MB, full build 21.4 s, a shard opens in 4.1 ms, a
cold search takes 8.7 ms, and a shard's heap peaks at 15.2 MiB; at 250,000 atoms:
441.3 MB, 55.7 s, 12.4 ms, 23.1 ms and 17.3 MiB, within the 20 MiB a shard may hold.
Past that size a corpus spreads over more shards (`KIWI_SHARDS`), whose answers are the
same.

**Build cost** (`cargo bench -p kiwi-engine --bench build`, Apple M1, 8 cores): a
synthetic corpus of documents of 10 sections that link to and mention each other, one
document edited at a time, median of 7 edits. The one-file change covers the plan, the
one compile, the delta, key checks, lint and the manifest; documents are compiled in
parallel for the fresh build.

| Atoms | Fresh: compile / assemble | One-file change | of which plan | Lint subjects | Manifest | Merge |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 398 ms / 584 ms | 7.9 ms | 0.7 ms | 37 | 173 KiB | 149 ms |
| 100,000 | 4.41 s / 5.35 s | 15.4 ms | 5.5 ms | 37 | 1.7 MiB | 1.36 s |

Ten times the corpus costs a one-file change twice as much: what remains in
proportion to the corpus is the manifest's document table (read, rebuilt and written
once per build, about half a microsecond per document) and the plan's lookup of each
path. The merge, which runs after 8 deltas, rewrites the live documents.
