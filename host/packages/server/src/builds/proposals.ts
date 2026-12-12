import { fromUtf8, sha256Hex, utf8 } from "@kiwi/ports";
import { NotedFailure, ToolRefusal } from "../mcp/calls.js";
import type { ProposeArgs } from "../mcp/schemas.js";
import type { CallScope, ProposalService, Proposer, ToolAnswer } from "../orchestration.js";
import { BlockCache } from "./blocks.js";
import type { BuildContext } from "./deps.js";
import type { ForgeClient, PullRequest } from "./forge.js";

/**
 * `kiwi_propose`: a change decided on the caller's view by the engine (permissions per
 * access chain, lint on what the caller can see, hidden sections put back), then written
 * through GitHub's Git Data API (blobs, a tree on the base's, a commit, a branch) and opened
 * as a pull request into the served branch. Nothing is ever written to that branch.
 *
 * - The commit's diff is checked against the planned files before the branch exists: a
 *   diff that differs fails the proposal (fail closed).
 * - A retry of the same call finds the branch and pull request it opened (looked up before
 *   anything is created again).
 * - A change that conflicts with content the caller cannot see opens as a draft labelled
 *   `kiwi:owner-review`, and the owners of the files in conflict are requested one by one;
 *   the pull request says so and nothing more.
 * - The commit carries a `Proposed-by:` trailer naming the principal.
 */

export const OWNER_REVIEW_LABEL = "kiwi:owner-review";

/** What a pull request needing an owner's review says, and all it says. */
export const OWNER_REVIEW_NOTICE =
  "Kiwi: an owner must review this proposal. Put together with content its author cannot " +
  "see, the change conflicts; Kiwi's audit log has the details.";

/** A Git ref component from a principal id. */
function refPart(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "")
      .slice(0, 40) || "principal"
  );
}

/**
 * The changes with their section ids as the knowledge repository names them. A federated
 * answer qualifies every id with its corpus's namespace (`acme:guide/a#b`): the
 * repository's own prefix is dropped, and a record corpus's section is refused, since
 * records are written through the ingest API and never proposed.
 */
export function repositoryChanges(
  changes: ProposeArgs["changes"],
  namespace: string,
  records: readonly string[],
): ProposeArgs["changes"] {
  return changes.map((change) => {
    if (change.section === undefined) {
      return change;
    }
    const colon = change.section.indexOf(":");
    const prefix = colon < 0 ? null : change.section.slice(0, colon);
    if (prefix !== null && records.includes(prefix)) {
      throw new ToolRefusal(
        "not_proposable",
        `${change.section} is a record of the ${prefix} corpus: records are written through ` +
          "the ingest API, and proposals change the knowledge repository only.",
      );
    }
    return prefix === namespace ? { ...change, section: change.section.slice(colon + 1) } : change;
  });
}

function titleOf(args: ProposeArgs): string {
  if (args.title !== undefined) {
    return args.title;
  }
  const first = args.changes[0];
  const target = first?.section ?? first?.path ?? "the knowledge base";
  return `Update ${target}${args.changes.length > 1 ? ` and ${args.changes.length - 1} more` : ""}`;
}

export class ForgeProposals implements ProposalService {
  readonly #context: BuildContext;

  constructor(context: BuildContext) {
    this.#context = context;
  }

  async propose(scope: CallScope, proposer: Proposer, input: ProposeArgs): Promise<ToolAnswer> {
    const { engine, blobs } = this.#context.deps;
    const manifest = await scope.snapshot.manifest();
    const records = (await scope.corpora())
      .slice(1)
      .map((corpus) => corpus.namespace)
      .filter((name): name is string => name !== null);
    const changes = repositoryChanges(input.changes, scope.snapshot.governance.namespace, records);
    const args = { ...input, changes };
    const request = { identity: proposer.identity, changes };
    const cache = new BlockCache(blobs);
    const targets = await cache.run((read) => engine.build.proposeTargets(manifest, request, read));
    const forge = await this.#context.forge();
    const files: Record<string, string> = {};
    for (const target of targets) {
      files[target.file] = fromUtf8(await forge.blob(target.blob));
    }
    const outcome = await cache.run((read) =>
      engine.build.propose(manifest, { ...request, files }, read),
    );
    if (outcome.status === "refused") {
      throw new ToolRefusal("refused", outcome.message);
    }
    if (outcome.status === "failed") {
      // The cause may concern content the caller cannot see: it goes to the audit note only.
      throw new NotedFailure(`the proposal could not be prepared: ${outcome.message}`);
    }
    const base = scope.snapshot.pointer.commit;
    const branch = `kiwi/${refPart(proposer.principal)}/${scope.call.slice(0, 16)}`;
    const title = titleOf(args);
    const changed = outcome.changes.map((change) => change.path);
    const pull =
      (await forge.pullFrom(branch)) ??
      (await this.#open(forge, {
        base,
        branch,
        title,
        proposer,
        args,
        changes: outcome.changes,
        ownerReview: outcome.ownerReview,
        merge: outcome.merge,
        lint: outcome.lint.length,
      }));
    const unapplied: string[] = [];
    if (outcome.ownerReview) {
      try {
        await forge.addLabels(pull.number, [OWNER_REVIEW_LABEL]);
      } catch {
        unapplied.push(`label ${OWNER_REVIEW_LABEL}`);
      }
      for (const owner of outcome.reviewOwners) {
        const reviewer = owner.replace(/^@/, "");
        if (reviewer.includes("@") || !(await forge.requestReviewer(pull.number, reviewer))) {
          unapplied.push(`review by ${owner}`);
        }
      }
    }
    await this.#context.emit("kiwi.proposal.opened", {
      pull: pull.number,
      link: pull.htmlUrl,
      branch,
      base,
      principal: proposer.principal,
      files: changed,
      merge: outcome.merge,
      owner_review: outcome.ownerReview,
      notes: outcome.notes.length,
      unapplied: unapplied.length,
      call: scope.call,
    });
    return {
      answer: {
        proposal: {
          link: pull.htmlUrl,
          number: pull.number,
          branch,
          base,
          title,
          merge: outcome.merge,
          owner_review: outcome.ownerReview,
          files: changed,
        },
        lint: outcome.lint.map((finding) => ({
          severity: finding.severity,
          rule: finding.rule,
          id: finding.id,
          message: finding.message,
        })),
      },
      ...(outcome.notes.length + unapplied.length === 0
        ? {}
        : {
            note: [...outcome.notes, ...unapplied.map((what) => `not applied: ${what}`)].join("\n"),
          }),
      facts: {
        ids: [],
        docs: changed.map((path) => path.replace(/\.md$/, "")),
        results: changed.length,
        blocked: 0,
        degraded: false,
        budget: null,
        tokens: 0,
      },
    };
  }

  async #open(
    forge: ForgeClient,
    plan: {
      readonly base: string;
      readonly branch: string;
      readonly title: string;
      readonly proposer: Proposer;
      readonly args: ProposeArgs;
      readonly changes: readonly { readonly path: string; readonly content: string | null }[];
      readonly ownerReview: boolean;
      readonly merge: "direct" | "review";
      readonly lint: number;
    },
  ): Promise<PullRequest> {
    const baseTree = (await forge.commit(plan.base)).tree;
    const entries: { path: string; sha: string | null }[] = [];
    for (const change of plan.changes) {
      entries.push({
        path: change.path,
        sha: change.content === null ? null : await forge.createBlob(utf8(change.content)),
      });
    }
    const tree = await forge.createTree(baseTree, entries);
    const who = plan.proposer.name ?? plan.proposer.principal;
    const message = [
      plan.title,
      "",
      plan.args.rationale,
      "",
      `Proposed-by: ${who} <${plan.proposer.principal}>`,
    ].join("\n");
    const commit = await forge.createCommit(message, tree, [plan.base]);
    // Fail closed: the commit changes the planned files and nothing else.
    const diff = await forge.compare(plan.base, commit);
    const expected = [...new Set(plan.changes.map((c) => c.path))].sort();
    const actual = [...new Set(diff.files)].sort();
    const unexpected = actual.filter((path) => !expected.includes(path));
    if (unexpected.length > 0 || actual.length === 0) {
      throw new NotedFailure(
        `the commit's diff (${actual.join(", ")}) is not the proposal's (${expected.join(", ")})`,
      );
    }
    if (!(await forge.createBranch(plan.branch, commit))) {
      // A retry of the same call: the branch exists, and so may its pull request.
      const existing = await forge.pullFrom(plan.branch);
      if (existing !== null) {
        return existing;
      }
      const head = await forge.branch(plan.branch);
      if (head === null || (await forge.commit(head)).tree !== tree) {
        throw new NotedFailure(`the branch ${plan.branch} exists with other content`);
      }
    }
    const body = [
      plan.args.rationale,
      "",
      `Proposed by ${who} through Kiwi. Files: ${plan.changes.map((c) => `\`${c.path}\``).join(", ")}.`,
      plan.merge === "direct"
        ? "Its author may merge it without review."
        : "It needs a reviewer's approval.",
      ...(plan.lint > 0 ? [`Lint found ${plan.lint} finding${plan.lint === 1 ? "" : "s"}.`] : []),
      ...(plan.ownerReview ? ["", OWNER_REVIEW_NOTICE] : []),
      "",
      `<!-- kiwi-proposal ${sha256Hex(plan.branch).slice(0, 16)} -->`,
    ].join("\n");
    return forge.createPull({
      title: plan.title,
      head: plan.branch,
      base: this.#context.branch,
      body,
      draft: plan.ownerReview,
    });
  }
}
