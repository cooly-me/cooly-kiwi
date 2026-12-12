# Access reference

## KIWIOWNERS

```text
# pattern          declarations
*                  label=internal  owner=@team-docs
vision.md          label=public
finance/**         label=confidential groups=finance  owner=cfo@example.com
legal/             access=legal
product/           owner=@team-product
```

- Patterns are globs on the path relative to the corpus root, matched ignoring case.
  As in CODEOWNERS, a slash at the start or in the middle anchors a pattern to the
  root (`/hr`, `finance/**`, `docs/hr`); otherwise it matches at any depth. A name also
  covers everything under a directory of that name (`hr` covers `hr/plan.md`), and a
  trailing `/` means only a directory (`hr/` covers `hr/plan.md` and
  `teams/hr/plan.md`, not a file named `hr`). The last match wins.
- `label=<label>` sets the label; `groups=<a,b>` limits it to members of those groups;
  `access=<a,b>` is shorthand for `label=confidential groups=<a,b>`.
- `owner=<owner>` names the default owner of every document the line covers: one
  team or person (`@team-product`, `cfo@example.com`), like frontmatter `owner:`; a
  comma list is an error. A document's frontmatter `owner:` replaces it. The default
  is what `kiwi_read` shows, what the `owner` filter matches, the owner a stub names
  and what silences the `missing-owner` warning.
- A line declares access, an owner, or both. Each resolves on its own, from the last
  matching line that declares it: `product/ owner=@team-product` keeps the access an
  earlier line gave `product/`, and an access-only line keeps the owner an earlier
  line gave. An owner is never access; it changes no reader's permissions.
- Any other key, or a key given twice, is an error.

## Heading attributes

`## Pricing {#pricing access=finance}` or `## Plan {#plan label=restricted groups=exec}`.
Values cannot contain spaces. A section's access *adds* to its document's: a reader
needs permission for the document and for every narrowing above the section, so a
section can be more restricted than its document, never less. This keeps breadcrumbs
safe: whoever sees a section may see the headings above it.

## The policy

`.kiwi/policy.cedar` is a Cedar policy, validated in strict mode against Kiwi's schema
when a snapshot is built; one that names any other attribute, action or entity type is
refused, so a condition can never fail open:

```cedar
namespace Kiwi {
  entity Group;
  entity User in [Group] { groups: Set<String>, kind: String };
  entity Content { label: String, groups: Set<String> };
  action read, propose, merge appliesTo {
    principal: [User],
    resource: [Content],
    context: { client: String, channel: String }
  };
}
```

- Kiwi asks for each declaration of a section's access chain: may `Kiwi::User::"<id>"` do
  `read` (or `propose`, `merge`) on a `Kiwi::Content` with that `label` and `groups`? A
  section is readable only when every declaration of its chain is.
- The principal is a member of `Kiwi::Group::"<group>"` for each of its groups, and has
  `kind`: `person`, `agent`, or `unknown` for an id `principals.yaml` does not list.
- `context.client` is the client's id (its CIMD URL or registered id); `context.channel`
  is `oauth` (a person's sign-in), `token` (a Kiwi token) or `stdio` (a local session,
  whose user is asserted by whoever started it, not proven).
- `propose` decides who may propose a change to a section; `merge` who may merge it
  without review.
- The embedder and reranker are asked about as `Kiwi::User::"plugin:embedder"` and
  `"plugin:reranker"` with `context.client == "plugin"` and `context.channel` `network`
  (or `local` for one on the same machine). Only what they may read is sent to them;
  the rest is searched lexically.

Example:

```cedar
permit (principal, action == Kiwi::Action::"read", resource)
when { resource.label == "public" };

permit (principal in Kiwi::Group::"staff", action == Kiwi::Action::"read", resource)
when { resource.label == "internal" &&
       (resource.groups.isEmpty() || principal.groups.containsAny(resource.groups)) };

permit (principal, action == Kiwi::Action::"read", resource)
when { resource.label == "confidential" && principal.groups.containsAny(resource.groups) };

permit (principal in Kiwi::Group::"exec", action == Kiwi::Action::"read", resource)
when { resource.label == "restricted" && context.channel == "oauth" };

permit (principal in Kiwi::Group::"staff", action == Kiwi::Action::"propose", resource);

permit (principal, action == Kiwi::Action::"read", resource)
when { context.client == "plugin" && context.channel == "network" &&
       resource.label == "public" };
```

## Tests

`.kiwi/policy.tests.yaml` holds cases that `kiwi policy test` and `kiwi check` run:

```yaml
tests:
  - { name: anyone reads public, principal: carl, label: public, expect: allow }
  - { name: exec reads restricted after signing in, principal: erin, channel: oauth,
      label: restricted, groups: [exec], expect: allow }
  - { name: untrusted clients read public only, principal: erin, client: untrusted-bot,
      label: internal, expect: deny }
```

Each case names `name`, `principal`, `label` and `expect` (`allow` or `deny`), and optionally
`groups`, `client` (its grant in `principals.yaml` then applies too), `channel` (default
`stdio`) and `action` (`read`, `propose` or `merge`; default `read`). A case whose principal
is `plugin:embedder` or `plugin:reranker` asks what that model may be sent, on the channel
`network` or `local`:

```yaml
  - { name: the embedder is sent public content, principal: "plugin:embedder",
      channel: network, label: public, expect: allow }
```

## Principals, clients and grants

```yaml
principals:
  - id: alice
    groups: [eng, staff]
    sso: true                 # may sign in
    github: 583231            # GitHub's numeric user id, or:
    emails: [alice@acme.test] # verified e-mails
  - id: release-bot
    kind: agent               # holds an agent token an admin issues; never signs in
    owner: alice              # the person answerable for it (required)
    groups: [eng]
clients:                      # the only clients that sign anyone in
  - id: https://claude.ai/oauth/claude-code-client-metadata
    admin: true               # may carry kiwi:admin for an admin
  - id: summarizer
    labels: [public, internal]  # the most this client reads for anyone
default_client:
  labels: []                  # a credential naming no listed client
admins: [alice]
```

What a caller reads is the intersection of what the policy permits the principal, the
labels its client's grant covers (no `labels`: no limit), and the `kiwi:label:<label>`
scopes of its token. An agent never sees more than its grant, and a person's agent never
more than the person.
