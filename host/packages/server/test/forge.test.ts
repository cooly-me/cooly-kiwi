import {
  CryptoRandom,
  METRICS,
  NoopTelemetry,
  SystemClock,
  fromHex,
  hmacSha256,
  toHex,
  utf8,
  type Attributes,
  type AuditNote,
  type JsonValue,
  type LogLevel,
  type Telemetry,
} from "@kiwi/ports";
import { describe, expect, it } from "vitest";
import {
  CHECK_ANNOTATIONS_MAX,
  CHECK_TEXT_MAX,
  ForgeClient,
  ForgeError,
  NotedFailure,
  RATE_LIMIT_WAIT_MAX_MS,
  runCall,
  type CallContext,
  type CallRecord,
} from "../src/index.js";
import { FAKE_GITHUB_API, FakeGitHub } from "../src/testing/index.js";

function client(github: FakeGitHub, waits: number[] = []): ForgeClient {
  return new ForgeClient({
    credentials: github.credentials(),
    repository: { owner: github.owner, name: github.repo },
    fetch: github.fetch,
    clock: new SystemClock(),
    api: FAKE_GITHUB_API,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
}

describe("the forge client", () => {
  it("sits out a short rate limit and gives a long one back to the job", async () => {
    const github = new FakeGitHub();
    const sha = github.commit("main", { "a.md": "# A\n" });
    const waits: number[] = [];
    github.rateLimited = 2;
    github.retryAfter = 2;
    expect((await client(github, waits).commit(sha)).sha).toBe(sha);
    expect(waits).toEqual([2_000 + 1_000, 2_000 + 2_000]);
    github.rateLimited = 1;
    github.retryAfter = RATE_LIMIT_WAIT_MAX_MS / 1000 + 60;
    const error = await client(github)
      .commit(sha)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForgeError);
    expect((error as ForgeError).retryAfterMs).toBeGreaterThan(RATE_LIMIT_WAIT_MAX_MS);
    expect((error as ForgeError).retryable).toBe(true);
  });

  it("reads every page of a comparison, and treats unrelated histories as diverged", async () => {
    const github = new FakeGitHub();
    const base = github.commit("main", { "a.md": "# A\n" });
    let head = base;
    for (let i = 0; i < 260; i += 1) {
      head = github.commit("main", { "a.md": `# A ${i}\n` });
    }
    const comparison = await client(github).compare(base, head);
    expect(comparison.status).toBe("ahead");
    expect(comparison.commits).toHaveLength(260);
    expect(comparison.commits.at(-1)).toBe(head);
    const orphan = github.commit("orphan", { "b.md": "# B\n" }, { parent: null });
    expect(await client(github).compare(base, orphan)).toEqual({
      status: "diverged",
      commits: [],
      files: [],
    });
  });

  it("cuts a check run to what GitHub takes, and says so", async () => {
    const github = new FakeGitHub();
    const sha = github.commit("main", { "a.md": "# A\n" });
    await client(github).createCheckRun({
      headSha: sha,
      conclusion: "failure",
      title: "Many problems",
      summary: "x".repeat(CHECK_TEXT_MAX + 10),
      annotations: Array.from({ length: CHECK_ANNOTATIONS_MAX + 7 }, (_, i) => ({
        path: "a.md",
        start_line: 1,
        end_line: 1,
        annotation_level: "warning" as const,
        message: `finding ${i}`,
      })),
    });
    const run = github.checkRuns.at(-1);
    expect(run?.summary.length).toBeLessThanOrEqual(CHECK_TEXT_MAX);
    expect(run?.summary).toContain("The rest is cut");
    expect(run?.annotations).toHaveLength(CHECK_ANNOTATIONS_MAX);
  });

  it("streams the files it wants from a commit's archive", async () => {
    const github = new FakeGitHub();
    const long = `${"deep/".repeat(25)}x.md`;
    const sha = github.commit("main", { "a.md": "# A\n", "b.txt": "no", [long]: "# Long\n" });
    const files: Record<string, string> = {};
    for await (const file of client(github).archive(sha, (path) => path.endsWith(".md"))) {
      files[file.path] = new TextDecoder().decode(file.bytes);
    }
    expect(files).toEqual({ "a.md": "# A\n", [long]: "# Long\n" });
  });
});

describe("audit notes", () => {
  function context(notes: Map<string, AuditNote>, records: CallRecord[], logs: string[]) {
    const noop = new NoopTelemetry();
    const telemetry: Telemetry = {
      span: (name, attributes, fn) => noop.span(name, attributes, fn),
      log: (_level: LogLevel, body: string, attributes?: Attributes) => {
        logs.push(JSON.stringify({ body, attributes }));
      },
      count: () => {},
      record: () => {},
      flush: async () => {},
    };
    return {
      runtime: {
        newId: () => "call-1",
        deps: { clock: new SystemClock(), random: new CryptoRandom() },
        config: { corpus: "kb" },
        coordinator: {
          putNote: async (key: string, note: string, nonce: string) => {
            notes.set(key, { note, nonce, at: 0 });
            return true;
          },
        },
        audit: {
          append: async (_corpus: string, appended: CallRecord[]) => {
            records.push(...appended);
          },
          flush: async () => {},
        },
      },
      caller: { principal: { id: "bob" }, client: "cli", channel: "token", credential: "t" },
      snapshot: null,
      telemetry,
      waitUntil: () => {},
      oauth: null,
    } as unknown as CallContext;
  }

  it("count an answer without results as empty, but never feedback", async () => {
    const counted: string[] = [];
    const base = context(new Map(), [], []);
    const counting = {
      ...base,
      telemetry: {
        ...base.telemetry,
        count: (name: string, _value: number, attributes?: Attributes) => {
          counted.push(`${name} ${String(attributes?.["kiwi.tool"])}`);
        },
      },
    } as CallContext;
    const empty = async () => ({
      answer: {} as JsonValue,
      facts: {
        ids: [],
        docs: [],
        results: 0,
        blocked: 0,
        degraded: false,
        budget: null,
        tokens: 0,
      },
    });
    await runCall(counting, "kiwi_search", empty);
    await runCall(counting, "kiwi_feedback", empty);
    expect(counted.filter((entry) => entry.startsWith(METRICS.emptyResults))).toEqual([
      expect.stringContaining("kiwi_search"),
    ]);
  });

  it("keep a conflict in the coordinator, with only its MAC on the record and nothing in the log", async () => {
    const notes = new Map<string, AuditNote>();
    const records: CallRecord[] = [];
    const logs: string[] = [];
    await runCall(context(notes, records, logs), "kiwi_propose", async () => ({
      answer: { ok: true } as JsonValue,
      note: "guide/a.md: `guide/a#money` followed `guide/a#public`",
    }));
    const kept = notes.get("call-1");
    expect(kept?.note).toContain("guide/a#money");
    const mac = toHex(hmacSha256(fromHex(kept?.nonce ?? ""), utf8(kept?.note ?? "")));
    expect(records[0]?.note_mac).toBe(mac);
    expect(JSON.stringify(records)).not.toContain("money");
    await runCall(context(notes, records, logs), "kiwi_propose", async () => {
      throw new NotedFailure("policy: secret/s.md is hidden from bob");
    });
    expect(records[1]).toMatchObject({ status: "failed", reference: "call-1" });
    expect(logs.join("\n")).not.toContain("secret/s.md");
  });
});
