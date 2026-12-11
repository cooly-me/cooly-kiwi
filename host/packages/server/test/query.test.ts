import { describe, expect, it } from "vitest";
import type { CorpusClient, KeptSecret, Secrets } from "@kiwi/ports";
import {
  CursorKeyInvalid,
  CursorSeal,
  SettingsError,
  SnapshotCache,
  answerFacts,
  readConfig,
  readSettings,
  shardLayout,
  type CursorBinding,
} from "../src/index.js";

function secrets(values: Readonly<Record<string, string>>): Secrets {
  return {
    get: async (name) => values[name] ?? null,
    require: async (name) => {
      const value = values[name];
      if (value === undefined) {
        throw new Error(`no secret ${name}`);
      }
      return value;
    },
  };
}

const config = readConfig({ KIWI_ORIGIN: "https://kiwi.example.com", KIWI_FORGE: "none" });
const binding: CursorBinding = {
  principal: "alice",
  client: "cli",
  corpora: [{ corpus: "acme", manifest: "a".repeat(64) }],
};

/** A coordinator holding only the cursor secret, rotated by hand. */
function keeper(): { client: CorpusClient; rotate(): void } {
  let kept: KeptSecret = { current: "a".repeat(64), previous: null };
  return {
    client: { secret: async () => kept } as unknown as CorpusClient,
    rotate() {
      kept = { current: "b".repeat(64), previous: kept.current };
    },
  };
}

describe("sealed cursors", () => {
  it("open only under the binding they were sealed for", async () => {
    const seal = new CursorSeal(
      secrets({ KIWI_CURSOR_SECRET: "s".repeat(32) }),
      config,
      keeper().client,
    );
    const cursor = await seal.seal("guide/a#part-1", binding);
    expect(cursor).toMatch(/^kc1\.[A-Za-z0-9_-]+$/);
    expect(cursor).not.toContain("guide");
    expect(await seal.open(cursor, binding)).toBe("guide/a#part-1");
    for (const other of [
      { ...binding, principal: "bob" },
      { ...binding, client: "other" },
      { ...binding, corpora: [{ corpus: "acme", manifest: "b".repeat(64) }] },
      {
        ...binding,
        corpora: [...binding.corpora, { corpus: "tickets", manifest: "c".repeat(64) }],
      },
    ]) {
      expect(await seal.open(cursor, other)).toBeNull();
    }
    const flipped = `${cursor.slice(0, -2)}${cursor.at(-2) === "A" ? "B" : "A"}${cursor.at(-1)}`;
    expect(await seal.open(flipped, binding)).toBeNull();
    expect(await seal.open("guide/a#part-1", binding)).toBeNull();
    expect(await seal.open("kc1.!!", binding)).toBeNull();
    // Another deployment's key opens nothing.
    const other = new CursorSeal(
      secrets({ KIWI_CURSOR_SECRET: "t".repeat(32) }),
      config,
      keeper().client,
    );
    expect(await other.open(cursor, binding)).toBeNull();
  });

  it("refuse a cursor secret shorter than 32 bytes", async () => {
    const short = new CursorSeal(
      secrets({ KIWI_CURSOR_SECRET: "s".repeat(31) }),
      config,
      keeper().client,
    );
    await expect(short.seal("x", binding)).rejects.toBeInstanceOf(CursorKeyInvalid);
  });

  it("without a secret set, use the coordinator's, and open the previous one after a rotation", async () => {
    let now = 0;
    const kept = keeper();
    const seal = new CursorSeal(secrets({}), config, kept.client, () => now);
    const before = await seal.seal("x", binding);
    kept.rotate();
    seal.forget();
    const after = await seal.seal("y", binding);
    expect(await seal.open(before, binding)).toBe("x");
    expect(await seal.open(after, binding)).toBe("y");
    // Keys are read again after a minute, so another instance learns of a rotation.
    const stale = new CursorSeal(secrets({}), config, keeper().client, () => now);
    const old = await stale.seal("z", binding);
    expect(await seal.open(old, binding)).toBe("z");
    now += 61_000;
    expect(await seal.open(after, binding)).toBe("y");
  });
});

describe("answer facts", () => {
  it("qualify the sections of a federated answer and sum what was withheld", () => {
    const facts = answerFacts(
      { results: [{}, {}, {}], budget: { limit: 1000, used: 120 } },
      [
        {
          namespace: "acme",
          sections: ["guide/a#intro", "guide/a#money"],
          blocked: 1,
          degraded: false,
        },
        { namespace: "tickets", sections: ["tickets/1"], blocked: 2, degraded: true },
      ],
      ["acme-repo", "tickets"],
    );
    expect(facts).toMatchObject({
      ids: ["acme:guide/a#intro", "acme:guide/a#money", "tickets:tickets/1"],
      docs: ["acme:guide/a", "tickets:tickets/1"],
      results: 3,
      blocked: 3,
      degraded: true,
      budget: 1000,
      tokens: 120,
    });
    expect(facts.corpora?.map((part) => part.corpus)).toEqual(["acme-repo", "tickets"]);
    const single = answerFacts(
      { uri: "kiwi://atom/a@c", text: "A" },
      [{ namespace: "acme", sections: ["a"], blocked: 0, degraded: true }],
      ["acme-repo"],
    );
    expect(single).toMatchObject({ ids: ["a"], results: 1, budget: null, degraded: true });
    // A single corpus's degraded part names it, so its event never names none.
    expect(single.corpora?.filter((part) => part.degraded).map((p) => p.namespace)).toEqual([
      "acme",
    ]);
  });
});

describe("retrieval settings and shard layouts", () => {
  it("take [retrieval] as the engine reads it, and refuse an unknown key", () => {
    expect(readSettings('[retrieval]\nhidden = "stub"\nsearch_limit = 20\n').retrieval).toEqual({
      hidden: "stub",
      search_limit: 20,
    });
    expect(readSettings("").retrieval).toBeNull();
    expect(() => readSettings("[retrieval]\nfuzzy = true\n")).toThrow(SettingsError);
  });

  it("deal segments round-robin, every shard named even when empty", () => {
    expect(shardLayout(["a", "b", "c"], 2)).toEqual([["a", "c"], ["b"]]);
    expect(shardLayout(["a"], 3)).toEqual([["a"], [], []]);
    expect(shardLayout(["a", "b"], 0)).toEqual([["a", "b"]]);
  });
});

describe("the snapshot cache", () => {
  it("never closes a snapshot a call uses, and decodes each manifest once", async () => {
    const closed = new Set<string>();
    let decodes = 0;
    const cache = new SnapshotCache((manifest) => {
      decodes += 1;
      const id = new TextDecoder().decode(manifest);
      return {
        id,
        commit: id,
        embedder: null,
        segments: [],
        close: () => closed.add(id),
      };
    }, 8);
    const load = (id: string) => async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return new TextEncoder().encode(id);
    };
    // One call reads twelve corpora at once while another, concurrent, reads ten of them.
    const ids = Array.from({ length: 12 }, (_, n) => `m${n}`);
    const first = await Promise.all(ids.map((id) => cache.acquire(id, load(id))));
    const second = await Promise.all(ids.slice(2).map((id) => cache.acquire(id, load(id))));
    expect(decodes).toBe(12);
    expect(closed.size).toBe(0);
    for (const entry of first) {
      cache.release(entry);
    }
    // The second call still uses ten: none of them is closed; two unused ones are kept.
    expect([...closed].filter((id) => ids.slice(2).includes(id))).toEqual([]);
    expect(cache.size).toBe(12);
    for (const entry of second) {
      cache.release(entry);
    }
    // Unused now, the least recently used past the eight kept are closed.
    expect(cache.size).toBe(8);
    expect([...closed].sort()).toEqual(["m0", "m1", "m2", "m3"]);
    // A snapshot evicted while unused is decoded again when a call needs it.
    const again = await cache.acquire("m0", load("m0"));
    expect(decodes).toBe(13);
    cache.release(again);
  });
});
