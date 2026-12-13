import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  BLOCK_SIZE,
  CoordinatorCore,
  JobStore,
  LostClaimError,
  PortError,
  RPC_ADDED_OPERATIONS,
  RPC_V1_OPERATIONS,
  RPC_VERSION,
  ShardCore,
  SqlJobRunner,
  SqlOutbox,
  mintToken,
  putContentAddressed,
  utf8,
  type BlobStore,
  type CoordinatorRequest,
  type EventEnvelope,
  type JobDefinition,
  type ShardRequest,
  type SqlRow,
  type SqlStore,
  type SqlValue,
} from "../src/index.js";
import { ManualClock, ProbeEngineFactory, SeededRandom } from "../src/testing/index.js";

/** A minimal SqlStore over node:sqlite for testing the cores directly. */
class TestSql implements SqlStore {
  readonly db = new DatabaseSync(":memory:");

  exec(sql: string, ...params: readonly SqlValue[]): SqlRow[] {
    return this.db.prepare(sql).all(...params) as SqlRow[];
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("SAVEPOINT t");
    try {
      const result = fn();
      this.db.exec("RELEASE t");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO t; RELEASE t");
      throw error;
    }
  }
}

class MemoryBlobs implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.objects.set(key, bytes.slice());
    return { written: true };
  }
  async get(key: string, range?: { offset: number; length: number }) {
    const object = this.objects.get(key);
    if (object === undefined) return null;
    return range === undefined
      ? object.slice()
      : object.slice(range.offset, range.offset + range.length);
  }
  async head(key: string) {
    const object = this.objects.get(key);
    return object === undefined ? null : { size: object.byteLength };
  }
  async list() {
    return { keys: [] };
  }
  async delete() {}
}

describe("shard block reads", () => {
  it("refuse a range whose blocks are missing or damaged instead of reading zeros", async () => {
    const sql = new TestSql();
    const blobs = new MemoryBlobs();
    const core = new ShardCore(sql, blobs, new ProbeEngineFactory());
    await core.dispatch({ v: RPC_VERSION, ref: { corpus: "c", shard: 0 }, op: "status" });
    const bytes = Uint8Array.from({ length: BLOCK_SIZE * 3 }, (_, i) => i % 7);
    const key = await putContentAddressed(blobs, "segments/", bytes);
    await core.hydrate([key]);
    core.activate("manifests/m", 1, [key]);
    const read = (offset: number, length: number): Promise<Uint8Array> =>
      core.query("manifests/m", "read", utf8(JSON.stringify({ segment: key, offset, length })));
    expect(await read(BLOCK_SIZE - 1, 2)).toEqual(bytes.subarray(BLOCK_SIZE - 1, BLOCK_SIZE + 1));
    sql.exec("DELETE FROM blocks WHERE segment = ? AND idx = 1", key);
    await expect(read(BLOCK_SIZE - 1, 2)).rejects.toThrow(PortError);
    expect(await read(0, 10)).toEqual(bytes.subarray(0, 10));
    sql.exec("UPDATE blocks SET data = ? WHERE segment = ? AND idx = 2", new Uint8Array(10), key);
    await expect(read(BLOCK_SIZE * 2, 5)).rejects.toThrow(PortError);
  });
});

describe("job claims", () => {
  const job = (fn: JobDefinition["run"]): JobDefinition[] => [
    { kind: "work", retries: { limit: 0, delayMs: 0, backoff: "constant" }, run: fn },
  ];

  it("refuse every write of a run that lost its claim", () => {
    const clock = new ManualClock();
    const store = new JobStore(new TestSql(), clock);
    store.create("work", "j1", null);
    const first = store.claim("w1", 1_000);
    expect(first).not.toBeNull();
    clock.advance(1_001);
    const second = store.claim("w2", 1_000);
    expect(second?.claim).not.toBe(first?.claim);
    if (first === null || second === null) return;
    expect(store.renew(first, 1_000)).toBe(false);
    expect(() => store.beginAttempt(first, "s")).toThrow(LostClaimError);
    expect(() => store.completeStep(first, "s", "out")).toThrow(LostClaimError);
    expect(store.finish(first, { output: "late" })).toBe(false);
    expect(store.finish(second, { output: "mine" })).toBe(true);
    expect(store.get("j1")).toMatchObject({ state: "succeeded", output: "mine" });
  });

  it("does not renew an expired lease", () => {
    const clock = new ManualClock();
    const store = new JobStore(new TestSql(), clock);
    store.create("work", "j2", null);
    const claimed = store.claim("w1", 1_000);
    clock.advance(1_500);
    expect(claimed === null ? true : store.renew(claimed, 1_000)).toBe(false);
  });

  it("fails a job that keeps losing its lease after maxRuns", () => {
    const clock = new ManualClock();
    const store = new JobStore(new TestSql(), clock, 3);
    store.create("work", "j3", null);
    for (let run = 1; run <= 3; run++) {
      expect(store.claim(`w${run}`, 1_000)).not.toBeNull();
      clock.advance(1_001);
    }
    expect(store.claim("w4", 1_000)).toBeNull();
    expect(store.get("j3")).toMatchObject({ state: "failed" });
    expect(store.get("j3")?.error).toContain("abandoned after 3 runs");
  });

  it("stops a run at its next step once another run took the job", async () => {
    const clock = new ManualClock();
    const sql = new TestSql();
    const store = new JobStore(sql, clock);
    const ran: string[] = [];
    const runner = new SqlJobRunner(
      store,
      job(async (_input, context) => {
        await context.step("one", async () => {
          ran.push("one");
          // Meanwhile the lease runs out and another worker claims the job.
          clock.advance(120_000);
          expect(store.claim("thief", 60_000)).not.toBeNull();
          return "1";
        });
        await context.step("two", async () => {
          ran.push("two");
          return "2";
        });
        return "done";
      }),
      { worker: "slow" },
    );
    await runner.start("work", "j4", null);
    await runner.runOne();
    expect(ran).toEqual(["one"]);
    const steps = sql.exec("SELECT name, done FROM job_steps WHERE job_id = 'j4'");
    expect(steps).toEqual([{ name: "one", done: 0 }]);
    expect(await runner.status("j4")).toMatchObject({ state: "running" });
  });
});

describe("outbox consumers", () => {
  it("are replaced, dropping deliveries to a destination that is gone", async () => {
    const sql = new TestSql();
    const clock = new ManualClock();
    const seen: Record<string, string[]> = { a: [], b: [], c: [] };
    const consumer = (destination: string) => ({
      destination,
      topics: ["t"],
      deliver: async (events: readonly EventEnvelope[]) => {
        seen[destination]?.push(...events.map((event) => event.id));
      },
    });
    const outbox = new SqlOutbox(sql, clock, [consumer("a"), consumer("b")], async () => {});
    await outbox.publish("t", [{ id: "e1", data: 1 }]);
    outbox.reconfigure([consumer("b"), consumer("c")]);
    expect(outbox.pending()).toBe(1);
    await outbox.publish("t", [{ id: "e2", data: 2 }]);
    await outbox.deliverDue();
    expect(seen).toEqual({ a: [], b: ["e1", "e2"], c: ["e2"] });
    outbox.reconfigure([]);
    await outbox.publish("t", [{ id: "e3", data: 3 }]);
    expect(outbox.pending()).toBe(0);
  });
});

describe("the operations of 0.3.0 and those added since", () => {
  it("are every operation the actors answer, and nothing else", async () => {
    const ref = { corpus: "c", shard: 0 };
    const shard = new ShardCore(new TestSql(), new MemoryBlobs(), new ProbeEngineFactory());
    const coordinator = new CoordinatorCore(new TestSql(), new ManualClock(0));
    // An operation called without its arguments fails in it, which is not refusing it.
    const answered = (call: Promise<{ ok: boolean; error?: { message: string } }>) =>
      call.catch((error: unknown) => ({ ok: false, error: { message: String(error) } }));
    const unknown = (result: { ok: boolean; error?: { message: string } }): boolean =>
      !result.ok && /^unknown (shard|coordinator) operation$/.test(result.error?.message ?? "");
    for (const op of RPC_V1_OPERATIONS.shard) {
      const result = await answered(shard.dispatch({ v: RPC_VERSION, ref, op } as ShardRequest));
      expect(unknown(result), op).toBe(false);
    }
    for (const op of [
      ...RPC_V1_OPERATIONS.coordinator,
      ...RPC_ADDED_OPERATIONS.coordinator.map((added) => added.op),
    ]) {
      const result = await answered(
        coordinator.dispatch({ v: RPC_VERSION, corpus: "c", op } as CoordinatorRequest),
      );
      expect(unknown(result), op).toBe(false);
    }
    expect(
      unknown(
        await shard.dispatch({ v: RPC_VERSION, ref, op: "later" } as unknown as ShardRequest),
      ),
    ).toBe(true);
    expect(
      unknown(
        await coordinator.dispatch({
          v: RPC_VERSION,
          corpus: "c",
          op: "later",
        } as unknown as CoordinatorRequest),
      ),
    ).toBe(true);
  });
});

describe("agent tokens stored before issuers were recorded", () => {
  it("keep working, and rotate into the recorded scheme with the issuer the caller names", () => {
    const DAY = 86_400_000;
    const sql = new TestSql();
    const clock = new ManualClock(1_000 * DAY);
    const coordinator = new CoordinatorCore(sql, clock);
    const legacy = mintToken(new SeededRandom(1));
    // A row as the migration leaves one of version 6: the new columns NULL.
    sql.exec(
      "INSERT INTO tokens (id, secret_hash, owner, kind, scopes, created_at, expires_at) VALUES (?, ?, 'song-tau', 'agent', ?, ?, ?)",
      legacy.id,
      legacy.secretHash,
      JSON.stringify(["kiwi:client:abc", "kiwi:propose", "kiwi:read"]),
      clock.now(),
      clock.now() + 29 * DAY,
    );
    expect(coordinator.verifyToken(legacy.id, legacy.secretHash)).toMatchObject({
      owner: "song-tau",
      issuer: null,
      family: null,
    });
    clock.advance(DAY);
    const next = mintToken(new SeededRandom(2));
    const rotated = coordinator.rotateToken({
      id: legacy.id,
      successor: { id: next.id, secretHash: next.secretHash, expiresAt: clock.now() + 90 * DAY },
      issuer: "owner",
      overlapMs: DAY,
      intervalMs: DAY,
    });
    expect(rotated).toMatchObject({
      outcome: "rotated",
      token: {
        owner: "song-tau",
        issuer: "owner",
        family: legacy.id,
        scopes: ["kiwi:client:abc", "kiwi:propose", "kiwi:read"],
        expiresAt: clock.now() + 90 * DAY,
      },
      replaced: { family: legacy.id, successor: next.id, expiresAt: clock.now() + DAY },
    });
    expect(coordinator.verifyToken(legacy.id, legacy.secretHash)).not.toBeNull();
    expect(coordinator.verifyToken(next.id, next.secretHash)).not.toBeNull();
  });
});
