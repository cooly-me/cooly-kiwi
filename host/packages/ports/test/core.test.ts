import { describe, expect, it } from "vitest";
import {
  GOVERNANCE_SECRET_PATTERN,
  GOVERNANCE_SECRET_PREFIX,
  SECRET_NAME_MAX,
  SECRET_NAME_PATTERN,
  assertSecretName,
  AiFailure,
  ImmutableCache,
  type CacheSpace,
  Blake3,
  blake3Hex,
  contentAddressOf,
  GENESIS_CHAIN,
  GatedEmbedder,
  LaneGate,
  PortError,
  RPC_READS,
  RPC_RELEASES,
  releasesInterlock,
  assertBlobPrefix,
  RPC_VERSION,
  Sha256,
  hmacSha256,
  TickDispatcher,
  assertBlobKey,
  assertRpcVersion,
  chainHash,
  cronOf,
  cronsFor,
  fromHex,
  gitBlobId,
  sha1,
  toArrayBuffer,
  isDue,
  merkleRoot,
  mintToken,
  normalizeVector,
  parseToken,
  receiptIsConsistent,
  retryAfterMs,
  retryDelay,
  sealBatch,
  sha256Hex,
  toHex,
  utf8,
  verifyAuditBatches,
} from "../src/index.js";
import { ManualClock, SeededRandom } from "../src/testing/index.js";

async function webSha256(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes))));
}

describe("secret names", () => {
  it("keep one limit for every secret, governance's included", () => {
    const named = (length: number, prefix = "") => `${prefix}${"A".repeat(length - prefix.length)}`;
    expect(SECRET_NAME_PATTERN.test(named(SECRET_NAME_MAX))).toBe(true);
    expect(SECRET_NAME_PATTERN.test(named(SECRET_NAME_MAX + 1))).toBe(false);
    const prefix = GOVERNANCE_SECRET_PREFIX;
    expect(GOVERNANCE_SECRET_PATTERN.test(named(SECRET_NAME_MAX, prefix))).toBe(true);
    expect(GOVERNANCE_SECRET_PATTERN.test(named(SECRET_NAME_MAX + 1, prefix))).toBe(false);
    expect(GOVERNANCE_SECRET_PATTERN.test(prefix)).toBe(false);
    expect(() => assertSecretName(named(SECRET_NAME_MAX, prefix))).not.toThrow();
  });
});

describe("sha256", () => {
  it("matches Web Crypto for every length around block boundaries", async () => {
    for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 100_003]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 7 + length) % 256);
      expect(sha256Hex(bytes)).toBe(await webSha256(bytes));
    }
  });

  it("hashes incrementally in any split", async () => {
    const bytes = Uint8Array.from({ length: 5000 }, (_, i) => i % 253);
    const hasher = new Sha256();
    for (const [from, to] of [
      [0, 1],
      [1, 63],
      [63, 64],
      [64, 200],
      [200, 4999],
      [4999, 5000],
    ]) {
      hasher.update(bytes.subarray(from, to));
    }
    expect(toHex(hasher.digest())).toBe(await webSha256(bytes));
  });

  it("knows the empty string", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("sha1", () => {
  it("matches Web Crypto for every length around block boundaries", async () => {
    for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 100_003]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 11 + length) % 256);
      const web = new Uint8Array(await crypto.subtle.digest("SHA-1", toArrayBuffer(bytes)));
      expect(toHex(sha1(bytes))).toBe(toHex(web));
    }
  });

  it("names files as Git does", () => {
    // `printf 'hello\n' | git hash-object --stdin` and `git hash-object /dev/null`.
    expect(gitBlobId(utf8("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(gitBlobId(new Uint8Array())).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });
});

describe("audit chain", () => {
  it("builds RFC 6962 Merkle roots", () => {
    const a = utf8("a");
    const b = utf8("b");
    const c = utf8("c");
    const leaf = (x: Uint8Array): Uint8Array => {
      const bytes = new Uint8Array(x.length + 1);
      bytes.set(x, 1);
      return bytes;
    };
    const node = (l: string, r: string): string => {
      const bytes = new Uint8Array(65);
      bytes[0] = 1;
      bytes.set(fromHex(l), 1);
      bytes.set(fromHex(r), 33);
      return sha256Hex(bytes);
    };
    const [la, lb, lc] = [a, b, c].map((x) => sha256Hex(leaf(x)));
    expect(merkleRoot([a])).toBe(la);
    expect(merkleRoot([a, b])).toBe(node(la ?? "", lb ?? ""));
    expect(merkleRoot([a, b, c])).toBe(node(node(la ?? "", lb ?? ""), lc ?? ""));
    expect(() => merkleRoot([])).toThrow();
  });

  it("chains batches and detects tampering", () => {
    const b1 = { ...sealBatch([utf8("x")], 1, GENESIS_CHAIN), records: [utf8("x")] };
    const b2 = {
      ...sealBatch([utf8("y"), utf8("z")], 2, b1.chain),
      records: [utf8("y"), utf8("z")],
    };
    expect(receiptIsConsistent(b2)).toBe(true);
    expect(b2.chain).toBe(chainHash(b1.chain, b2.root, 2, 2));
    expect(verifyAuditBatches([b1, b2], GENESIS_CHAIN, 1)).toBe(-1);
    expect(
      verifyAuditBatches([b1, { ...b2, records: [utf8("y"), utf8("Z")] }], GENESIS_CHAIN, 1),
    ).toBe(1);
    expect(verifyAuditBatches([b2], GENESIS_CHAIN, 1)).toBe(0);
    expect(receiptIsConsistent({ ...b2, count: 3 })).toBe(false);
  });
});

describe("tokens", () => {
  it("mints tokens that parse back to the stored hash", () => {
    const minted = mintToken(new SeededRandom(3));
    expect(minted.token).toMatch(/^kiwi_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/);
    expect(parseToken(minted.token)).toEqual({ id: minted.id, secretHash: minted.secretHash });
    expect(parseToken(`${minted.token}x`)).toBeNull();
    expect(parseToken("Bearer abc")).toBeNull();
  });
});

describe("blob keys", () => {
  it("accepts ordinary keys and refuses traversal", () => {
    expect(() => assertBlobKey("segments/ab12.seg")).not.toThrow();
    for (const bad of ["", "/a", "a/", "a//b", "a/../b", "..", "a b", "x".repeat(513)]) {
      expect(() => assertBlobKey(bad)).toThrow(PortError);
    }
  });
});

describe("rpc versions", () => {
  it("reads what it sends and refuses what it does not read", () => {
    expect(RPC_READS).toContain(RPC_VERSION);
    expect(() => assertRpcVersion({ v: RPC_VERSION })).not.toThrow();
    expect(() => assertRpcVersion({ v: Math.max(...RPC_READS) + 1 })).toThrow(PortError);
  });

  it("lets every consecutive release run side by side (expand, then contract)", () => {
    const last = RPC_RELEASES.at(-1);
    expect(last?.sends).toBe(RPC_VERSION);
    expect(last?.reads).toEqual(RPC_READS);
    for (let i = 1; i < RPC_RELEASES.length; i++) {
      const older = RPC_RELEASES[i - 1];
      const newer = RPC_RELEASES[i];
      if (older !== undefined && newer !== undefined) {
        expect(releasesInterlock(older, newer), `${older.release} → ${newer.release}`).toBe(true);
      }
    }
  });

  it("catches a release that sends a version the previous one cannot read", () => {
    const current = { release: "0.3.0", sends: 1, reads: [1] };
    // A new Worker sending v2 to an object still on 0.3.0 would be refused mid-rollout.
    expect(releasesInterlock(current, { release: "0.3.1", sends: 2, reads: [1, 2] })).toBe(false);
    // Expand first (read 2, send 1), then contract (send 2).
    const expand = { release: "0.3.1", sends: 1, reads: [1, 2] };
    const contract = { release: "0.3.2", sends: 2, reads: [1, 2] };
    expect(releasesInterlock(current, expand)).toBe(true);
    expect(releasesInterlock(expand, contract)).toBe(true);
  });
});

describe("blob prefixes", () => {
  it("never leave the namespace", () => {
    for (const ok of ["", "segments/", "segments/ab", "a/b/c"]) {
      expect(() => assertBlobPrefix(ok)).not.toThrow();
    }
    for (const bad of ["..", "../", "a/../", "a/..", "./", "/a", "a//b", "a/./b"]) {
      expect(() => assertBlobPrefix(bad), bad).toThrow(PortError);
    }
  });
});

describe("jobs", () => {
  it("computes retry delays", () => {
    expect(retryDelay({ limit: 3, delayMs: 100, backoff: "constant" }, 3)).toBe(100);
    expect(retryDelay({ limit: 3, delayMs: 100, backoff: "linear" }, 3)).toBe(300);
    expect(retryDelay({ limit: 3, delayMs: 100, backoff: "exponential" }, 3)).toBe(400);
  });
});

describe("scheduler", () => {
  it("lists the crons a deployment needs and fires due tasks only", async () => {
    const seen: string[] = [];
    const tasks = [
      {
        name: "reconcile",
        periodMinutes: 5 as const,
        run: async () => void seen.push("reconcile"),
      },
      { name: "gc", periodMinutes: 1440 as const, run: async () => void seen.push("gc") },
    ];
    expect(cronsFor(tasks)).toEqual(["*/5 * * * *", "0 0 * * *"]);
    expect(isDue(5, Date.UTC(2026, 0, 1, 10, 15))).toBe(true);
    expect(isDue(5, Date.UTC(2026, 0, 1, 10, 16))).toBe(false);
    const dispatcher = new TickDispatcher(tasks);
    await dispatcher.fire(Date.UTC(2026, 0, 1, 0, 0, 30));
    expect(seen.sort()).toEqual(["gc", "reconcile"]);
    seen.length = 0;
    await dispatcher.fire(Date.UTC(2026, 0, 1), cronOf(1440));
    expect(seen).toEqual(["gc"]);
  });
});

describe("ai", () => {
  it("normalises and truncates vectors", () => {
    const vector = normalizeVector([3, 4, 12], 2);
    expect([...vector]).toEqual([expect.closeTo(0.6, 6), expect.closeTo(0.8, 6)]);
    expect(() => normalizeVector([0, 0], 2)).toThrow();
    expect(() => normalizeVector([1], 2)).toThrow();
  });

  it("reads Retry-After in seconds and as a date", () => {
    expect(retryAfterMs("3", 0)).toBe(3000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
    expect(retryAfterMs(null, 0)).toBeNull();
    expect(retryAfterMs("soon", 0)).toBeNull();
  });

  it("caps backfill concurrency", async () => {
    const clock = new ManualClock();
    const gate = new LaneGate(clock, { backfillConcurrency: 1 });
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const embedder = new GatedEmbedder(
      {
        model: "slow",
        maxBatch: 10,
        async embed(texts) {
          await blocked;
          return texts.map(() => [1, 0]);
        },
      },
      2,
      gate,
    );
    const first = embedder.embed(["a"], { kind: "document", lane: "backfill" });
    expect(await embedder.embed(["b"], { kind: "document", lane: "backfill" })).toMatchObject({
      status: "degraded",
    });
    expect((await gate.admit("query")).admitted).toBe(true);
    release();
    expect((await first).status).toBe("ok");
    expect((await embedder.embed(["c"], { kind: "document", lane: "backfill" })).status).toBe("ok");
  });

  it("treats unknown transport errors as unavailable", async () => {
    const embedder = new GatedEmbedder(
      {
        model: "broken",
        maxBatch: 1,
        async embed() {
          throw new TypeError("network down");
        },
      },
      2,
      new LaneGate(new ManualClock()),
    );
    expect(await embedder.embed(["a"], { kind: "query", lane: "query" })).toEqual({
      status: "degraded",
      reason: "unavailable",
      retryAfterMs: null,
    });
    expect(new AiFailure("quota", "x").reason).toBe("quota");
  });
});

describe("BLAKE3", () => {
  it("matches the reference test vectors, across chunk and tree boundaries", () => {
    const input = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);
    expect(blake3Hex(new Uint8Array())).toBe(
      "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
    );
    expect(blake3Hex(input(1))).toBe(
      "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213",
    );
    expect(blake3Hex(input(1024))).toBe(
      "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7",
    );
    expect(blake3Hex(input(1025))).toBe(
      "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444",
    );
    expect(blake3Hex(input(3072))).toBe(
      "b98cb0ff3623be03326b373de6b9095218513e64f1ee2edd2525c7ad1e5cffd2",
    );
    // Fed in uneven pieces, the same digest.
    const hasher = new Blake3();
    const whole = input(31744);
    for (let at = 0; at < whole.length; at += 777) {
      hasher.update(whole.subarray(at, at + 777));
    }
    expect(toHex(hasher.digest())).toBe(blake3Hex(whole));
    expect(contentAddressOf(`segments/${"a".repeat(64)}.seg`)).toEqual({
      algorithm: "blake3",
      digest: "a".repeat(64),
    });
    expect(contentAddressOf(`objects/${"b".repeat(64)}`)?.algorithm).toBe("sha256");
    expect(contentAddressOf("manifests/x")).toBeNull();
  });
});

describe("HMAC-SHA-256", () => {
  it("matches RFC 4231", () => {
    expect(toHex(hmacSha256(new Uint8Array(20).fill(0x0b), utf8("Hi There")))).toBe(
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );
    expect(
      toHex(
        hmacSha256(
          new Uint8Array(131).fill(0xaa),
          utf8("Test Using Larger Than Block-Size Key - Hash Key First"),
        ),
      ),
    ).toBe("60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
  });
});

describe("immutable cache", () => {
  const BYTES: CacheSpace<Uint8Array> = Object.freeze({
    name: "bytes",
    size: (value: Uint8Array) => value.byteLength,
  });
  const OBJECTS: CacheSpace<{ readonly list: number[] }> = Object.freeze({
    name: "objects",
    size: () => 10,
  });

  it("loads a key once, concurrent loads included, and keeps no failure", async () => {
    const cache = new ImmutableCache();
    let loads = 0;
    const load = async (): Promise<Uint8Array> => {
      loads += 1;
      return new Uint8Array([1, 2, 3]);
    };
    const [a, b] = await Promise.all([cache.load(BYTES, "k", load), cache.load(BYTES, "k", load)]);
    expect(loads).toBe(1);
    expect(a).toEqual(new Uint8Array([1, 2, 3]));
    expect(await cache.load(BYTES, "k", load)).toEqual(b);
    expect(loads).toBe(1);
    await expect(
      cache.load(BYTES, "bad", async () => Promise.reject(new Error("down"))),
    ).rejects.toThrow("down");
    expect(await cache.load(BYTES, "bad", load)).toEqual(new Uint8Array([1, 2, 3]));
    expect(cache.stats).toMatchObject({ misses: 3, entries: 2 });
  });

  it("hands out values no caller can change", async () => {
    const cache = new ImmutableCache();
    const bytes = await cache.load(BYTES, "k", async () => new Uint8Array([7]));
    bytes[0] = 9;
    expect(cache.get(BYTES, "k")).toEqual(new Uint8Array([7]));
    const value = cache.loadSync(OBJECTS, "o", () => ({ list: [1] }));
    expect(Object.isFrozen(value) && Object.isFrozen(value.list)).toBe(true);
    // Spaces never share keys.
    expect(cache.get(OBJECTS, "k")).toBeUndefined();
  });

  it("holds at most its bound, the least recently used dropped first", () => {
    const cache = new ImmutableCache({ maxBytes: 10 });
    cache.set(BYTES, "a", new Uint8Array(4));
    cache.set(BYTES, "b", new Uint8Array(4));
    expect(cache.get(BYTES, "a")).toBeDefined();
    cache.set(BYTES, "c", new Uint8Array(4));
    expect(cache.get(BYTES, "b")).toBeUndefined();
    expect(cache.get(BYTES, "a")).toBeDefined();
    cache.set(BYTES, "huge", new Uint8Array(11));
    expect(cache.get(BYTES, "huge")).toBeUndefined();
    expect(cache.stats.bytes).toBeLessThanOrEqual(10);
  });
});
