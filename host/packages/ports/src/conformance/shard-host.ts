import { describe, expect, it } from "vitest";
import { GENESIS_CHAIN, merkleRoot, verifyAuditBatches } from "../audit.js";
import { blake3Hex } from "../blake3.js";
import { putContentAddressed, type BlobStore } from "../blob-store.js";
import { fromUtf8, sha256Hex, utf8 } from "../bytes.js";
import { isPortError } from "../errors.js";
import { BLOCK_SIZE, type ShardClient, type ShardHost, type ShardRef } from "../shard.js";
import { uniqueName } from "../testing/index.js";

export interface ShardHostHarness {
  /** A host whose shards run {@link ProbeEngineFactory}. */
  readonly host: ShardHost;
  /** The blob store the host hydrates from. */
  readonly blobs: BlobStore;
  /**
   * Sends a raw request in another RPC version straight to the actor, to check that the
   * actor reads version N−1 and refuses others. Absent when the host has no wire.
   */
  readonly rawRequest?: (ref: ShardRef, request: Record<string, unknown>) => Promise<unknown>;
}

const json = (value: unknown): Uint8Array => utf8(JSON.stringify(value));
const parse = (bytes: Uint8Array): unknown => JSON.parse(fromUtf8(bytes)) as unknown;

/**
 * The ShardHost contract. The host must run the probe engine from `@kiwi/ports/testing`.
 * Each test uses its own corpus name, so `make` may return a shared host.
 */
export function describeShardHost(
  name: string,
  make: () => Promise<ShardHostHarness> | ShardHostHarness,
): void {
  describe(`ShardHost conformance: ${name}`, () => {
    const setup = async (): Promise<{
      harness: ShardHostHarness;
      shard: ShardClient;
      ref: ShardRef;
    }> => {
      const harness = await make();
      const ref = { corpus: uniqueName("corpus"), shard: 3 };
      return { harness, ref, shard: harness.host.shard(ref) };
    };

    const segment = async (
      blobs: BlobStore,
      size: number,
      seed = 0,
    ): Promise<{ key: string; bytes: Uint8Array }> => {
      const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed) % 256);
      return { key: await putContentAddressed(blobs, "segments/", bytes), bytes };
    };

    it("starts empty", async () => {
      const { shard } = await setup();
      expect(await shard.status()).toEqual({
        manifest: null,
        generation: 0,
        segments: [],
        hydrated: [],
        memtableRows: 0,
        memtableStale: 0,
        stamp: null,
        auditSeq: 0,
        auditChain: GENESIS_CHAIN,
      });
    });

    it("hydrates segments, skipping those present, and serves block reads", async () => {
      const { harness, shard } = await setup();
      const big = await segment(harness.blobs, BLOCK_SIZE * 2 + 777, 1);
      const small = await segment(harness.blobs, 10, 2);
      const first = await shard.hydrate([big.key, small.key, big.key]);
      expect([...first.fetched].sort()).toEqual([big.key, small.key].sort());
      expect(first.bytes).toBe(big.bytes.byteLength + 10);
      const second = await shard.hydrate([big.key]);
      expect(second).toEqual({ fetched: [], present: [big.key], bytes: 0 });
      await shard.activate("manifests/m1", 1, [big.key, small.key]);
      for (const [offset, length] of [
        [0, 5],
        [BLOCK_SIZE - 3, 10],
        [BLOCK_SIZE * 2 + 700, 77],
        [0, big.bytes.byteLength],
      ] as const) {
        const read = await shard.query(
          "manifests/m1",
          "read",
          json({ segment: big.key, offset, length }),
        );
        expect(read).toEqual(big.bytes.subarray(offset, offset + length));
      }
      expect(
        parse(await shard.query("manifests/m1", "size", json({ segment: small.key }))),
      ).toEqual({ size: 10 });
    });

    it("hydrates an empty segment", async () => {
      const { harness, shard } = await setup();
      const empty = await segment(harness.blobs, 0);
      await shard.hydrate([empty.key]);
      await shard.activate("manifests/e", 2, [empty.key]);
      expect(parse(await shard.query("manifests/e", "size", json({ segment: empty.key })))).toEqual(
        { size: 0 },
      );
    });

    it("refuses reads outside a segment or of inactive segments", async () => {
      const { harness, shard } = await setup();
      const a = await segment(harness.blobs, 100);
      const b = await segment(harness.blobs, 100, 9);
      await shard.hydrate([a.key, b.key]);
      await shard.activate("manifests/m", 3, [a.key]);
      await expect(
        shard.query("manifests/m", "read", json({ segment: a.key, offset: 90, length: 20 })),
      ).rejects.toThrow();
      await expect(
        shard.query("manifests/m", "read", json({ segment: b.key, offset: 0, length: 1 })),
      ).rejects.toSatisfy((e) => isPortError(e, "not_found"));
    });

    it("refuses a hydration whose bytes do not match the key's hash", async () => {
      const { harness, shard } = await setup();
      const key = `segments/${sha256Hex(utf8("expected"))}`;
      await harness.blobs.put(key, utf8("tampered"));
      await expect(shard.hydrate([key])).rejects.toSatisfy((e) => isPortError(e, "integrity"));
      expect((await shard.status()).hydrated).toEqual([]);
      await expect(shard.hydrate([`segments/${"f".repeat(64)}`])).rejects.toSatisfy((e) =>
        isPortError(e, "not_found"),
      );
      // An engine segment (`<id>.seg`) is addressed by BLAKE3.
      const engineKey = `segments/${blake3Hex(utf8("expected"))}.seg`;
      await harness.blobs.put(engineKey, utf8("tampered"));
      await expect(shard.hydrate([engineKey])).rejects.toSatisfy((e) =>
        isPortError(e, "integrity"),
      );
      const good = `segments/${blake3Hex(utf8("an engine segment"))}.seg`;
      await harness.blobs.put(good, utf8("an engine segment"));
      expect((await shard.hydrate([good])).fetched).toEqual([good]);
    });

    it("hydrates concurrently without duplicating blocks", async () => {
      const { harness, shard } = await setup();
      const seg = await segment(harness.blobs, BLOCK_SIZE * 3 + 1);
      const reports = await Promise.all([
        shard.hydrate([seg.key]),
        shard.hydrate([seg.key]),
        shard.hydrate([seg.key]),
      ]);
      expect(reports.flatMap((r) => r.fetched)).toEqual([seg.key]);
      await shard.activate("manifests/c", 4, [seg.key]);
      const all = await shard.query(
        "manifests/c",
        "read",
        json({ segment: seg.key, offset: 0, length: seg.bytes.byteLength }),
      );
      expect(all).toEqual(seg.bytes);
    });

    it("activates only hydrated segments and evicts the others", async () => {
      const { harness, shard } = await setup();
      const a = await segment(harness.blobs, 50, 1);
      const b = await segment(harness.blobs, 50, 2);
      await expect(shard.activate("manifests/x", 5, [a.key])).rejects.toSatisfy((e) =>
        isPortError(e, "not_found"),
      );
      await shard.hydrate([a.key, b.key]);
      const status = await shard.activate("manifests/x", 6, [a.key]);
      expect(status.manifest).toBe("manifests/x");
      expect(status.segments).toEqual([a.key]);
      expect(status.hydrated).toEqual([a.key]);
    });

    it("serves only the active manifest", async () => {
      const { harness, shard } = await setup();
      const a = await segment(harness.blobs, 20, 1);
      await expect(shard.query("manifests/none", "manifest", new Uint8Array())).rejects.toSatisfy(
        (e) => isPortError(e, "stale_manifest"),
      );
      await shard.hydrate([a.key]);
      await shard.activate("manifests/one", 7, [a.key]);
      expect(fromUtf8(await shard.query("manifests/one", "manifest", new Uint8Array()))).toBe(
        "manifests/one",
      );
      await shard.activate("manifests/two", 8, [a.key]);
      await expect(shard.query("manifests/one", "manifest", new Uint8Array())).rejects.toSatisfy(
        (e) => isPortError(e, "stale_manifest"),
      );
      expect(fromUtf8(await shard.query("manifests/two", "manifest", new Uint8Array()))).toBe(
        "manifests/two",
      );
      expect(parse(await shard.query("manifests/two", "segments", new Uint8Array()))).toEqual([
        a.key,
      ]);
    });

    it("runs a read on the shard only for the active manifest, and only when it can", async () => {
      const { harness, shard } = await setup();
      const a = await segment(harness.blobs, 20, 1);
      await expect(shard.run("manifests/none", {}, null)).rejects.toSatisfy((e) =>
        isPortError(e, "stale_manifest"),
      );
      await shard.hydrate([a.key]);
      await shard.activate("manifests/one", 7, [a.key]);
      // The suite's engine answers operations, not whole runs: the caller asks round by round.
      await expect(shard.run("manifests/one", {}, ["a query"])).rejects.toSatisfy((e) =>
        isPortError(e, "unsupported"),
      );
      expect(fromUtf8(await shard.query("manifests/one", "manifest", new Uint8Array()))).toBe(
        "manifests/one",
      );
    });

    it("refuses an older activation and changes nothing", async () => {
      const { harness, shard } = await setup();
      const a = await segment(harness.blobs, 30, 1);
      const b = await segment(harness.blobs, 30, 2);
      await shard.hydrate([a.key, b.key]);
      await shard.activate("manifests/new", 5, [b.key]);
      await shard.hydrate([a.key]);
      await expect(shard.activate("manifests/old", 4, [a.key])).rejects.toSatisfy((e) =>
        isPortError(e, "superseded"),
      );
      await expect(shard.activate("manifests/other", 5, [a.key])).rejects.toSatisfy((e) =>
        isPortError(e, "superseded"),
      );
      const status = await shard.activate("manifests/new", 5, [b.key]);
      expect(status).toMatchObject({ manifest: "manifests/new", generation: 5, segments: [b.key] });
      expect(fromUtf8(await shard.query("manifests/new", "manifest", new Uint8Array()))).toBe(
        "manifests/new",
      );
      const read = await shard.query(
        "manifests/new",
        "read",
        json({ segment: b.key, offset: 0, length: 30 }),
      );
      expect(read).toEqual(b.bytes);
    });

    it("passes engine errors through and stays usable", async () => {
      const { harness, shard } = await setup();
      const a = await segment(harness.blobs, 20);
      await shard.hydrate([a.key]);
      await shard.activate("manifests/f", 9, [a.key]);
      await expect(shard.query("manifests/f", "fail", new Uint8Array())).rejects.toThrow();
      await expect(shard.query("manifests/f", "Bad-Op", new Uint8Array())).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      expect(fromUtf8(await shard.query("manifests/f", "manifest", new Uint8Array()))).toBe(
        "manifests/f",
      );
    });

    it("applies record writes by monotonic version and exposes them to the engine", async () => {
      const { harness, shard } = await setup();
      const a = await segment(harness.blobs, 1);
      await shard.hydrate([a.key]);
      await shard.activate("manifests/r", 10, [a.key]);
      expect(
        await shard.ingest([
          { op: "upsert", path: "rec/a", version: 2, body: utf8("a2") },
          { op: "upsert", path: "rec/b", version: 1, body: utf8("b1"), vector: utf8("vb1") },
          { op: "upsert", path: "rec/a", version: 1, body: utf8("a1") },
        ]),
      ).toEqual({ applied: 2, ignored: 1 });
      expect(
        await shard.ingest([{ op: "upsert", path: "rec/a", version: 2, body: utf8("again") }]),
      ).toEqual({
        applied: 0,
        ignored: 1,
      });
      expect(
        await shard.ingest([{ op: "vector", path: "rec/a", version: 2, vector: utf8("va2") }]),
      ).toEqual({
        applied: 1,
        ignored: 0,
      });
      expect(
        await shard.ingest([{ op: "vector", path: "rec/a", version: 1, vector: utf8("stale") }]),
      ).toEqual({
        applied: 0,
        ignored: 1,
      });
      const version = async (): Promise<number> =>
        (
          parse(await shard.query("manifests/r", "memtable_version", new Uint8Array())) as {
            version: number;
          }
        ).version;
      const before = await version();
      expect(await shard.ingest([{ op: "delete", path: "rec/b", version: 3 }])).toEqual({
        applied: 1,
        ignored: 0,
      });
      // The memtable's version moves with every applied write, and only then.
      const after = await version();
      expect(after).toBeGreaterThan(before);
      await shard.ingest([{ op: "delete", path: "rec/b", version: 3 }]);
      expect(await version()).toBe(after);
      expect(parse(await shard.query("manifests/r", "memtable", new Uint8Array()))).toEqual([
        { path: "rec/a", version: 2, deleted: false, body: "a2", vector: "va2" },
        { path: "rec/b", version: 3, deleted: true, body: null, vector: null },
      ]);
      expect((await shard.status()).memtableRows).toBe(2);
    });

    it("refuses writes past the memtable's bytes as busy, until rows are flushed", async () => {
      const { harness, shard } = await setup();
      const body = new Uint8Array(1024 * 1024 - 1);
      const write = (n: number) => ({
        op: "upsert" as const,
        path: `big/${n}`,
        version: 1,
        body,
      });
      for (let n = 0; n < 8; n += 1) {
        expect(await shard.ingest([write(n)])).toEqual({ applied: 1, ignored: 0 });
      }
      await expect(shard.ingest([write(8)])).rejects.toSatisfy((e) => isPortError(e, "busy"));
      // A delete takes no room and is always taken.
      expect(await shard.ingest([{ op: "delete", path: "big/0", version: 2 }])).toEqual({
        applied: 1,
        ignored: 0,
      });
      const seg = await segment(harness.blobs, 1);
      await shard.hydrate([seg.key]);
      await shard.activate("manifests/drained", 3, [seg.key]);
      await shard.markFlushed(
        3,
        Array.from({ length: 4 }, (_, n) => ({ path: `big/${n + 1}`, version: 1 })),
      );
      expect(await shard.ingest([write(8)])).toEqual({ applied: 1, ignored: 0 });
    });

    it("shows only records compiled under the active stamp, and tells an engine what changed", async () => {
      const { harness, shard } = await setup();
      const stamp = (n: number) => n.toString(16).padStart(64, "0");
      const seg = await segment(harness.blobs, 1);
      await shard.hydrate([seg.key]);
      await shard.activate("manifests/s1", 1, [seg.key], stamp(1));
      const shown = async () =>
        (
          parse(await shard.query("manifests/s1", "memtable", new Uint8Array())) as {
            path: string;
          }[]
        ).map((row) => row.path);
      const changes = async (since: number) =>
        parse(await shard.query("manifests/s1", "memtable_changes", json({ since }))) as {
          rows: [string, number, boolean][];
          removed: string[];
          version: number;
        };
      const start = (await changes(0)).version;
      await shard.ingest([
        {
          op: "upsert",
          path: "r/a",
          version: 1,
          body: utf8("a"),
          stamp: stamp(1),
          source: utf8("A"),
        },
        { op: "upsert", path: "r/b", version: 1, body: utf8("b"), stamp: stamp(2) },
        { op: "upsert", path: "r/c", version: 1, body: utf8("c") },
        { op: "delete", path: "r/d", version: 1 },
      ]);
      // A record compiled under another stamp (or none) fails closed; a tombstone shows.
      expect(await shown()).toEqual(["r/a", "r/d"]);
      expect(await shard.status()).toMatchObject({ memtableStale: 2, stamp: stamp(1) });
      const first = await changes(start);
      expect(first.rows.map(([path]) => path)).toEqual(["r/a", "r/d"]);
      expect(first.removed.sort()).toEqual(["r/b", "r/c"]);
      // Compiled again under the active stamp, a record shows; flushed, it is removed.
      await shard.ingest([
        { op: "restamp", path: "r/b", version: 1, body: utf8("b2"), stamp: stamp(1) },
      ]);
      const second = await changes(first.version);
      expect(second.rows.map(([path]) => path)).toEqual(["r/b"]);
      expect(second.removed).toEqual([]);
      await shard.markFlushed(1, [{ path: "r/a", version: 1 }]);
      const third = await changes(second.version);
      expect(third).toMatchObject({ rows: [], removed: ["r/a"] });
      expect(await changes(third.version)).toMatchObject({ rows: [], removed: [] });
      const rows = await shard.memtable(null, 10);
      expect(rows.find((row) => row.path === "r/a")).toBeUndefined();
      expect(rows.find((row) => row.path === "r/b")?.stamp).toBe(stamp(1));
      expect(await shown()).toEqual(["r/b", "r/d"]);
    });

    it("pages the memtable and drops only rows flushed at their current version", async () => {
      const { harness, shard } = await setup();
      await shard.ingest(
        ["p/1", "p/2", "p/3"].map((path) => ({
          op: "upsert" as const,
          path,
          version: 1,
          body: utf8(path),
        })),
      );
      const first = await shard.memtable(null, 2);
      expect(first.map((row) => row.path)).toEqual(["p/1", "p/2"]);
      const rest = await shard.memtable("p/2", 2);
      expect(rest.map((row) => row.path)).toEqual(["p/3"]);
      await shard.ingest([{ op: "upsert", path: "p/2", version: 2, body: utf8("newer") }]);
      const seg = await segment(harness.blobs, 1);
      await shard.hydrate([seg.key]);
      await shard.activate("manifests/flushed", 7, [seg.key]);
      await expect(shard.markFlushed(8, [{ path: "p/1", version: 1 }])).rejects.toSatisfy((e) =>
        isPortError(e, "superseded"),
      );
      expect(
        await shard.markFlushed(7, [
          { path: "p/1", version: 1 },
          { path: "p/2", version: 1 },
        ]),
      ).toBe(1);
      expect((await shard.memtable(null, 10)).map((row) => [row.path, row.version])).toEqual([
        ["p/2", 2],
        ["p/3", 1],
      ]);
      // A flushed version stays the floor: replaying it is ignored.
      expect(
        await shard.ingest([{ op: "upsert", path: "p/1", version: 1, body: utf8("replay") }]),
      ).toEqual({
        applied: 0,
        ignored: 1,
      });
    });

    it("hash-chains audit batches that verify", async () => {
      const { shard } = await setup();
      const r1 = await shard.appendAudit([utf8("one"), utf8("two"), utf8("three")]);
      const r2 = await shard.appendAudit([utf8("four")]);
      expect(r1).toMatchObject({
        seq: 1,
        count: 3,
        prevChain: GENESIS_CHAIN,
        root: merkleRoot([utf8("one"), utf8("two"), utf8("three")]),
      });
      expect(r2).toMatchObject({ seq: 2, count: 1, prevChain: r1.chain });
      const batches = await shard.auditBatches(0, 10);
      expect(batches.map((b) => b.seq)).toEqual([1, 2]);
      expect(batches[0]?.records.map(fromUtf8)).toEqual(["one", "two", "three"]);
      expect(verifyAuditBatches(batches, GENESIS_CHAIN, 1)).toBe(-1);
      expect((await shard.status()).auditSeq).toBe(2);
      expect(await shard.auditBatches(1, 10)).toHaveLength(1);
    });

    it("keeps the chain across a trim", async () => {
      const { shard } = await setup();
      const r1 = await shard.appendAudit([utf8("a")]);
      await shard.appendAudit([utf8("b")]);
      await expect(shard.trimAudit({ ...r1, chain: "f".repeat(64) })).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      expect(await shard.trimAudit(r1)).toBe(1);
      expect((await shard.auditBatches(0, 10)).map((b) => b.seq)).toEqual([2]);
      const r3 = await shard.appendAudit([utf8("c")]);
      expect(r3.seq).toBe(3);
      const status = await shard.status();
      expect(status.auditChain).toBe(r3.chain);
      expect(r1.seq).toBe(1);
    });

    it("chains concurrent audit appends without forks", async () => {
      const { shard } = await setup();
      const receipts = await Promise.all(
        Array.from({ length: 6 }, (_, i) => shard.appendAudit([utf8(`r${i}`)])),
      );
      expect(receipts.map((r) => r.seq).sort()).toEqual([1, 2, 3, 4, 5, 6]);
      expect(verifyAuditBatches(await shard.auditBatches(0, 10), GENESIS_CHAIN, 1)).toBe(-1);
    });

    it("refuses invalid arguments", async () => {
      const { harness, shard } = await setup();
      await expect(shard.appendAudit([])).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      await expect(shard.hydrate(["../x"])).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      await expect(shard.memtable(null, 0)).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      expect(() => harness.host.shard({ corpus: "bad name", shard: 0 })).toThrow();
      expect(() => harness.host.shard({ corpus: "ok", shard: -1 })).toThrow();
    });

    it("keeps shards of a corpus apart", async () => {
      const { harness, ref, shard } = await setup();
      const other = harness.host.shard({ corpus: ref.corpus, shard: ref.shard + 1 });
      await shard.ingest([{ op: "upsert", path: "only/here", version: 1, body: utf8("x") }]);
      await shard.appendAudit([utf8("x")]);
      expect((await other.status()).memtableRows).toBe(0);
      expect((await other.status()).auditSeq).toBe(0);
    });

    it("reads RPC version N−1 and refuses other versions", async () => {
      const { harness, ref } = await setup();
      if (harness.rawRequest === undefined) {
        return;
      }
      const { RPC_VERSION, RPC_READS } = await import("../rpc.js");
      for (const v of RPC_READS) {
        const ok = (await harness.rawRequest(ref, { v, ref, op: "status" })) as { ok: boolean };
        expect(ok.ok).toBe(true);
      }
      for (const v of [Math.max(...RPC_READS) + 1, Math.min(...RPC_READS) - 1]) {
        const refused = (await harness.rawRequest(ref, { v, ref, op: "status" })) as {
          ok: boolean;
          error?: { code: string };
        };
        expect(refused.ok).toBe(false);
        expect(refused.error?.code).toBe("rpc_version");
      }
      const elsewhere = { corpus: ref.corpus, shard: ref.shard + 7 };
      const misrouted = (await harness.rawRequest(ref, {
        v: RPC_VERSION,
        ref: elsewhere,
        op: "status",
      })) as {
        ok: boolean;
        error?: { code: string };
      };
      expect(misrouted.error?.code).toBe("misrouted");
    });
  });
}
