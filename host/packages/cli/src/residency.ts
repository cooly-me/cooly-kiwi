import { parseJsonc } from "./jsonc.js";

/** The jurisdictions Durable Objects and Workflows accept, and the ones R2 buckets accept. */
const JURISDICTIONS = Object.freeze(["eu", "us", "fedramp"]);
const R2_JURISDICTIONS = Object.freeze(["eu", "fedramp"]);

interface Binding {
  readonly binding?: unknown;
  readonly jurisdiction?: unknown;
}

function list(value: unknown): Binding[] {
  return Array.isArray(value) ? (value as Binding[]) : [];
}

/**
 * What keeps a Worker configuration's data out of the jurisdiction it names: the Durable
 * Objects follow `KIWI_JURISDICTION`, and the R2 bucket and the Workflow must be created in
 * the same one (their bindings' `jurisdiction`). Empty when it is consistent, or names none.
 */
export function residencyProblems(configText: string): string[] {
  const config = parseJsonc(configText) as {
    vars?: Record<string, unknown>;
    r2_buckets?: unknown;
    workflows?: unknown;
  };
  const named = config.vars?.KIWI_JURISDICTION;
  const jurisdiction = typeof named === "string" && named !== "" ? named : null;
  const blobs = list(config.r2_buckets).find((entry) => entry.binding === "KIWI_BLOBS");
  const jobs = list(config.workflows).find((entry) => entry.binding === "KIWI_JOBS");
  const problems: string[] = [];
  if (jurisdiction === null) {
    for (const [name, entry] of [
      ["KIWI_BLOBS", blobs],
      ["KIWI_JOBS", jobs],
    ] as const) {
      if (entry?.jurisdiction !== undefined) {
        problems.push(
          `${name} names the jurisdiction ${String(entry.jurisdiction)} but KIWI_JURISDICTION is empty`,
        );
      }
    }
    return problems;
  }
  if (!JURISDICTIONS.includes(jurisdiction)) {
    return [`KIWI_JURISDICTION is ${jurisdiction}; use eu, us or fedramp`];
  }
  if (!R2_JURISDICTIONS.includes(jurisdiction)) {
    problems.push(`R2 has no ${jurisdiction} jurisdiction: the blobs cannot be kept there`);
  } else if (blobs?.jurisdiction !== jurisdiction) {
    problems.push(
      `the KIWI_BLOBS bucket must be created in ${jurisdiction} and named with "jurisdiction": "${jurisdiction}"`,
    );
  }
  if (jobs?.jurisdiction !== jurisdiction) {
    problems.push(`the KIWI_JOBS Workflow needs "jurisdiction": "${jurisdiction}"`);
  }
  return problems;
}
