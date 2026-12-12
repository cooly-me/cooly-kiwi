---
name: kiwi-answer
description: Answer questions and do research from a Kiwi knowledge base through its MCP tools (kiwi_map, kiwi_search, kiwi_read, kiwi_trace, kiwi_feedback), with every fact cited to a snapshot. Use when the kiwi_* tools are connected and the user asks about requirements, designs, decisions (PRD, RFC, ADR), standards, terms, runbooks or "why" something is the way it is, or needs a long piece of work grounded in that knowledge.
---

# Answering from Kiwi

Kiwi serves knowledge compiled from Markdown in Git. Every section of every document is
an **atom** with a stable id (`path#anchor`; the bare `path` is the document) at three
zoom levels: **L0** (title and breadcrumb), **L1** (a one-sentence abstract), **L2** (the
full text). Every answer names the **snapshot** (the commit) it was read from, and Kiwi
has already removed what the user may not see, before ranking.

**Kiwi is the only source.** Take facts from Kiwi's answers, never from a clone, a copy
of the files or memory: only Kiwi's answers are governed and citable. If Kiwi cannot
answer, say so; do not read the files instead.

## Quick answer

1. **Search once, with several queries.** Write 2-5 short queries yourself (key nouns,
   synonyms, any id you know, a one-line hypothetical answer) and pass them in one
   `kiwi_search` (up to 8). Each query gets its own `limit` results and `budget`, so
   variants cost nothing in depth. Narrow with `filters` when the question is structural:
   `{"type": ["adr"]}`, `{"status": ["approved"]}`, `{"path": "product/"}`, `owner`,
   `tags`. A rule lives in a `standard`, one decision in an `adr`, a design in an `rfc`,
   what to build in a `prd`, how to operate in a `runbook`.
2. **Read what answers.** `kiwi_read` the ids that matter (up to 20). An id is read with
   everything under it; `level: "L1"` checks relevance cheaply, and `context`
   (`parent`, `siblings`, `children`) adds the neighbours' titles.
3. **Why questions:** `kiwi_trace` from the atom (`depth: 1`, then 2) walks implements,
   decided_by, depends_on, supersedes, amends and code links (`relation: "any"` adds text
   mentions; `direction: "in"` asks what points at it). Read the nodes you need.

## Find every mention

Ranked search answers what a text is about and stops at `limit`. To list every place an
exact string appears (a name, a code, a phrase to quote or rename), pass `literal`
instead of `queries`: `{"literal": "cap_reached", "ignore_case": true}`, with `filters`
to narrow it. Each match is `{id, line, text}`, `line` counted in the section as
`kiwi_read` gives it. When the answer has `next`, call `kiwi_search` again with the same
`literal`, `ignore_case` and `filters` and with `after` set to `next.after`, until no `next`
comes back: then the list is complete.

## Deep research (long reports, posts, designs)

1. **Map.** `kiwi_map` the areas involved (`{"scope": "engineering/"}`, or no scope for
   everything; `depth` 1-4) to see what exists. Raise `budget` if `omitted` is large.
2. **Search** each sub-question as above.
3. **Read whole documents.** `kiwi_read` the document ids you will rely on; each comes
   whole, with all its sections, up to the budget. Pass a larger `budget` (up to the
   maximum the tool description states) for several long documents in one call.
4. **Read on when cut.** An answer with `more` was cut by its budget: `more.left_out`
   names what is missing and `more.next` is the exact argument object of the
   `kiwi_read` that continues. Call it until no `more` comes back, or read only the
   `left_out` ids you need. An answer without `more` is complete.

Budgets are parameters, not limits on what you may know: when an answer is too small,
call again with a larger `budget` (or `limit` for search) rather than going elsewhere.

**Cursors are opaque.** `more.next.after` and a literal page's `next.after` are sealed to
you, your client and the snapshot they were read from. Pass them back unchanged; never
build or edit one. If Kiwi refuses one (the knowledge base moved on to a new snapshot),
read the same ids again without `after`.

## Cite

Cite every atom you use as `kiwi://atom/{id}@{snapshot}`, the id percent-encoded (as
`encodeURIComponent` does: `guide%2Fa%23b`): a read's `cite` field is one; for an id from
its `sections` list, encode the id and add the answer's `snapshot`. When the server also serves record
corpora, ids from them come qualified (`namespace:id`), `filters.namespace` picks
corpora, and `snapshots` gives each corpus's snapshot. The same URI is an MCP resource
that returns that atom as it was at that snapshot. State answers in your own words;
quote sparingly. If atoms disagree, say so and prefer the approved and newer one.

## Warnings and gaps

- `warnings` entries by `kind`: `review_overdue` (may be stale; say so), `unapproved`
  (a draft or in review, not a decision), `redirected` (a deprecated atom was replaced by
  its successor, `to`), `deprecated` (no successor you can see), `degraded` (a retrieval
  tier was down: add keyword and id queries, or ask again later).
- `not_found`: the id does not exist or the user may not see it; do not guess which.
  `hidden` stubs and a `redacted` count (on deployments that show stubs): the
  information exists; name the owner to ask and never probe for it.
- After answering, call `kiwi_feedback` once: `useful` with the ids that answered,
  `wrong` with misleading ones (say why in `note`), `missing` when the knowledge base
  lacks the answer. `missing` and `wrong`, like searches that found nothing, become
  knowledge gaps the deployment's admins read.

## On errors

Kiwi answers each call on its own: there is no session to expire. A call that fails
with `Kiwi could not answer (reference …)`, a network error or a timeout may be called
again once; if it fails again, report it (with the reference) and stop that line of work,
never falling back to reading files. A refusal that names your arguments (an unknown id,
a bad `after`, a missing scope) is yours to fix: copy ids exactly from answers, and
cursors as given.
