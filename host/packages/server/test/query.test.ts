import { describe, expect, it } from "vitest";
import type { Secrets } from "@kiwi/ports";
import {
  CursorKeyMissing,
  CursorSeal,
  SettingsError,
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

describe("sealed cursors", () => {
  it("open only under the binding they were sealed for", async () => {
    const seal = new CursorSeal(secrets({ KIWI_CURSOR_SECRET: "s".repeat(32) }), config);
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
    const other = new CursorSeal(secrets({ KIWI_CURSOR_SECRET: "t".repeat(32) }), config);
    expect(await other.open(cursor, binding)).toBeNull();
  });

  it("derive their key from the forge's key when no cursor secret is set", async () => {
    const connect = readConfig({
      KIWI_ORIGIN: "https://kiwi.example.com",
      KIWI_CONNECT_URL: "https://connect.example",
      KIWI_INSTALLATION_ID: "7",
    });
    const seal = new CursorSeal(secrets({ KIWI_CONNECT_KEY: "{}".repeat(20) }), connect);
    expect(await seal.open(await seal.seal("x", binding), binding)).toBe("x");
    await expect(new CursorSeal(secrets({}), config).seal("x", binding)).rejects.toBeInstanceOf(
      CursorKeyMissing,
    );
  });
});

describe("answer facts", () => {
  it("qualify the sections of a federated answer and sum what was withheld", () => {
    const facts = answerFacts({ results: [{}, {}, {}], budget: { limit: 1000, used: 120 } }, [
      {
        namespace: "acme",
        sections: ["guide/a#intro", "guide/a#money"],
        blocked: 1,
        degraded: false,
      },
      { namespace: "tickets", sections: ["tickets/1"], blocked: 2, degraded: true },
    ]);
    expect(facts).toMatchObject({
      ids: ["acme:guide/a#intro", "acme:guide/a#money", "tickets:tickets/1"],
      docs: ["acme:guide/a", "tickets:tickets/1"],
      results: 3,
      blocked: 3,
      degraded: true,
      budget: 1000,
      tokens: 120,
    });
    expect(facts.corpora).toHaveLength(2);
    const single = answerFacts({ uri: "kiwi://atom/a@c", text: "A" }, [
      { namespace: "acme", sections: ["a"], blocked: 0, degraded: false },
    ]);
    expect(single).toMatchObject({ ids: ["a"], results: 1, budget: null });
    expect(single.corpora).toBeUndefined();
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
