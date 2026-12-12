import { FakeEngine } from "@kiwi/engine/testing";
import {
  type BlobHead,
  type BlobListPage,
  type BlobPutResult,
  type BlobRange,
  type BlobStore,
} from "@kiwi/ports";
import { describe, expect, it } from "vitest";
import {
  BLOB_LAYOUT,
  BlockCache,
  BuildSignalRouter,
  BuildContext,
  FETCH_BLOCK,
  SettingsError,
  readConfig,
  readSettings,
  recordCorpora,
  recordPathAllowed,
  type BuildDeps,
} from "../src/index.js";
import { FakeGitHub } from "../src/testing/index.js";

class MemoryBlobs implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();
  gets = 0;

  async put(key: string, bytes: Uint8Array): Promise<BlobPutResult> {
    this.objects.set(key, bytes);
    return { written: true };
  }

  async get(key: string, range?: BlobRange): Promise<Uint8Array | null> {
    this.gets += 1;
    const bytes = this.objects.get(key);
    if (bytes === undefined) {
      return null;
    }
    return range === undefined ? bytes : bytes.slice(range.offset, range.offset + range.length);
  }

  async head(key: string): Promise<BlobHead | null> {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { size: bytes.byteLength };
  }

  async list(prefix: string): Promise<BlobListPage> {
    return {
      keys: [...this.objects.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key, size: 0 })),
    };
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      this.objects.delete(key);
    }
  }
}

const SEGMENT = "a".repeat(64);

describe("the block cache", () => {
  it("runs a call again with every block a run missed, until a run misses none", async () => {
    const blobs = new MemoryBlobs();
    const bytes = Uint8Array.from({ length: FETCH_BLOCK * 3 }, (_, i) => i % 251);
    await blobs.put(BLOB_LAYOUT.segment(SEGMENT), bytes);
    const cache = new BlockCache(blobs);
    let runs = 0;
    const result = await cache.run((read) => {
      runs += 1;
      // The second read depends on the first, as a lookup's does.
      const first = read(SEGMENT, 10, 4);
      const next = (first[0] ?? 0) * 1000 + FETCH_BLOCK * 2;
      return [...first, ...read(SEGMENT, next, 2)];
    });
    expect(runs).toBe(3);
    expect(result).toEqual([
      10,
      11,
      12,
      13,
      ...bytes.slice(10_000 + FETCH_BLOCK * 2, 10_002 + FETCH_BLOCK * 2),
    ]);
    expect(cache.fetched).toBe(FETCH_BLOCK * 2);
  });

  it("does not trust a run that went on past a miss, and throws a call's own errors", async () => {
    const blobs = new MemoryBlobs();
    await blobs.put(BLOB_LAYOUT.segment(SEGMENT), new Uint8Array(100).fill(7));
    const cache = new BlockCache(blobs);
    let runs = 0;
    const swallowed = await cache.run((read) => {
      runs += 1;
      try {
        return read(SEGMENT, 0, 1)[0];
      } catch {
        return -1;
      }
    });
    expect(swallowed).toBe(7);
    expect(runs).toBe(2);
    await expect(
      cache.run(() => {
        throw new Error("the engine's own error");
      }),
    ).rejects.toThrow("the engine's own error");
    await expect(new BlockCache(blobs).run((read) => read("b".repeat(64), 0, 1))).rejects.toThrow(
      /not in the blob store/,
    );
  });

  it("prefetches whole segments for a merge", async () => {
    const blobs = new MemoryBlobs();
    await blobs.put(BLOB_LAYOUT.segment(SEGMENT), new Uint8Array(FETCH_BLOCK + 5).fill(3));
    const cache = new BlockCache(blobs);
    await cache.prefetch([{ id: SEGMENT, bytes: FETCH_BLOCK + 5 }]);
    const gets = blobs.gets;
    expect(await cache.run((read) => read(SEGMENT, FETCH_BLOCK - 1, 6).length)).toBe(6);
    expect(blobs.gets).toBe(gets);
  });
});

describe("signals", () => {
  const github = new FakeGitHub("acme/knowledge");
  const context = new BuildContext({
    config: readConfig({
      KIWI_ORIGIN: "http://localhost:8787",
      KIWI_CORPUS_NAME: "kb",
      KIWI_FORGE: "none",
      KIWI_REPOSITORY: "acme/knowledge",
    }),
    engine: new FakeEngine(),
  } as unknown as BuildDeps);
  const router = new BuildSignalRouter(context);
  const sha = "c".repeat(40);

  it("builds pushes to the served branch of the knowledge repository only", () => {
    expect(router.route(github.pushSignal("main", sha, "d1"))).toEqual([
      { kind: "build", id: `kb/${sha}`, input: { commit: sha } },
    ]);
    expect(router.route(github.pushSignal("feature", sha, "d2"))).toEqual([]);
    expect(router.route(github.pushSignal("main", "0".repeat(40), "d3"))).toEqual([]);
    const other = {
      ...github.pushSignal("main", sha, "d4"),
      repository: { id: 2, name: "acme/other" },
    };
    expect(router.route(other)).toEqual([]);
  });

  it("checks pull requests into the served branch, and drops their record once closed", () => {
    github.commit("feature", { "a.md": "# A\n" });
    const pull = github.openPull("feature");
    const head = github.branches.get("feature");
    expect(router.route(github.pullSignal(pull, "synchronize", "d5"))).toEqual([
      { kind: "check", id: `check/kb/${pull}/${head}`, input: { pull } },
    ]);
    expect(router.route(github.pullSignal(pull, "closed", "d6"))).toEqual([
      { kind: "check", id: `check/kb/${pull}/closed/d6`, input: { pull, closed: true } },
    ]);
    expect(router.route(github.pullSignal(pull, "labeled", "d7"))).toEqual([]);
    const elsewhere = github.openPull("feature", "release");
    expect(router.route(github.pullSignal(elsewhere, "opened", "d8"))).toEqual([]);
  });
});

describe("record corpora", () => {
  it("reads [records] and keeps paths under the prefixes", () => {
    const corpora = recordCorpora(
      readSettings(
        '[records.tickets]\nprefixes = ["tickets/"]\nmax_rows = 10\n[records.notes]\nprefixes = ["x/"]\n',
      ).records,
      "kb",
    );
    expect([...corpora.keys()]).toEqual(["notes", "tickets"]);
    const tickets = corpora.get("tickets");
    expect(tickets).toEqual({ name: "tickets", prefixes: ["tickets/"], maxRows: 10 });
    if (tickets !== undefined) {
      expect(recordPathAllowed(tickets, "tickets/1.md")).toBe(true);
      expect(recordPathAllowed(tickets, "tickets/1.txt")).toBe(false);
      expect(recordPathAllowed(tickets, "tickets/../x.md")).toBe(false);
      expect(recordPathAllowed(tickets, "tickets/.hidden/x.md")).toBe(false);
      expect(recordPathAllowed(tickets, "other/1.md")).toBe(false);
    }
  });

  it("refuses an invalid record corpus, or one named as the served corpus, never dropping it", () => {
    for (const toml of [
      "[records.tickets]\nprefixes = []\n",
      '[records."bad name!"]\nprefixes = ["y/"]\n',
      '[[records]]\nname = "tickets"\n',
    ]) {
      expect(() => readSettings(toml)).toThrow(SettingsError);
    }
    const named = readSettings('[records.kb]\nprefixes = ["x/"]\n').records;
    expect(() => recordCorpora(named, "kb")).toThrow(SettingsError);
  });
});
