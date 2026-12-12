import type { LintFinding } from "@kiwi/engine";
import {
  NonRetryableError,
  sha256Hex,
  type JobContext,
  type JobDefinition,
  type JsonValue,
} from "@kiwi/ports";
import { z } from "zod";
import { BLOB_LAYOUT } from "../snapshots.js";
import { BlockCache } from "./blocks.js";
import { compiledDocs, readTree } from "./build-job.js";
import { JOB_KINDS, type BuildContext } from "./deps.js";
import type { CheckAnnotation, CheckRun } from "./forge.js";
import { manifestBytes, readJson, stepJson, writeJson } from "./publish.js";
import { checkGovernance } from "./records.js";

/**
 * PR checks: a pull request into the served branch is checked as the corpus it would make,
 * its head merged with the base (GitHub's test merge commit) against the served manifest:
 * full-corpus lint, key checks and `kiwi policy test`, posted as the `kiwi` check run on its
 * head. A check is keyed by `(head tree, base manifest)`, so the same pair is checked once;
 * every build that moves the base checks the open pull requests again.
 */

const checkInput = z.object({
  pull: z.number().int().positive(),
  closed: z.boolean().optional(),
});

/** A check's outcome, stored under its key and posted as a check run. */
export interface CheckResult {
  readonly conclusion: "success" | "failure";
  readonly title: string;
  readonly summary: string;
  readonly annotations: readonly CheckAnnotation[];
}

/** An open pull request's latest check: GC keeps its base manifest. */
export interface OpenCheck {
  readonly pull: number;
  readonly head: string;
  readonly base: string | null;
}

/** GitHub is still computing the test merge: the step is retried. */
class MergePending extends Error {
  override readonly name = "MergePending";
}

function annotation(
  finding: LintFinding,
  level: CheckAnnotation["annotation_level"],
  line: number,
): CheckAnnotation {
  return {
    path: `${finding.subject}.md`,
    start_line: line,
    end_line: line,
    annotation_level: level,
    title: finding.rule,
    message: finding.message,
  };
}

/** Checks the corpus of a tree against the served manifest. */
async function check(
  context: BuildContext,
  commit: string,
  base: string | null,
): Promise<CheckResult> {
  const { engine, blobs } = context.deps;
  const { tree, governance } = await readTree(context, commit);
  const failures: string[] = [];
  const annotations: CheckAnnotation[] = [];
  try {
    checkGovernance(engine, governance, context.corpus);
  } catch (error) {
    return {
      conclusion: "failure",
      title: "Invalid governance",
      summary: error instanceof Error ? error.message : String(error),
      annotations: [],
    };
  }
  try {
    for (const result of engine.build.policyTests(governance)) {
      if (!result.passed) {
        failures.push(
          `policy test "${result.name}": expected ${result.expected}, got ${result.actual}`,
        );
        annotations.push({
          path: ".kiwi/policy.tests.yaml",
          start_line: 1,
          end_line: 1,
          annotation_level: "failure",
          title: "policy test",
          message: `${result.name}: expected ${result.expected}, got ${result.actual}`,
        });
      }
    }
  } catch (error) {
    failures.push(`policy tests: ${error instanceof Error ? error.message : String(error)}`);
  }
  const previous = base === null ? null : await manifestBytes(context, base);
  const plan = engine.build.plan(previous, { tree, governance, embedder: context.embedderSpec() });
  const kiwiToml = governance[".kiwi/kiwi.toml"] ?? null;
  const forge = await context.forge();
  const compilable = [];
  for (const entry of plan.compile) {
    const key = BLOB_LAYOUT.compiled(entry.key);
    if ((await blobs.head(key)) === null) {
      try {
        const doc = engine.build.compile(
          entry.path,
          await forge.blob(entry.blob),
          entry.defaults,
          kiwiToml,
        );
        await blobs.put(key, doc, { ifAbsent: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${entry.path}: ${message}`);
        annotations.push({
          path: entry.path,
          start_line: 1,
          end_line: 1,
          annotation_level: "failure",
          title: "does not compile",
          message,
        });
        continue;
      }
    }
    compilable.push(entry);
  }
  if (compilable.length < plan.compile.length) {
    return {
      conclusion: "failure",
      title: "Documents do not compile",
      summary: failures.join("\n"),
      annotations,
    };
  }
  const docs = await compiledDocs(context, plan.compile);
  const cache = new BlockCache(blobs);
  const out = await cache.run((read) =>
    engine.build.assemble(
      {
        source: "git",
        commit,
        asOf: context.today(),
        full: plan.full,
        governance,
        files: plan.files,
        docs: plan.compile.map((entry) => ({ blob: entry.blob, key: entry.key })),
        removed: plan.removed,
        recordPrefixes: null,
        embedder: context.embedderSpec(),
      },
      previous,
      docs,
      new Uint8Array(),
      read,
    ),
  );
  for (const conflict of out.keyConflicts) {
    failures.push(`duplicate id: ${conflict}`);
  }
  for (const file of out.conflictFiles) {
    annotations.push({
      path: file,
      start_line: 1,
      end_line: 1,
      annotation_level: "failure",
      title: "duplicate id",
      message: "an id here is already used by another document",
    });
  }
  const findings =
    out.manifest === null ? [] : engine.build.manifestInfo(out.manifest).lint.findings;
  const added = new Set(out.lintAdded.map((f) => JSON.stringify(f)));
  const newErrors = out.lintAdded.filter((f) => f.severity === "error");
  for (const finding of newErrors) {
    failures.push(`${finding.subject}: ${finding.rule}: ${finding.message}`);
  }
  // Each finding is annotated at its atom's heading, read from the checked snapshot.
  if (out.segment !== null && out.segmentId !== null) {
    cache.preload(out.segmentId, out.segment);
  }
  const manifest = out.manifest;
  const lines =
    manifest === null
      ? {}
      : await cache.run((read) =>
          engine.build.atomLines(
            manifest,
            findings.map((f) => f.id),
            read,
          ),
        );
  for (const finding of findings) {
    const isNew = added.has(JSON.stringify(finding));
    annotations.push(
      annotation(
        finding,
        isNew && finding.severity === "error" ? "failure" : isNew ? "warning" : "notice",
        Math.max(1, lines[finding.id] ?? 1),
      ),
    );
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  const summary = [
    `${plan.compile.length} documents compiled, ${plan.reuse} unchanged, ${plan.removed.length} removed.`,
    `Lint: ${errors} errors, ${findings.length - errors} warnings (${out.lintAdded.length} new).`,
    ...failures,
  ].join("\n");
  return failures.length === 0
    ? { conclusion: "success", title: "The corpus builds", summary, annotations }
    : {
        conclusion: "failure",
        title: `${failures.length} problem${failures.length === 1 ? "" : "s"}`,
        summary,
        annotations,
      };
}

async function runCheck(context: BuildContext, input: JsonValue, job: JobContext): Promise<string> {
  const parsed = checkInput.safeParse(input);
  if (!parsed.success) {
    throw new NonRetryableError("a check's input is {pull, closed?}");
  }
  const { pull: number } = parsed.data;
  const openKey = BLOB_LAYOUT.openCheck(context.corpus, number);
  return job.step(
    "check",
    async () => {
      const forge = await context.forge();
      const pull = await forge.pull(number);
      if (parsed.data.closed === true || pull.state === "closed") {
        await context.deps.blobs.delete([openKey]);
        return "closed";
      }
      if (pull.base !== context.branch) {
        return "other base";
      }
      const head = await context.coordinatorOf(context.corpus).head();
      const base = head?.manifest ?? null;
      const open: OpenCheck = { pull: number, head: pull.head, base };
      await writeJson(context, openKey, open);
      let result: CheckResult;
      if (pull.mergeCommit === null) {
        if (pull.mergeable === false) {
          result = {
            conclusion: "failure",
            title: "The pull request does not merge",
            summary: `It conflicts with ${context.branch}; resolve the conflict to check it.`,
            annotations: [],
          };
        } else {
          throw new MergePending("GitHub is still computing the test merge");
        }
      } else {
        const tree = (await forge.commit(pull.mergeCommit)).tree;
        const key = BLOB_LAYOUT.checkResult(context.corpus, sha256Hex(`${tree}\n${base ?? ""}`));
        const known = await context.deps.blobs.head(key);
        if (known === null) {
          result = await check(context, pull.mergeCommit, base);
          await writeJson(context, key, result);
        } else {
          result = await readJson<CheckResult>(context, key);
        }
      }
      const run: CheckRun = {
        headSha: pull.head,
        conclusion: result.conclusion,
        title: result.title,
        summary: result.summary,
        annotations: result.annotations,
      };
      await forge.createCheckRun(run);
      return stepJson({ conclusion: result.conclusion, base });
    },
    { retries: { limit: 10, delayMs: 3_000, backoff: "exponential" } },
  );
}

export function checkJob(context: BuildContext): JobDefinition {
  return { kind: JOB_KINDS.check, run: (input, job) => runCheck(context, input, job) };
}
