---
name: kiwi-author
description: Set up or restructure a Markdown knowledge base so Kiwi compiles it well - corpus layout, document types (vision, prd, rfc, adr, runbook, standard, glossary), frontmatter, heading anchors, L1 summaries, typed links, KIWIOWNERS and access attributes, the Cedar policy, principals.yaml and kiwi.toml, checked with the kiwi CLI. Use when creating a new Kiwi corpus, migrating docs into one, or reviewing why Kiwi answers poorly from existing docs.
---

# Authoring a knowledge base for Kiwi

Kiwi builds a snapshot of a Git repository of Markdown at every commit: one **atom** per
heading section, each in a permission class, and serves them to agents with permissions
applied per section. How you write the Markdown decides how well agents find and use it.
This skill covers the layout, the document conventions, the governance files and how to
check them.

**A new knowledge base starts from the template**, not from an empty directory:
`gh repo create <name> --private --template cooly-me/kiwi-template --clone`. It has the five
governance files (a policy for `public`, `internal` and `restricted`, with its tests), starter
documents of the common types, and a CI workflow running `kiwi check`; its README puts the
person in `principals.yaml`. Adapt it with the sections below rather than writing the files
from scratch.

## 1. Layout

```text
kb/                          # the knowledge repository's root
  .kiwi/
    kiwi.toml                # configuration; every key optional
    policy.cedar             # who may read, propose and merge (default deny)
    policy.tests.yaml        # the policy's unit tests
    principals.yaml          # people, agents, clients, admins
  KIWIOWNERS                 # access and default owner per path, CODEOWNERS style
  vision.md
  glossary.md
  product/<area>/prd.md
  rfcs/rfc-NNN-<slug>.md
  adr/adr-NNN-<slug>.md
  runbooks/<service>.md
  standards/<topic>.md
```

- Every `.md` file outside dot-directories is a document, except the root `README.md`.
- Paths become ids (`adr/adr-005-idempotency-keys`): name files once and keep them.
- One topic per document. Group by product area or by document type, not by team.
- Keep `.kiwi/build/` (the CLI's local store) out of the repository.

## 2. Document types

| `type` | Holds | Typical sections (`{#anchor}`) |
| --- | --- | --- |
| `vision` | why the product exists, goals, principles | mission, customers, goals, principles, non-goals, metrics |
| `prd` | what to build and why | goals, user-stories, requirements, metrics, open-questions |
| `rfc` | how to build it | summary, design, alternatives, rollout, risks |
| `adr` | one decision and its reasons | context, decision, consequences, alternatives |
| `runbook` | how to operate something | symptoms, diagnosis, mitigation, escalation |
| `standard` | a rule that stays in force: quality bars, design systems, writing guides, security guarantees | scope, one section per rule or area, exceptions |
| `glossary` | terms and aliases | one `##` per term |

Lifecycle: `draft -> review -> approved -> deprecated`. Approved content wins near ties
in search, `draft` and `review` content is flagged as unapproved, and `deprecated`
documents redirect to whatever `supersedes` them. Set `review_by` on everything; overdue
documents are flagged to agents and by `kiwi lint`. A rule is a `standard`, not an
approved `rfc` (a design for one piece of work) or an `adr` (one decision). See
`references/frontmatter.md` for every frontmatter key.

## 3. Sections are atoms

- Give every `##`/`###` heading an explicit anchor: `## Rollout plan {#rollout}`.
  Without one Kiwi derives a slug, which changes with the title.
- Aim for 60-500 words per section. Sections under `atoms.min_tokens` (50) merge into
  their parent when their access matches; sections over `atoms.max_tokens` (800) split at
  paragraphs.
- The **first sentence** of each section is its L1 abstract, the line agents see in
  search results and maps: write a summary, not a transition. The `summary` frontmatter
  is the L1 of the document itself.
- Do not repeat the document title in every heading; the breadcrumb carries it.

## 4. Links, the graph and the glossary

- Typed links go in frontmatter: `implements`, `decided_by`, `depends_on`, `supersedes`,
  `amends` / `amended_by` (document ids) and `code` (path globs). They power
  `kiwi_trace`.
- Id mentions in the text (`see ADR-005`) and relative links
  (`[ADR-005](../adr/adr-005-idempotency-keys.md#decision)`) become `mentions` edges.
  Links and references that resolve nowhere are lint errors.
- One `type: glossary` document, one `##` per term, its first line `Aliases: a, b, c`:
  terms and aliases resolve exactly, and a search for an alias finds the term. A term
  defined twice is a lint error.

## 5. Access

Access is declared from coarse to fine (`references/access.md` has the details):

1. `KIWIOWNERS`: `finance/** label=confidential groups=finance owner=@team-finance`;
   access and owner each come from the last matching line that declares them.
2. Frontmatter `access: { label: internal, groups: [eng, product] }` replaces the path
   rule for one document.
3. Heading attributes narrow a section: `## Pricing {#pricing access=finance}`; on the H1
   they narrow the whole document.

Declarations fail closed: unclosed frontmatter, unknown keys, attributes that do not end
the heading line and access on headings inside quotes or lists stop the build. Content
no rule covers is `unlabeled`, and nothing is readable unless the policy permits it.

## 6. Who reads: principals, clients and the policy

- `.kiwi/principals.yaml` lists `principals` (people with `sso: true` and a `github` id or
  verified `emails`; agents with `kind: agent` and an `owner`, who use tokens and never
  sign in; each with `groups`), `clients` (the only clients that may sign anyone in, by
  CIMD URL or registered id, each optionally capped by `labels`, and `admin: true` for one
  that may carry `kiwi:admin`), `default_client` (the grant of a credential naming no
  listed client) and `admins`.
- `.kiwi/policy.cedar` permits `read`, `propose` and `merge` on `Kiwi::Content` (`label`,
  `groups`) for a `Kiwi::User` (`groups`, `kind`) in its `Kiwi::Group`s, with
  `context.client` and `context.channel` (`oauth`, `token` or `stdio`). A policy naming
  anything else is refused at build time.
- What a caller reads is the policy's answer for the person, within the client's
  `labels` and the token's `kiwi:label:<label>` scopes.
- The embedder and reranker are principals too (`plugin:embedder`, `plugin:reranker`,
  client `plugin`, channel `network` or `local`): permit on purpose what they may be
  sent.

## 7. `kiwi.toml`

`[corpus] namespace` names the corpus; `[atoms] min_tokens` / `max_tokens` size atoms;
`[retrieval]` sets default budgets, `hidden` (`invisible` or `stub`) and ranking weights;
`[signin]` the sign-in provider (`github` or `oidc`); `[telemetry]` audit destinations;
`[records.<corpus>]` record corpora fed through the ingest API. Any other key is an error;
a secret is named, never written (`KIWI_USER_…`). Kiwi's `docs/configuration.md` lists
every key.

## 8. Check it

The native `kiwi` CLI (a release asset, or `cargo install --path crates/kiwi-cli` from a
Kiwi clone) reads the committed tree (`--worktree` reads uncommitted files while drafting):

1. `kiwi lint <corpus>` until there are no errors; read the warnings.
2. `kiwi policy test <corpus>` runs `.kiwi/policy.tests.yaml`.
3. `kiwi build <corpus>`, then ask real questions as each principal:
   `kiwi query <corpus> --tool search --request '{"queries":["..."]}' --principal <id>
   [--client <id>] [--channel oauth]`, and check that each sees what they should. The
   client defaults to `cli`: list it under `clients`, or name a listed one, or the
   `default_client` grant applies.
4. `kiwi check <corpus>` in CI: it compiles, ids are unique, no lint errors, the policy
   tests pass. Run it on every pull request of the knowledge repository.
