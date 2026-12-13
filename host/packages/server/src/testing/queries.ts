import {
  CryptoRandom,
  fromUtf8,
  mintToken,
  sha256Hex,
  utf8,
  type RerankResult,
  type Reranker,
} from "@kiwi/ports";
import { describe, expect, it } from "vitest";
import { MEMTABLE_SHARD } from "../builds/ingest.js";
import { compileStamp } from "../builds/records.js";
import { clientStamp } from "../identity/caller.js";
import { SCOPES } from "../identity/scopes.js";
import { readSchema, searchSchema } from "../mcp/schemas.js";
import { BLOB_LAYOUT } from "../snapshots.js";
import { AUDIT_SHARD } from "../telemetry/audit.js";
import {
  BUILD_DOCS,
  FakeEmbedder,
  flushed,
  governanceOf,
  head,
  ingest,
  manifestInfo,
  push,
  tickets,
  type BuildHarness,
} from "./builds.js";
import { rpc } from "./suite.js";

/**
 * The read tools end to end on an adapter, over the real engine: a pushed commit is built,
 * activated on the shards and answered over MCP for several principals, each of whom sees
 * nothing of what the policy hides from them, through any tool. A record corpus is read with
 * its repository in one call, its records before they are flushed; a call that meets a
 * publish runs again on the new snapshot; cursors are sealed to their caller; an embedder
 * that fails degrades the answer to lexical search, which the audit says.
 */
export interface QueryHarness extends BuildHarness {
  readonly origin: string;
  /** The deployment's reranker (`plugin:reranker`). */
  readonly reranker: FakeReranker;
  /** A request to the deployment, served over the harness's real components. */
  fetch(request: Request): Promise<Response>;
  /**
   * Deploys the deployment again over the same storage with `embedder` (`null`: none), as a
   * change of `KIWI_EMBEDDER` does: its jobs, its reconcile tick and its queries use it from
   * then on, and `embedder` is it (or stays the last one, without).
   */
  redeploy(embedder: FakeEmbedder | null): Promise<void>;
}

/** A reranker for tests: scores by length, and remembers every passage it was sent. */
export class FakeReranker implements Reranker {
  readonly model = "fake-rerank";
  readonly passages: string[] = [];

  async rerank(_query: string, documents: readonly string[]): Promise<RerankResult> {
    this.passages.push(...documents);
    return { status: "ok", scores: documents.map((d) => d.length) };
  }
}

/** A document long enough that a small budget cuts it. */
function longGuide(): string {
  return `---\nid: L-1\nsummary: A long guide.\n---\n# Long\n\n${Array.from(
    { length: 12 },
    (_, i) =>
      `## Part ${i + 1}\n\n${`Step ${i + 1} of the long procedure explains the rollout. `.repeat(12)}\n`,
  ).join("\n")}`;
}

/** What `bob` (staff, not finance) must never read, by any tool. */
const HIDDEN = Object.freeze(["Secret numbers", "Only finance reads this", "S-1", "secret/s"]);

async function token(
  harness: QueryHarness,
  principal: string,
  labels: readonly string[] = [],
  extra: readonly string[] = [],
): Promise<string> {
  const minted = mintToken(new CryptoRandom());
  await harness.coordinator.corpus(harness.corpus).putToken({
    id: minted.id,
    secretHash: minted.secretHash,
    owner: principal,
    kind: "personal",
    scopes: [
      labels.length === 0 ? SCOPES.read : "",
      ...labels.map(SCOPES.label),
      ...extra,
      SCOPES.client(clientStamp("cli")),
    ]
      .filter((scope) => scope !== "")
      .sort(),
    expiresAt: Date.now() + 3_600_000,
  });
  return minted.token;
}

interface ToolOutcome {
  readonly isError: boolean;
  readonly text: string;
  readonly json: Record<string, unknown>;
}

async function call(
  harness: QueryHarness,
  bearer: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const answer = await rpc((r) => harness.fetch(r), harness.origin, bearer, "tools/call", {
    name,
    arguments: args,
  });
  expect(answer.status).toBe(200);
  const result = answer.result as { content?: { text?: string }[]; isError?: boolean } | undefined;
  const text = result?.content?.[0]?.text ?? answer.error?.message ?? "";
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { isError: result?.isError === true || answer.error !== undefined, text, json };
}

async function resource(
  harness: QueryHarness,
  bearer: string,
  id: string,
  rev: string,
): Promise<{ ok: boolean; text: string }> {
  const uri = `kiwi://atom/${encodeURIComponent(id)}@${rev}`;
  const answer = await rpc((r) => harness.fetch(r), harness.origin, bearer, "resources/read", {
    uri,
  });
  const contents = (answer.result?.contents ?? []) as { text?: string }[];
  return { ok: answer.error === undefined, text: contents[0]?.text ?? answer.error?.message ?? "" };
}

function ids(outcome: ToolOutcome): string[] {
  const items = (outcome.json.results ?? outcome.json.atoms ?? outcome.json.matches ?? []) as {
    id: string;
  }[];
  return items.map((item) => item.id);
}

/** The record ids of an answer, sorted. */
function ticketIds(outcome: ToolOutcome): string[] {
  return ids(outcome)
    .filter((id) => id.includes(":tickets/"))
    .sort();
}

/** The call records and events of the corpus's audit chain: archived, then still on the shard. */
async function audit(
  harness: QueryHarness,
  corpus: string = harness.corpus,
): Promise<Record<string, unknown>[]> {
  // The shard first, then the archive: a flush archives a batch before it trims it, so a
  // batch a background flush moves between the two reads is still read from the archive.
  // The archive's lines come first in the answer, which keeps the chain's order.
  const batches = await harness.shards.shard({ corpus, shard: AUDIT_SHARD }).auditBatches(0, 100);
  const kept = batches.flatMap((batch) => batch.records.map(fromUtf8));
  const lines: string[] = [];
  const prefix = BLOB_LAYOUT.archivePrefix(corpus, AUDIT_SHARD);
  let cursor: string | undefined;
  do {
    const page = await harness.blobs.list(prefix, cursor === undefined ? {} : { cursor });
    for (const entry of page.keys) {
      const bytes = await harness.blobs.get(entry.key);
      lines.push(
        ...fromUtf8(bytes ?? new Uint8Array())
          .split("\n")
          .filter(Boolean),
      );
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  lines.push(...kept);
  return [...new Set(lines)].map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Whether any result of a search was found by its dense tier. */
function dense(outcome: ToolOutcome): boolean {
  const results = (outcome.json.results ?? []) as { why?: string[] }[];
  return results.some((result) => result.why?.includes("vec") === true);
}

/** A search's results as their ids and the tiers that found each. */
function ranked(outcome: ToolOutcome): [string, string[]][] {
  const results = (outcome.json.results ?? []) as { id: string; why?: string[] }[];
  return results.map((result) => [result.id, result.why ?? []]);
}

/** The search the model switches are checked with. */
const SWITCH_SEARCH = Object.freeze({ queries: Object.freeze(["visible text", "guide"]) });

/**
 * Runs the reconcile tick after the deployment's embedder changed: it starts one backfill of
 * the served snapshot to that embedder, which publishes the served commit again; the next
 * tick starts none. Answers the new pointer.
 */
async function reconciled(harness: QueryHarness) {
  const served = await head(harness);
  const started = (await harness.orchestration.reconcile()).filter((id) =>
    id.startsWith("backfill/"),
  );
  expect(started).toHaveLength(1);
  const job = started[0] ?? "";
  expect(job.startsWith(`backfill/${harness.corpus}/${served.manifest}/`)).toBe(true);
  const outcome = await harness.settle(job);
  expect(outcome.state).toBe("succeeded");
  expect(outcome.output).toMatch(/^published /);
  const pointer = await head(harness);
  expect(pointer).toMatchObject({ commit: served.commit, generation: served.generation + 1 });
  const again = (await harness.orchestration.reconcile()).filter((id) =>
    id.startsWith("backfill/"),
  );
  expect(again).toEqual([]);
  return pointer;
}

/** Builds the fixtures with a long guide; answers the commit. */
async function built(harness: QueryHarness): Promise<string> {
  const sha = harness.github.commit("main", {
    ...governanceOf(harness),
    ...BUILD_DOCS,
    "guide/long.md": longGuide(),
  });
  expect((await push(harness, sha)).state).toBe("succeeded");
  return sha;
}

export function describeQueries(name: string, make: () => Promise<QueryHarness>): void {
  describe(`queries: ${name}`, () => {
    it("answers every read tool over MCP, and hides from each principal what it may not read", async () => {
      const harness = await make();
      const sha = await built(harness);
      const alice = await token(harness, "alice");
      const bob = await token(harness, "bob");
      // Alice through a credential scoped to `internal` reads as if she were not in finance.
      const narrow = await token(harness, "alice", ["internal"]);

      const search = { queries: ["secret numbers", "finance", "S-1", "guide"] };
      const aliceSearch = await call(harness, alice, "kiwi_search", search);
      expect(aliceSearch.isError).toBe(false);
      expect(aliceSearch.json.snapshot).toBe(sha);
      expect(ids(aliceSearch)).toContain("secret/s");
      const aliceRead = await call(harness, alice, "kiwi_read", { ids: ["S-1", "guide/a"] });
      expect(aliceRead.text).toContain("Only finance reads this");
      expect(aliceRead.text).toContain("Secret numbers");
      expect((await resource(harness, alice, "secret/s", sha)).text).toContain(
        "Only finance reads this",
      );

      for (const reader of [bob, narrow]) {
        const answers = [
          await call(harness, reader, "kiwi_search", search),
          await call(harness, reader, "kiwi_search", { literal: "Secret" }),
          await call(harness, reader, "kiwi_search", { literal: "finance", ignore_case: true }),
          await call(harness, reader, "kiwi_map", {}),
          await call(harness, reader, "kiwi_map", { scope: "secret/" }),
          await call(harness, reader, "kiwi_trace", { id: "B-1", relation: "any" }),
          await call(harness, reader, "kiwi_read", { ids: ["guide/a", "guide/b"] }),
        ];
        for (const answer of answers) {
          for (const hidden of HIDDEN) {
            expect(answer.text).not.toContain(hidden);
          }
        }
        expect(ids(answers[0] ?? { isError: true, text: "", json: {} })).not.toHaveLength(0);
        expect(answers[1]?.json.matches).toEqual([]);
        expect(answers[6]?.text).toContain("Visible text for staff");
        // Reading a hidden atom by its id says only that it is not there.
        const asked = await call(harness, reader, "kiwi_read", { ids: ["S-1"] });
        expect(asked.json.atoms).toEqual([]);
        expect(asked.json.not_found).toEqual(["S-1"]);
        for (const hidden of ["Secret numbers", "Only finance reads this"]) {
          expect(asked.text).not.toContain(hidden);
        }
        const pinned = await resource(harness, reader, "secret/s", sha);
        expect(pinned.ok).toBe(false);
        expect(pinned.text).not.toContain("Only finance");
        expect((await resource(harness, reader, "guide/b", sha)).text).toContain("See");
      }
      // Every answer is audited with the sections it returned, and only those.
      const calls = (await audit(harness)).filter((record) => record.kind === "call");
      const bobCalls = calls.filter((record) => record.principal === "bob");
      expect(bobCalls.length).toBeGreaterThan(5);
      for (const record of bobCalls) {
        expect(JSON.stringify(record.ids ?? [])).not.toContain("secret/s");
      }
    });

    it("reads a record corpus with its repository, records before their flush included", async () => {
      const harness = await make();
      await built(harness);
      const records = tickets(harness);
      const first = await ingest(harness, {
        op: "write",
        records: [
          { path: "tickets/1.md", version: 1, content: "# Ticket one\n\nThe printer jams.\n" },
        ],
      });
      expect(first).toMatchObject({ ok: true, applied: 1 });
      await flushed(harness, first);
      // A record written straight into the memtable, as ingest writes it, not flushed.
      const text = "# Ticket two\n\nThe toaster smokes on Mondays.\n";
      const governance = governanceOf(harness);
      const plan = harness.engine.build.plan(null, {
        tree: [["tickets/2.md", sha256Hex(text)]],
        governance,
      });
      const entry = plan.compile[0];
      if (entry === undefined) {
        throw new Error("the record does not compile");
      }
      const body = harness.engine.build.compile(
        "tickets/2.md",
        utf8(text),
        entry.defaults,
        governance[".kiwi/kiwi.toml"] ?? null,
      );
      const memtable = harness.shards.shard({ corpus: records, shard: MEMTABLE_SHARD });
      expect(
        await memtable.ingest([
          { op: "upsert", path: "tickets/2.md", version: 1, body, stamp: compileStamp(governance) },
        ]),
      ).toEqual({ applied: 1, ignored: 0 });

      const bob = await token(harness, "bob");
      const found = await call(harness, bob, "kiwi_search", {
        queries: ["toaster smokes", "printer jams", "visible text"],
      });
      expect(found.isError).toBe(false);
      const found_ids = ids(found);
      expect(found_ids).toContain(`${records}:tickets/2`);
      expect(found_ids).toContain(`${records}:tickets/1`);
      expect(found_ids.some((id) => id.startsWith("default:guide/"))).toBe(true);
      expect(Object.keys(found.json.snapshots as object).sort()).toEqual(
        ["default", records].sort(),
      );
      const read = await call(harness, bob, "kiwi_read", { ids: [`${records}:tickets/2`] });
      expect(read.text).toContain("The toaster smokes");
      // Restricted content stays hidden across corpora.
      expect(
        (await call(harness, bob, "kiwi_search", { queries: ["secret numbers"] })).text,
      ).not.toContain("Secret numbers");
      // The audit says what each corpus returned.
      const calls = (await audit(harness)).filter(
        (record) => record.kind === "call" && record.tool === "kiwi_search",
      );
      const parts = (calls[0]?.corpora ?? []) as { namespace: string }[];
      expect(parts.map((part) => part.namespace).sort()).toEqual(["default", records].sort());
      // The record corpus keeps the call in its own chain, with what it returned of it.
      const own = (await audit(harness, records)).filter(
        (record) => record.kind === "call" && record.call === calls[0]?.call,
      );
      expect(own).toHaveLength(1);
      expect(own[0]?.corpus).toBe(records);
      expect(own[0]?.ids).toEqual(expect.arrayContaining(["tickets/1", "tickets/2"]));
    });

    it("governs a record corpus by its repository's current policy, not its last flush's", async () => {
      const harness = await make();
      const records = tickets(harness);
      const policy = (tickets: boolean): string =>
        'permit (principal in Kiwi::Group::"staff", action, resource) when { resource.label == "internal" };\n' +
        'permit (principal, action == Kiwi::Action::"read", resource) when { context.client == "plugin" && resource.label == "internal" };\n' +
        (tickets
          ? 'permit (principal in Kiwi::Group::"staff", action, resource) when { resource.label == "tickets" };\n' +
            'permit (principal, action == Kiwi::Action::"read", resource) when { context.client == "plugin" && resource.label == "tickets" };\n'
          : "");
      const governance = (tickets: boolean): Record<string, string> => ({
        ...governanceOf(harness),
        KIWIOWNERS: "* label=internal owner=@docs\ntickets/ label=tickets\n",
        ".kiwi/policy.cedar": policy(tickets),
        ".kiwi/kiwi.toml": `[records.${records}]\nprefixes = ["tickets/"]\n[retrieval]\nrerank_top_k = 10\nrerank_margin = 1000\n`,
      });
      const docs = { "guide/b.md": BUILD_DOCS["guide/b.md"] };
      const first = harness.github.commit("main", { ...governance(true), ...docs });
      expect((await push(harness, first)).state).toBe("succeeded");
      const written = await ingest(harness, {
        op: "write",
        records: [
          { path: "tickets/1.md", version: 1, content: "# Printer\n\nThe printer jams.\n" },
        ],
      });
      expect(written).toMatchObject({ ok: true, applied: 1 });
      await flushed(harness, written);
      const bob = await token(harness, "bob");
      const asks = async (): Promise<ToolOutcome[]> => [
        await call(harness, bob, "kiwi_search", { queries: ["printer jams", "guide"] }),
        await call(harness, bob, "kiwi_search", { literal: "printer" }),
        await call(harness, bob, "kiwi_read", { ids: [`${records}:tickets/1`] }),
        await call(harness, bob, "kiwi_map", {}),
      ];
      const before = await asks();
      expect(ids(before[0] ?? { isError: true, text: "", json: {} })).toContain(
        `${records}:tickets/1`,
      );
      expect(harness.reranker.passages.join("\n")).toContain("printer");
      // The repository stops letting staff and plugins read tickets; no record is written.
      const second = harness.github.commit("main", { ...governance(false), ...docs });
      expect((await push(harness, second)).state).toBe("succeeded");
      harness.reranker.passages.length = 0;
      for (const answer of await asks()) {
        expect(answer.text).not.toContain("printer");
        expect(answer.text).not.toContain("Printer");
      }
      expect(harness.reranker.passages.join("\n")).not.toContain("printer");
    });

    it("hides records compiled under a narrower KIWIOWNERS until they are compiled again", async () => {
      const harness = await make();
      const records = tickets(harness);
      const governance = (owners: string): Record<string, string> => ({
        ...governanceOf(harness),
        KIWIOWNERS: `* label=internal owner=@docs\ntickets/ label=${owners}\n`,
      });
      const docs = { "guide/b.md": BUILD_DOCS["guide/b.md"] };
      const first = harness.github.commit("main", { ...governance("internal"), ...docs });
      expect((await push(harness, first)).state).toBe("succeeded");
      const flushedOne = await ingest(harness, {
        op: "write",
        records: [
          { path: "tickets/1.md", version: 1, content: "# One\n\nThe printer jams.\n" },
          { path: "tickets/3.md", version: 1, content: "# Three\n\nThe kettle hums.\n" },
        ],
      });
      await flushed(harness, flushedOne);
      // A second record stays in the memtable: its flush is not waited for.
      expect(
        await ingest(harness, {
          op: "write",
          records: [
            { path: "tickets/2.md", version: 1, content: "# Two\n\nThe toaster smokes.\n" },
          ],
        }),
      ).toMatchObject({ ok: true, applied: 1 });
      const bob = await token(harness, "bob");
      const alice = await token(harness, "alice");
      const words = { queries: ["printer jams", "toaster smokes"] };
      expect(ticketIds(await call(harness, bob, "kiwi_search", words))).toEqual(
        expect.arrayContaining([`${records}:tickets/1`, `${records}:tickets/2`]),
      );
      // Tickets become restricted; no record is written again.
      const second = harness.github.commit("main", { ...governance("restricted"), ...docs });
      expect((await push(harness, second)).state).toBe("succeeded");
      for (const answer of [
        await call(harness, bob, "kiwi_search", words),
        await call(harness, bob, "kiwi_search", { literal: "toaster" }),
        await call(harness, bob, "kiwi_read", {
          ids: [`${records}:tickets/1`, `${records}:tickets/2`],
        }),
      ]) {
        expect(answer.text).not.toContain("printer");
        expect(answer.text).not.toContain("toaster");
      }
      // The rewrite compiles every record again under the new KIWIOWNERS, from its source.
      const stamp = sha256Hex(
        JSON.stringify([
          governance("restricted").KIWIOWNERS,
          governance("restricted")[".kiwi/kiwi.toml"],
        ]),
      );
      expect((await harness.settle(`rewrite/${records}/${stamp}`)).state).toBe("succeeded");
      const done = (await audit(harness)).filter(
        (record) => record.kind === "event" && record.type === "kiwi.reconcile.done",
      );
      const rewrite = done
        .map((record) => record.data as { corpus?: string; batches?: number; rewritten?: number })
        .find((data) => data.corpus === records);
      // The harness compiles one record a step: every flushed record took a step of its own
      // (the second record's own flush may have run before the change).
      expect(rewrite?.batches).toBeGreaterThanOrEqual(2);
      expect(rewrite?.rewritten).toBe(rewrite?.batches);
      // Restricted now: finance reads them, staff alone does not.
      expect(ticketIds(await call(harness, alice, "kiwi_search", words))).toEqual(
        expect.arrayContaining([`${records}:tickets/1`, `${records}:tickets/2`]),
      );
      expect(
        ticketIds(await call(harness, alice, "kiwi_search", { queries: ["kettle hums"] })),
      ).toEqual([`${records}:tickets/3`]);
      expect((await call(harness, bob, "kiwi_search", words)).text).not.toContain("tickets/");
      const status = await harness.shards
        .shard({ corpus: records, shard: MEMTABLE_SHARD })
        .status();
      expect(status.memtableStale).toBe(0);
    });

    it("runs a call again on the new snapshot when a publish lands while it runs", async () => {
      const harness = await make();
      await built(harness);
      const bob = await token(harness, "bob");
      // The query's embedding waits while the next commit is built and served.
      const held = harness.embedder.hold();
      const answer = call(harness, bob, "kiwi_search", { queries: ["fresh lettuce"] });
      await held.entered;
      const next = harness.github.commit("main", {
        ...governanceOf(harness),
        ...BUILD_DOCS,
        "guide/long.md": longGuide(),
        "guide/c.md": "---\nid: C-1\nsummary: Fresh.\n---\n# C\n\nFresh lettuce arrives daily.\n",
      });
      expect((await push(harness, next)).state).toBe("succeeded");
      expect((await head(harness)).commit).toBe(next);
      held.release();
      const outcome = await answer;
      expect(outcome.isError).toBe(false);
      expect(outcome.json.snapshot).toBe(next);
      expect(ids(outcome)).toContain("guide/c");
    });

    it("seals cursors to their caller, client and snapshot", async () => {
      const harness = await make();
      await built(harness);
      const alice = await token(harness, "alice");
      const bob = await token(harness, "bob");
      const cut = await call(harness, alice, "kiwi_read", { ids: ["L-1"], budget: 50 });
      const more = cut.json.more as { next: { ids: string[]; after: string } } | undefined;
      expect(more?.next.after).toMatch(/^kc1\./);
      const next = more?.next ?? { ids: [], after: "" };
      const resumed = await call(harness, alice, "kiwi_read", { ...next, budget: 50 });
      expect(resumed.isError).toBe(false);
      // It reads on from where the cut answer stopped.
      const text = (outcome: ToolOutcome): string =>
        ((outcome.json.atoms ?? []) as { text: string }[]).map((atom) => atom.text).join("\n");
      expect(text(resumed)).not.toBe(text(cut));
      expect(text(resumed)).toContain("Step");
      // Another principal, a tampered cursor, a forged plain one and an unknown one are
      // all refused alike.
      const refusal = (await call(harness, alice, "kiwi_read", { ...next, after: "kc1.AAAA" }))
        .text;
      // A character inside the payload: the last one may carry only base64url padding bits,
      // which decode to the same bytes.
      const at = 8;
      const swapped = next.after[at] === "A" ? "B" : "A";
      for (const [reader, after] of [
        [bob, next.after],
        [alice, `${next.after.slice(0, at)}${swapped}${next.after.slice(at + 1)}`],
        [alice, "L-1#part-1"],
      ] as const) {
        const refused = await call(harness, reader, "kiwi_read", { ...next, after });
        expect(refused.isError).toBe(true);
        expect(refused.text).toBe(refusal);
      }
      // A literal page's cursor is sealed the same way.
      const page = await call(harness, alice, "kiwi_search", { literal: "Step", budget: 50 });
      const after = (page.json.next as { after?: string } | undefined)?.after;
      expect(after).toMatch(/^kc1\./);
      expect((await call(harness, bob, "kiwi_search", { literal: "Step", after })).isError).toBe(
        true,
      );
      expect((await call(harness, alice, "kiwi_search", { literal: "Step", after })).isError).toBe(
        false,
      );
    });

    it("answers a `next` that is the next call's arguments as they are, for every tool", async () => {
      const harness = await make();
      await built(harness);
      const alice = await token(harness, "alice");
      // kiwi_read: `more.next` reads on.
      const cut = await call(harness, alice, "kiwi_read", { ids: ["L-1"], budget: 50 });
      const readNext = (cut.json.more as { next?: unknown } | undefined)?.next;
      expect(readSchema.safeParse(readNext).success).toBe(true);
      expect(
        (await call(harness, alice, "kiwi_read", readNext as Record<string, unknown>)).isError,
      ).toBe(false);
      // kiwi_search with `literal`: `next` is the next page's arguments.
      const page = await call(harness, alice, "kiwi_search", { literal: "Step", budget: 50 });
      const literalNext = page.json.next;
      expect(searchSchema.safeParse(literalNext).success).toBe(true);
      const second = await call(
        harness,
        alice,
        "kiwi_search",
        literalNext as Record<string, unknown>,
      );
      expect(second.isError).toBe(false);
      expect(second.json.matches).not.toEqual(page.json.matches);
      // A ranked search and a map answer whole: they carry no `next` to copy.
      for (const [name, args] of [
        ["kiwi_search", { queries: ["step"] }],
        ["kiwi_map", {}],
      ] as const) {
        const outcome = await call(harness, alice, name, args);
        expect(outcome.isError).toBe(false);
        expect(outcome.json.next).toBeUndefined();
      }
    });

    it("falls back to lexical search when the embedder fails, and says so", async () => {
      const harness = await make();
      await built(harness);
      const bob = await token(harness, "bob");
      harness.embedder.down = true;
      const outcome = await call(harness, bob, "kiwi_search", { queries: ["visible text"] });
      harness.embedder.down = false;
      expect(outcome.isError).toBe(false);
      expect(ids(outcome)).toContain("guide/a");
      expect(JSON.stringify(outcome.json.warnings)).toContain("degraded");
      const records = await audit(harness);
      const searched = records.filter(
        (record) => record.kind === "call" && record.tool === "kiwi_search",
      );
      expect(searched.at(-1)?.degraded).toBe(true);
      const event = records.find(
        (record) => record.kind === "event" && record.type === "kiwi.ai.degraded",
      );
      expect((event?.data as { namespaces?: string[] } | undefined)?.namespaces).toEqual([
        "default",
      ]);
    });

    it("turns an embedder on for the served snapshot on the reconcile tick, with no new commit", async () => {
      const harness = await make();
      await harness.redeploy(null);
      await built(harness);
      const lexical = await head(harness);
      expect((await manifestInfo(harness, lexical.manifest)).embedder).toBeNull();
      const bob = await token(harness, "bob");
      expect(dense(await call(harness, bob, "kiwi_search", SWITCH_SEARCH))).toBe(false);
      const embedder = new FakeEmbedder();
      await harness.redeploy(embedder);
      // Until the snapshot holds the embedder's vectors, queries stay lexical.
      const before = await call(harness, bob, "kiwi_search", SWITCH_SEARCH);
      expect(before.isError).toBe(false);
      expect(dense(before)).toBe(false);
      const pointer = await reconciled(harness);
      const info = await manifestInfo(harness, pointer.manifest);
      expect(info.embedder).toMatchObject({ model: embedder.model, dims: embedder.dimensions });
      expect(info.vectorsMissing).toBe(0);
      expect(embedder.passages).toBeGreaterThan(0);
      const after = await call(harness, bob, "kiwi_search", SWITCH_SEARCH);
      expect(after.isError).toBe(false);
      expect(dense(after)).toBe(true);
    });

    it("moves the served snapshot to another model's vectors on the reconcile tick, never mixing them", async () => {
      const harness = await make();
      await built(harness);
      const bob = await token(harness, "bob");
      expect(dense(await call(harness, bob, "kiwi_search", SWITCH_SEARCH))).toBe(true);
      const first = harness.embedder;
      const next = new FakeEmbedder("fake-embed-next");
      await harness.redeploy(next);
      // The snapshot's vectors are the first model's: queries are lexical until it is
      // backfilled, and the first model is asked nothing more.
      const firstCalls = first.calls;
      const between = await call(harness, bob, "kiwi_search", SWITCH_SEARCH);
      expect(between.isError).toBe(false);
      expect(dense(between)).toBe(false);
      const pointer = await reconciled(harness);
      const info = await manifestInfo(harness, pointer.manifest);
      expect(info.embedder).toMatchObject({ model: next.model });
      expect(info.vectorsMissing).toBe(0);
      expect(next.passages).toBeGreaterThan(0);
      const after = await call(harness, bob, "kiwi_search", SWITCH_SEARCH);
      expect(dense(after)).toBe(true);
      expect(first.calls).toBe(firstCalls);
      // The answer is the one a deployment that always had the new model gives.
      const answer = ranked(after);
      const fresh = await make();
      await fresh.redeploy(new FakeEmbedder("fake-embed-next"));
      await built(fresh);
      const oracle = await call(fresh, await token(fresh, "bob"), "kiwi_search", SWITCH_SEARCH);
      expect(answer).toEqual(ranked(oracle));
    });

    it("answers lexically at once when the embedder is turned off, and drops its vectors on the tick", async () => {
      const harness = await make();
      await built(harness);
      const bob = await token(harness, "bob");
      expect(dense(await call(harness, bob, "kiwi_search", SWITCH_SEARCH))).toBe(true);
      const old = harness.embedder;
      const calls = old.calls;
      await harness.redeploy(null);
      const lexical = await call(harness, bob, "kiwi_search", SWITCH_SEARCH);
      expect(lexical.isError).toBe(false);
      expect(dense(lexical)).toBe(false);
      expect(ids(lexical)).toContain("guide/a");
      expect(JSON.stringify(lexical.json.warnings ?? [])).not.toContain("degraded");
      const pointer = await reconciled(harness);
      const info = await manifestInfo(harness, pointer.manifest);
      expect(info.embedder).toBeNull();
      expect(info.vectorsMissing).toBe(0);
      const after = await call(harness, bob, "kiwi_search", SWITCH_SEARCH);
      expect(dense(after)).toBe(false);
      expect(ranked(after)).toEqual(ranked(lexical));
      expect(old.calls).toBe(calls);
    });

    it("keeps knowledge gaps, one per query, and shows an admin only those it may read", async () => {
      const harness = await make();
      const principals = governanceOf(harness)[".kiwi/principals.yaml"] ?? "";
      const sha = harness.github.commit("main", {
        ...governanceOf(harness),
        ".kiwi/principals.yaml": principals.replace(
          "clients:\n  - id: cli\n",
          "clients:\n  - id: cli\n    admin: true\nadmins: [alice, bob]\n",
        ),
        ...BUILD_DOCS,
      });
      expect((await push(harness, sha)).state).toBe("succeeded");
      const alice = await token(harness, "alice", [], [SCOPES.admin]);
      const bob = await token(harness, "bob", [], [SCOPES.admin]);
      // Alice reads finance's restricted content; Bob does not.
      expect((await call(harness, alice, "kiwi_search", { queries: ["qqzzx"] })).isError).toBe(
        false,
      );
      await call(harness, bob, "kiwi_search", { queries: ["Refund  window", "wwvvq"] });
      await call(harness, bob, "kiwi_search", { queries: ["refund window"] });
      // A search that found something is no gap; a missing verdict is.
      await call(harness, bob, "kiwi_search", { queries: ["guide"] });
      await call(harness, bob, "kiwi_feedback", { query: "refund window", verdict: "missing" });
      await call(harness, bob, "kiwi_feedback", { query: "guide", verdict: "useful" });
      const gaps = async (bearer: string, args: Record<string, unknown> = {}) =>
        (await call(harness, bearer, "kiwi_admin", { action: "gaps", ...args })).json as {
          gaps: { query: string; missing: number; no_results: number }[];
          withheld: number;
          next: number | null;
        };
      const bobs = await gaps(bob);
      expect(bobs.gaps.map((gap) => [gap.query, gap.no_results, gap.missing])).toEqual([
        ["refund window", 2, 1],
        ["wwvvq", 1, 0],
      ]);
      // Alice's query tells what someone who reads finance's content was reading.
      expect(bobs.withheld).toBe(1);
      expect(bobs.next).toBeNull();
      expect((await gaps(alice)).gaps.map((gap) => gap.query)).toEqual([
        "qqzzx",
        "refund window",
        "wwvvq",
      ]);
      const first = await gaps(alice, { limit: 1 });
      expect(first.gaps.map((gap) => gap.query)).toEqual(["qqzzx"]);
      const second = await gaps(alice, { limit: 2, after: first.next });
      expect(second.gaps.map((gap) => gap.query)).toEqual(["refund window", "wwvvq"]);
    });

    it("reads an atom at a snapshot the corpus served before, under the current policy", async () => {
      const harness = await make();
      const before = await built(harness);
      const next = harness.github.commit("main", {
        ...governanceOf(harness),
        ...BUILD_DOCS,
        "guide/long.md": longGuide(),
        "guide/b.md": "---\nid: B-1\nsummary: The B guide.\n---\n# B\n\nRewritten.\n",
      });
      expect((await push(harness, next)).state).toBe("succeeded");
      const alice = await token(harness, "alice");
      const bob = await token(harness, "bob");
      const old = await resource(harness, bob, "guide/b", before.slice(0, 7));
      expect(old.ok).toBe(true);
      expect(old.text).toContain("the A guide");
      expect((await resource(harness, bob, "guide/b", next)).text).toContain("Rewritten");
      expect((await resource(harness, bob, "secret/s", before)).ok).toBe(false);
      expect((await resource(harness, alice, "secret/s", before)).text).toContain("Only finance");
      expect((await resource(harness, bob, "guide/b", "0".repeat(40))).ok).toBe(false);
      // A read's `cite` is a URI the resource reads as it is: the id percent-encoded, so its
      // `/` and `#` are no path or fragment.
      const read = await call(harness, bob, "kiwi_read", { ids: ["guide/b"] });
      const cite = ((read.json.atoms ?? []) as { cite: string }[])[0]?.cite ?? "";
      expect(cite).toBe(`kiwi://atom/guide%2Fb@${next}`);
      const cited = await rpc((r) => harness.fetch(r), harness.origin, bob, "resources/read", {
        uri: cite,
      });
      expect(JSON.stringify(cited.result ?? {})).toContain("Rewritten");
    });
  });
}
