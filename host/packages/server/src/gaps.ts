import { gapKey, type GapInput, type GapKind, type JsonValue } from "@kiwi/ports";
import type { CallOutcome, CallContext } from "./mcp/calls.js";
import type { CallScope } from "./orchestration.js";

/**
 * Knowledge gaps: the queries nothing answered (a ranked search whose words matched
 * nothing: no result, or only results of the dense tier, the graph or the filters) or answered
 * poorly (a `missing` or `wrong` verdict of `kiwi_feedback`), one per folded query, with
 * how often each fell short. A query tells what its asker was reading, so each gap keeps
 * the union of its askers' views, and `kiwi_admin gaps` shows a gap only to an admin who
 * may read every class of it; the others are counted as withheld.
 */

/** Gaps a page of `kiwi_admin gaps` holds when the call names no limit. */
export const GAPS_PAGE = 50;
/** Gaps read from the coordinator per round, and rounds per call. */
const GAPS_READ = 200;
const GAPS_ROUNDS = 10;

/** The tiers that match a query's own words, ids or terms. */
const TEXT_TIERS: readonly string[] = Object.freeze(["exact", "term", "bm25", "scoped"]);

function field(value: JsonValue | undefined, key: string): JsonValue | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, JsonValue>>)[key]
    : undefined;
}

/**
 * Whether a ranked search found nothing for its words: no result at all, or only results
 * the dense tier, the graph or the filters brought, none matching a word, id or term.
 */
export function matchedNothing(answer: JsonValue): boolean {
  const results = field(answer, "results");
  if (!Array.isArray(results)) {
    return false;
  }
  return (results as readonly JsonValue[]).every((result) => {
    const why = field(result, "why");
    return (
      !Array.isArray(why) ||
      !(why as readonly JsonValue[]).some(
        (tier) => typeof tier === "string" && TEXT_TIERS.includes(tier),
      )
    );
  });
}

/** Records the queries of a call as gaps of `kind`, under the caller's view. */
export async function recordGaps(
  context: CallContext,
  scope: CallScope,
  kind: GapKind,
  queries: readonly string[],
): Promise<void> {
  const classes = await context.runtime.deps.components.query.viewClasses(scope);
  const entries: GapInput[] = [];
  queries.forEach((query, index) => {
    const key = gapKey(query);
    if (key !== "") {
      entries.push({
        id: queries.length === 1 ? scope.call : `${scope.call}:${index}`,
        key,
        query,
        kind,
        classes,
        snapshot: scope.snapshot.pointer.commit,
      });
    }
  });
  if (entries.length > 0) {
    await context.runtime.coordinator.addGaps(entries);
  }
}

/** `kiwi_admin gaps`: a page of the gaps the admin may read, the first seen first. */
export async function gapsPage(
  context: CallContext,
  scope: CallScope,
  after: number,
  limit: number,
): Promise<CallOutcome> {
  const readable = new Set(await context.runtime.deps.components.query.viewClasses(scope));
  const gaps: JsonValue[] = [];
  let withheld = 0;
  let cursor = after;
  for (let round = 0; round < GAPS_ROUNDS; round += 1) {
    const page = await context.runtime.coordinator.listGaps(cursor, GAPS_READ);
    for (const gap of page) {
      cursor = gap.seq;
      if (!gap.classes.every((id) => readable.has(id))) {
        withheld += 1;
        continue;
      }
      gaps.push({
        query: gap.query,
        missing: gap.counts.missing,
        wrong: gap.counts.wrong,
        no_results: gap.counts.no_results,
        first_at: new Date(gap.firstAt).toISOString(),
        last_at: new Date(gap.lastAt).toISOString(),
        snapshot: gap.snapshot,
      });
      if (gaps.length === limit) {
        return { answer: { gaps, withheld, next: gap.seq } };
      }
    }
    if (page.length < GAPS_READ) {
      return { answer: { gaps, withheld, next: null } };
    }
  }
  return { answer: { gaps, withheld, next: cursor } };
}
