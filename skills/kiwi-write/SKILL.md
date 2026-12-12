---
name: kiwi-write
description: Change a Kiwi knowledge base through kiwi_propose, which opens a branch and a pull request instead of writing to the main branch. Use when the user asks to record a decision, fix or update a document, add a glossary term, deprecate a decision, or fill a knowledge gap in a Kiwi-served corpus.
---

# Writing knowledge through Kiwi

Kiwi never lets an agent write to the main branch. `kiwi_propose` decides the change on
what the user can see, commits it on a new branch (`kiwi/<principal>/<call>`) on top of the
snapshot it serves, and opens a pull request into the served branch. It needs the
`kiwi:propose` scope and a deployment connected to GitHub; otherwise it refuses
(`insufficient_scope`, `not_enabled`). The user may change only what they can read, and
the policy's `propose` action decides which sections they may change at all.

Each change (1 to 20 per proposal) takes one of four forms:

| Form | Use it to |
| --- | --- |
| `{"section": "adr/adr-005-idempotency-keys#decision", "content": "..."}` | rewrite the body of one section; its heading line, anchor and access attributes are kept |
| `{"path": "adr/adr-003-sync-capture.md", "set": {"status": "deprecated"}}` | set frontmatter keys (status, review_by, owner, supersedes...); other keys keep their values |
| `{"path": "adr/adr-009-retry-budgets.md", "content": "---\nid: ADR-009..."}` | create a document, or replace a whole file |
| `{"path": "notes/old.md"}` | delete a file (rarely right: prefer `deprecated`) |

Prefer `section` and `set` changes for existing documents: they are small for reviewers
and leave everything else in the file as written. A `section` change replaces that
section's own text, from its heading to the next heading; a short section merged into
its parent is changed by its own id. Sections the user cannot see are put back where
they were; when the change conflicts with them, the proposal still opens, as a draft for
an owner to review. Proposals change the knowledge repository only: give paths and ids
as the repository has them, without a `namespace:` prefix (record corpora are written by
their own systems, never proposed).

## Before writing

1. **Find what exists.** Search (`kiwi_search`) and read the documents you are about to
   change, through Kiwi only (never a copy of the files), so your proposal starts from
   the current text and does not duplicate a section that already exists under another
   name.
2. **Read what you will change.** Read the document whole (`kiwi_read` of its id gives
   every section; its `sections` list is the structure; an answer with `more` was cut:
   call `kiwi_read` with `more.next` to read on). For a section change you only need that
   section. To add a section to an existing document, rewrite the body of the section it
   should follow and append the new `## Heading {#anchor}` and its text at the end of
   that body. A body, and a whole file, must close every code block and HTML block they
   open.
3. **Decide the kind of change:** a fix inside one section; a new section in an existing
   document; a new document (decision, term, runbook, standard); or a replacement of a
   decision (a new ADR that `supersedes` the old one, which becomes `status: deprecated`).

## Writing atoms

Kiwi splits documents at headings, and each section becomes one atom, so write sections
an agent can use alone:

- One idea per section, 60-500 words. Shorter sections merge into their parent; longer
  ones are split at paragraphs.
- Give every `##` and `###` heading an explicit anchor: `## Retry policy {#retry-policy}`.
  Anchors are the stable ids others cite; never change an existing one.
- Make the **first sentence** of every section a self-contained summary: it becomes the
  section's L1 abstract, which agents rank and read first.
- Refer to other documents by id in the text ("as ADR-005 decides") or with relative
  links (`[ADR-005](../adr/adr-005-idempotency-keys.md)`); both become graph edges. A
  link to a missing file is a lint error.

New documents start with frontmatter (the `kiwi-author` skill lists every key):

```yaml
---
id: ADR-009
type: adr                   # vision | prd | rfc | adr | runbook | standard | glossary
status: draft               # draft | review | approved | deprecated
owner: "@team-platform"
review_by: 2027-06-01
summary: One sentence that says what the document decides or requires.
supersedes: [ADR-003]
---
```

A document an agent proposes is `status: draft` unless the user says it is already
agreed. Always set `summary` and `review_by`, and `owner` unless `KIWIOWNERS` gives the
directory one (`kiwi_read` shows a document's owner).

## Common changes

- **Record a decision.** A new ADR with `Context {#context}`, `Decision {#decision}`,
  `Consequences {#consequences}` and, optionally, `Alternatives considered
  {#alternatives}`.
- **Replace a decision.** A new ADR with `supersedes: [ADR-003]` and, in the same
  proposal, `{"path": "adr/adr-003-sync-capture.md", "set": {"status": "deprecated"}}`.
  Do not delete the old ADR: agents are redirected to the new one and `kiwi_trace` keeps
  the history.
- **Amend a decision.** The new ADR declares `amends: [ADR-004]` and the same proposal
  sets `{"amended_by": ["ADR-010"]}` on ADR-004; one side without the other is a lint
  warning.
- **Record a rule.** A rule that stays in force (a quality bar, a design system, a
  security guarantee) is a `type: standard` document, one section per rule, naming the
  decisions it rests on with `decided_by`. To change a rule, rewrite its section.
- **Add a glossary term.** Add `## Term {#term}` to the glossary with a first line
  `Aliases: alias one, alias two` and a 2-4 sentence definition. A term or alias defined
  twice is a lint error.
- **Fill a knowledge gap.** An admin lists the questions agents found nothing for with
  `kiwi_admin` `{"action": "gaps"}`. Write the missing section where a reader would look
  for it (`kiwi_map` the area first) and quote the unanswered question in the rationale.
- **Restrict a section.** Heading attributes narrow it: `## Pricing {#pricing
  access=finance}` or `{#x label=restricted groups=exec}`. A change of access always needs
  review. Directory-wide access lives in `KIWIOWNERS`, which proposals cannot change.

## Calling kiwi_propose

```json
{
  "changes": [
    {"path": "adr/adr-009-retry-budgets.md", "content": "---\nid: ADR-009\ntype: adr\n..."},
    {"path": "adr/adr-003-sync-capture.md", "set": {"status": "deprecated"}},
    {"section": "rfcs/rfc-010-checkout-saga#timeouts", "content": "Each step has a 2-second timeout..."}
  ],
  "rationale": "Agents asked three times how retries are bounded. This records the decision from the platform review.",
  "title": "docs(adr): ADR-009 retry budgets"
}
```

- Paths are relative to the corpus root and end in `.md`; `.kiwi/`, `KIWIOWNERS` and the
  root `README.md` cannot be proposed.
- `set` values are JSON (`{"tags": ["payments"]}`); `null` removes a key. The frontmatter is
  written again as YAML, so comments inside it are not kept.
- The rationale is what reviewers read: what changed, why, and where the facts come from
  (a meeting, an incident, a question nobody could answer).

## After proposing

The answer is `proposal` (`link`, `number`, `branch`, `base`, `title`, `files`, `merge`,
`owner_review`) and `lint`.

- Give the user the `link`, and say whether they may merge it themselves
  (`merge: "direct"`) or a reviewer must approve it (`merge: "review"`). With
  `owner_review: true` the pull request is a draft labelled `kiwi:owner-review`: an owner
  must look at it, and you cannot be told why.
- Fix every `lint` finding of severity `error` (a broken link or reference, a duplicate
  term) with a new proposal; mention warnings.
- Do not tell the user the knowledge base changed: it changes once the pull request
  merges and Kiwi builds the new commit.
- If `kiwi_propose` fails with a timeout or a network error, do not call it again at once:
  each call opens its own branch and pull request. Ask the user to look for the pull request
  first.
