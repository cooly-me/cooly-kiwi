import { describe, expect, it } from "vitest";
import { GENESIS_CHAIN, sealBatch } from "../audit.js";
import { utf8 } from "../bytes.js";
import {
  gapKey,
  type CorpusClient,
  type CorpusCoordinator,
  type GapInput,
  type GapKind,
  type Lease,
} from "../coordinator.js";
import { isPortError } from "../errors.js";
import { mintToken, parseToken } from "../tokens.js";
import { SeededRandom, uniqueName } from "../testing/index.js";

export interface CoordinatorHarness {
  readonly coordinator: CorpusCoordinator;
  /** Moves the coordinator's clock forward (a manual clock, or real waiting). */
  advance(ms: number): Promise<void>;
  /** The coordinator's current time. */
  now(): number;
  /** Sends a raw request in another RPC version to a corpus's actor; absent without a wire. */
  readonly rawRequest?: (corpus: string, request: Record<string, unknown>) => Promise<unknown>;
}

const commit = (n: number): string => n.toString(16).padStart(40, "0");
const DAY = 86_400_000;

/** The CorpusCoordinator contract. Each test uses its own corpus. */
export function describeCorpusCoordinator(
  name: string,
  make: () => Promise<CoordinatorHarness> | CoordinatorHarness,
): void {
  describe(`CorpusCoordinator conformance: ${name}`, () => {
    const setup = async (): Promise<{
      harness: CoordinatorHarness;
      corpus: CorpusClient;
      corpusName: string;
    }> => {
      const harness = await make();
      const corpusName = uniqueName("corpus");
      return { harness, corpus: harness.coordinator.corpus(corpusName), corpusName };
    };

    const leased = async (corpus: CorpusClient): Promise<Lease> => {
      const lease = await corpus.acquireLease("builder-1", 60_000);
      if (lease === null) {
        throw new Error("the lease was not free");
      }
      return lease;
    };

    describe("lease", () => {
      it("grants one holder at a time, with a fresh fencing token on every acquire", async () => {
        const { corpus } = await setup();
        const a = await corpus.acquireLease("a", 60_000);
        expect(a?.holder).toBe("a");
        expect(await corpus.acquireLease("b", 60_000)).toBeNull();
        const again = await corpus.acquireLease("a", 60_000);
        expect(again?.token ?? 0).toBeGreaterThan(a?.token ?? 0);
        // Two processes that share a holder name cannot both write: the first one's lease
        // is gone once the second acquires.
        expect(a === null ? null : await corpus.renewLease(a, 60_000)).toBeNull();
        expect(again === null ? null : await corpus.renewLease(again, 60_000)).not.toBeNull();
      });

      it("frees an expired lease with a larger fencing token", async () => {
        const { harness, corpus } = await setup();
        const a = await corpus.acquireLease("a", 200);
        await harness.advance(350);
        const b = await corpus.acquireLease("b", 60_000);
        expect(b?.holder).toBe("b");
        expect(b?.token ?? 0).toBeGreaterThan(a?.token ?? 0);
        expect(a === null ? null : await corpus.renewLease(a, 60_000)).toBeNull();
      });

      it("renews and releases only the live lease", async () => {
        const { corpus } = await setup();
        const a = await leased(corpus);
        const renewed = await corpus.renewLease(a, 120_000);
        expect(renewed?.token).toBe(a.token);
        expect(renewed?.expiresAt ?? 0).toBeGreaterThan(a.expiresAt - 1);
        expect(await corpus.releaseLease({ ...a, token: a.token + 100 })).toBe(false);
        expect(await corpus.releaseLease(a)).toBe(true);
        expect(await corpus.acquireLease("other", 60_000)).not.toBeNull();
      });

      it("refuses invalid durations", async () => {
        const { corpus } = await setup();
        await expect(corpus.acquireLease("a", 10)).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
        await expect(corpus.acquireLease("", 60_000)).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
      });
    });

    describe("pointer", () => {
      it("publishes the first snapshot and then only descendants", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        expect(await corpus.head()).toBeNull();
        const first = await corpus.publish({
          lease,
          from: null,
          commit: commit(1),
          manifest: "manifests/1",
          lineage: [],
        });
        expect(first).toMatchObject({
          ok: true,
          pointer: { commit: commit(1), manifest: "manifests/1", generation: 1 },
        });
        const second = await corpus.publish({
          lease,
          from: commit(1),
          commit: commit(4),
          manifest: "manifests/4",
          lineage: [commit(3), commit(2), commit(1)],
        });
        expect(second).toMatchObject({ ok: true, pointer: { commit: commit(4), generation: 2 } });
        expect((await corpus.head())?.commit).toBe(commit(4));
      });

      it("refuses a stale base, a non-descendant and a missing lease", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        await corpus.publish({
          lease,
          from: null,
          commit: commit(1),
          manifest: "manifests/1",
          lineage: [],
        });
        const stale = await corpus.publish({
          lease,
          from: null,
          commit: commit(2),
          manifest: "manifests/2",
          lineage: [],
        });
        expect(stale).toMatchObject({ ok: false, reason: "conflict", head: { commit: commit(1) } });
        const unrelated = await corpus.publish({
          lease,
          from: commit(1),
          commit: commit(9),
          manifest: "manifests/9",
          lineage: [commit(8)],
        });
        expect(unrelated).toMatchObject({ ok: false, reason: "not_descendant" });
        const cyclic = await corpus.publish({
          lease,
          from: commit(1),
          commit: commit(5),
          manifest: "manifests/5",
          lineage: [commit(5), commit(1)],
        });
        expect(cyclic).toMatchObject({ ok: false, reason: "not_descendant" });
        const noLease = await corpus.publish({
          lease: { ...lease, token: lease.token + 1 },
          from: commit(1),
          commit: commit(2),
          manifest: "manifests/2",
          lineage: [commit(1)],
        });
        expect(noLease).toMatchObject({ ok: false, reason: "lease" });
        expect((await corpus.head())?.generation).toBe(1);
      });

      it("refuses to go back to a commit published earlier, except by re-rooting", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        await corpus.publish({
          lease,
          from: null,
          commit: commit(1),
          manifest: "manifests/1",
          lineage: [],
        });
        await corpus.publish({
          lease,
          from: commit(1),
          commit: commit(2),
          manifest: "manifests/2",
          lineage: [commit(1)],
        });
        const back = await corpus.publish({
          lease,
          from: commit(2),
          commit: commit(1),
          manifest: "manifests/1b",
          lineage: [commit(2)],
        });
        expect(back).toMatchObject({ ok: false, reason: "not_descendant" });
        const rerooted = await corpus.reroot({
          lease,
          from: commit(2),
          commit: commit(1),
          manifest: "manifests/1c",
          reason: "revert",
        });
        expect(rerooted).toMatchObject({ ok: true, pointer: { commit: commit(1), generation: 3 } });
      });

      it("republishes the served commit with a new manifest", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        await corpus.publish({
          lease,
          from: null,
          commit: commit(1),
          manifest: "manifests/a",
          lineage: [],
        });
        const again = await corpus.publish({
          lease,
          from: commit(1),
          commit: commit(1),
          manifest: "manifests/b",
          lineage: [],
        });
        expect(again).toMatchObject({
          ok: true,
          pointer: { generation: 2, manifest: "manifests/b" },
        });
        expect(await corpus.manifestOf(commit(1))).toBe("manifests/b");
      });

      it("refuses publishing after the lease expired", async () => {
        const { harness, corpus } = await setup();
        const lease = await corpus.acquireLease("slow", 200);
        await harness.advance(350);
        expect(lease).not.toBeNull();
        const late =
          lease === null
            ? null
            : await corpus.publish({
                lease,
                from: null,
                commit: commit(1),
                manifest: "manifests/1",
                lineage: [],
              });
        expect(late).toMatchObject({ ok: false, reason: "lease" });
      });

      it("re-roots explicitly", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        await corpus.publish({
          lease,
          from: null,
          commit: commit(1),
          manifest: "manifests/1",
          lineage: [],
        });
        const rerooted = await corpus.reroot({
          lease,
          from: commit(1),
          commit: commit(7),
          manifest: "manifests/7",
          reason: "force-push",
        });
        expect(rerooted).toMatchObject({ ok: true, pointer: { commit: commit(7), generation: 2 } });
        const conflict = await corpus.reroot({
          lease,
          from: commit(1),
          commit: commit(8),
          manifest: "manifests/8",
          reason: "x",
        });
        expect(conflict).toMatchObject({ ok: false, reason: "conflict" });
      });

      it("resolves commits to manifests and lists history newest first", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        let from: string | null = null;
        for (let n = 1; n <= 5; n++) {
          const result = await corpus.publish({
            lease,
            from,
            commit: commit(n),
            manifest: `manifests/${n}`,
            lineage: from === null ? [] : [from],
          });
          expect(result.ok).toBe(true);
          from = commit(n);
        }
        expect(await corpus.manifestOf(commit(3))).toBe("manifests/3");
        expect(await corpus.manifestOf(commit(99))).toBeNull();
        expect((await corpus.history(null, 2)).map((p) => p.generation)).toEqual([5, 4]);
        expect((await corpus.history(4, 10)).map((p) => p.generation)).toEqual([3, 2, 1]);
      });

      it("resolves a rev along the served lineage only, since the last reroot", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        // Two commits sharing a seven-digit prefix, then a force-push to another branch.
        const a = `abcdef1${"0".repeat(33)}`;
        const b = `abcdef1${"1".repeat(33)}`;
        const c = `abcdef2${"2".repeat(33)}`;
        await corpus.publish({
          lease,
          from: null,
          commit: a,
          manifest: "manifests/a",
          lineage: [],
        });
        await corpus.publish({ lease, from: a, commit: b, manifest: "manifests/b", lineage: [a] });
        expect(await corpus.resolveRev("abcdef1")).toBeNull();
        expect(await corpus.resolveRev(a.slice(0, 12))).toEqual({
          commit: a,
          manifest: "manifests/a",
        });
        expect(await corpus.resolveRev(b)).toEqual({ commit: b, manifest: "manifests/b" });
        await corpus.reroot({ lease, from: b, commit: c, manifest: "manifests/c", reason: "x" });
        // The branch the force-push left is no longer cited; the new lineage is.
        expect(await corpus.resolveRev(a.slice(0, 12))).toBeNull();
        expect(await corpus.resolveRev(b)).toBeNull();
        expect(await corpus.resolveRev("abcdef2")).toEqual({ commit: c, manifest: "manifests/c" });
        await expect(corpus.resolveRev("ABCDEF2")).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
        // However often one commit was published since, a second commit of the prefix still
        // makes it ambiguous: every pointer of the lineage counts.
        const d = `abcdef2${"3".repeat(33)}`;
        await corpus.publish({ lease, from: c, commit: d, manifest: "manifests/d", lineage: [c] });
        for (let round = 0; round < 70; round += 1) {
          const published = await corpus.publish({
            lease,
            from: d,
            commit: d,
            manifest: `manifests/d${round}`,
            lineage: [],
          });
          expect(published.ok).toBe(true);
        }
        expect(await corpus.resolveRev("abcdef2")).toBeNull();
        expect(await corpus.resolveRev(d.slice(0, 12))).toEqual({
          commit: d,
          manifest: "manifests/d69",
        });
        expect(await corpus.resolveRev(c.slice(0, 12))).toEqual({
          commit: c,
          manifest: "manifests/c",
        });
      });

      it("lets one of two racing writers publish", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        await corpus.publish({
          lease,
          from: null,
          commit: commit(1),
          manifest: "manifests/1",
          lineage: [],
        });
        const results = await Promise.all(
          [2, 3].map((n) =>
            corpus.publish({
              lease,
              from: commit(1),
              commit: commit(n),
              manifest: `manifests/${n}`,
              lineage: [commit(1)],
            }),
          ),
        );
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.filter((r) => !r.ok)[0]).toMatchObject({ reason: "conflict" });
      });
    });

    describe("lint state and feedback", () => {
      it("carries the governance hash a publisher names on its pointer", async () => {
        const { corpus } = await setup();
        const lease = await leased(corpus);
        const governance = "a".repeat(64);
        const first = await corpus.publish({
          lease,
          from: null,
          commit: commit(1),
          manifest: "manifests/1",
          lineage: [],
          governance,
        });
        expect(first).toMatchObject({ ok: true, pointer: { governance } });
        expect((await corpus.head())?.governance).toBe(governance);
        await corpus.publish({
          lease,
          from: commit(1),
          commit: commit(2),
          manifest: "manifests/2",
          lineage: [commit(1)],
        });
        expect((await corpus.head())?.governance).toBeNull();
        await expect(
          corpus.publish({
            lease,
            from: commit(2),
            commit: commit(3),
            manifest: "manifests/3",
            lineage: [commit(2)],
            governance: "not a hash",
          }),
        ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
      });

      it("keeps an audit note once per key", async () => {
        const { corpus } = await setup();
        expect(await corpus.note("call-1")).toBeNull();
        expect(await corpus.putNote("call-1", "a hidden conflict", "ab".repeat(16))).toBe(true);
        expect(await corpus.putNote("call-1", "another", "cd".repeat(16))).toBe(false);
        expect(await corpus.note("call-1")).toMatchObject({
          note: "a hidden conflict",
          nonce: "ab".repeat(16),
        });
        await expect(corpus.putNote("call-2", "x", "not hex")).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
      });

      it("stores lint state per manifest", async () => {
        const { corpus } = await setup();
        expect(await corpus.lintState("manifests/1")).toBeNull();
        await corpus.putLintState("manifests/1", "lint/a");
        await corpus.putLintState("manifests/1", "lint/b");
        expect(await corpus.lintState("manifests/1")).toBe("lint/b");
      });

      it("records feedback once per id, in order", async () => {
        const { corpus } = await setup();
        expect(
          await corpus.addFeedback({ id: "f1", principal: "alice", data: { helpful: true } }),
        ).toBe(true);
        expect(
          await corpus.addFeedback({ id: "f1", principal: "alice", data: { helpful: false } }),
        ).toBe(false);
        await corpus.addFeedback({ id: "f2", principal: "bob", data: ["x", 1, null] });
        const all = await corpus.listFeedback(null, 10);
        expect(all.map((f) => [f.id, f.principal, f.data])).toEqual([
          ["f1", "alice", { helpful: true }],
          ["f2", "bob", ["x", 1, null]],
        ]);
        expect((await corpus.listFeedback("f1", 10)).map((f) => f.id)).toEqual(["f2"]);
      });

      it("counts each gap occurrence once, one gap per folded query, uniting the askers' views", async () => {
        const { corpus } = await setup();
        const a = "a".repeat(32);
        const b = "b".repeat(32);
        const gap = (id: string, query: string, kind: GapKind, classes: string[]): GapInput => ({
          id,
          key: gapKey(query),
          query,
          kind,
          classes,
          snapshot: "c1",
        });
        expect(
          await corpus.addGaps([
            gap("call-1:0", "Refund  Policy", "no_results", [a]),
            gap("call-1:1", "payout window", "no_results", [a]),
          ]),
        ).toBe(2);
        // The same occurrence again counts nothing; another asker's view is united.
        expect(
          await corpus.addGaps([
            gap("call-1:0", "Refund  Policy", "no_results", [a]),
            gap("call-2", "refund policy", "missing", [b]),
          ]),
        ).toBe(1);
        const all = await corpus.listGaps(0, 10);
        expect(all.map((g) => [g.key, g.query, g.counts, g.classes])).toEqual([
          ["refund policy", "refund policy", { missing: 1, wrong: 0, no_results: 1 }, [a, b]],
          ["payout window", "payout window", { missing: 0, wrong: 0, no_results: 1 }, [a]],
        ]);
        expect((await corpus.listGaps(all[0]?.seq ?? 0, 10)).map((g) => g.key)).toEqual([
          "payout window",
        ]);
        await expect(
          corpus.addGaps([gap("x", "q", "no_results", ["not-a-class"])]),
        ).rejects.toThrow();
      });
    });

    describe("tokens and the deny-list", () => {
      it("verifies only the right secret of a live token and records its use", async () => {
        const { harness, corpus } = await setup();
        const minted = mintToken(new SeededRandom(7));
        const now = harness.now();
        expect(
          await corpus.putToken({
            id: minted.id,
            secretHash: minted.secretHash,
            owner: "alice",
            kind: "personal",
            scopes: ["kiwi:read", "kiwi:ingest:crm"],
            expiresAt: now + 30 * DAY,
          }),
        ).toBe(true);
        expect(
          await corpus.putToken({
            id: minted.id,
            secretHash: minted.secretHash,
            owner: "x",
            kind: "agent",
            scopes: ["kiwi:read"],
            expiresAt: now + DAY,
          }),
        ).toBe(false);
        const presented = parseToken(minted.token);
        expect(presented?.id).toBe(minted.id);
        const record = await corpus.verifyToken(minted.id, presented?.secretHash ?? "");
        expect(record).toMatchObject({
          id: minted.id,
          owner: "alice",
          kind: "personal",
          scopes: ["kiwi:read", "kiwi:ingest:crm"],
          revokedAt: null,
        });
        expect(record?.lastUsedAt).not.toBeNull();
        expect(await corpus.verifyToken(minted.id, "0".repeat(64))).toBeNull();
        expect(await corpus.verifyToken("f".repeat(24), presented?.secretHash ?? "")).toBeNull();
      });

      it("revokes at once, through the deny-list", async () => {
        const { harness, corpus } = await setup();
        const minted = mintToken(new SeededRandom(8));
        await corpus.putToken({
          id: minted.id,
          secretHash: minted.secretHash,
          owner: "bot",
          kind: "agent",
          scopes: ["kiwi:read"],
          expiresAt: harness.now() + DAY,
        });
        expect(await corpus.revokeToken(minted.id)).toBe(true);
        expect(await corpus.verifyToken(minted.id, minted.secretHash)).toBeNull();
        expect(await corpus.denied([`token:${minted.id}`, "principal:bob"])).toEqual([
          `token:${minted.id}`,
        ]);
        expect(await corpus.revokeToken("a".repeat(24))).toBe(false);
        const listed = await corpus.listTokens("bot");
        expect(listed).toHaveLength(1);
        expect(listed[0]?.revokedAt).not.toBeNull();
        expect(await corpus.listTokens("nobody")).toEqual([]);
      });

      it("stops accepting a token when it expires", async () => {
        const { harness, corpus } = await setup();
        const minted = mintToken(new SeededRandom(9));
        await corpus.putToken({
          id: minted.id,
          secretHash: minted.secretHash,
          owner: "a",
          kind: "agent",
          scopes: ["kiwi:read"],
          expiresAt: harness.now() + 300,
        });
        await harness.advance(450);
        expect(await corpus.verifyToken(minted.id, minted.secretHash)).toBeNull();
      });

      it("refuses malformed tokens and personal tokens over 90 days", async () => {
        const { harness, corpus } = await setup();
        const minted = mintToken(new SeededRandom(10));
        const base = {
          id: minted.id,
          secretHash: minted.secretHash,
          owner: "a",
          scopes: ["kiwi:read"],
        };
        await expect(
          corpus.putToken({ ...base, kind: "personal", expiresAt: harness.now() + 91 * DAY }),
        ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
        await expect(
          corpus.putToken({
            ...base,
            kind: "agent",
            scopes: ["admin"],
            expiresAt: harness.now() + DAY,
          }),
        ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
        await expect(
          corpus.putToken({ ...base, kind: "agent", expiresAt: harness.now() - 1 }),
        ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
        expect(parseToken("kiwi_short_secret")).toBeNull();
      });

      describe("agent tokens' issuers and rotation", () => {
        /** An agent token of `bot`, issued by `owner` through a grant, living `days` days. */
        const agentToken = async (
          harness: CoordinatorHarness,
          corpus: CorpusClient,
          seed: number,
          issued: { issuer?: string | null; issuedVia?: string | null } = {
            issuer: "owner",
            issuedVia: "grant:g1",
          },
        ) => {
          const minted = mintToken(new SeededRandom(seed));
          await corpus.putToken({
            id: minted.id,
            secretHash: minted.secretHash,
            owner: "bot",
            kind: "agent",
            scopes: ["kiwi:client:abc", "kiwi:read"],
            expiresAt: harness.now() + 30 * DAY,
            ...issued,
          });
          return minted;
        };
        const rotation = (
          id: string,
          seed: number,
          harness: CoordinatorHarness,
          options: { issuer?: string | null; overlapMs?: number; intervalMs?: number } = {},
        ) => {
          const next = mintToken(new SeededRandom(seed));
          return {
            next,
            input: {
              id,
              successor: {
                id: next.id,
                secretHash: next.secretHash,
                expiresAt: harness.now() + 90 * DAY,
              },
              issuer: options.issuer ?? null,
              overlapMs: options.overlapMs ?? DAY,
              intervalMs: options.intervalMs ?? 0,
            },
          };
        };

        it("records an agent token's issuer and the credential it was issued through", async () => {
          const { harness, corpus } = await setup();
          const minted = await agentToken(harness, corpus, 20);
          const [listed] = await corpus.listTokens("bot");
          expect(listed).toMatchObject({
            id: minted.id,
            issuer: "owner",
            issuedVia: "grant:g1",
            family: minted.id,
            rotatedAt: null,
            successor: null,
          });
          expect(await corpus.verifyToken(minted.id, minted.secretHash)).toMatchObject({
            issuer: "owner",
            issuedVia: "grant:g1",
          });
          const personal = mintToken(new SeededRandom(21));
          await expect(
            corpus.putToken({
              id: personal.id,
              secretHash: personal.secretHash,
              owner: "alice",
              kind: "personal",
              scopes: ["kiwi:read"],
              expiresAt: harness.now() + DAY,
              issuer: "owner",
            }),
          ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
          await expect(
            agentToken(harness, corpus, 22, { issuer: "owner", issuedVia: "somewhere" }),
          ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
        });

        it("rotates a token into a successor that keeps it all, and retires the old one after the overlap", async () => {
          const { harness, corpus } = await setup();
          const old = await agentToken(harness, corpus, 23);
          const { next, input } = rotation(old.id, 24, harness, { overlapMs: 300 });
          const rotated = await corpus.rotateToken(input);
          if (rotated.outcome !== "rotated") {
            throw new Error(`not rotated: ${rotated.outcome}`);
          }
          expect(rotated.token).toMatchObject({
            id: next.id,
            owner: "bot",
            kind: "agent",
            scopes: ["kiwi:client:abc", "kiwi:read"],
            issuer: "owner",
            issuedVia: "grant:g1",
            family: old.id,
            expiresAt: input.successor.expiresAt,
          });
          expect(rotated.replaced).toMatchObject({ id: old.id, successor: next.id });
          expect(rotated.replaced.expiresAt).toBeLessThanOrEqual(harness.now() + 300);
          // In flight, the old token still works; the new one works at once.
          expect(await corpus.verifyToken(old.id, old.secretHash)).not.toBeNull();
          expect(await corpus.verifyToken(next.id, next.secretHash)).not.toBeNull();
          await harness.advance(450);
          // Presented after it stopped, the old token is refused and said to be retired; a
          // stale holder is no theft, so its successor keeps working.
          const session = await corpus.session({ id: old.id, secretHash: old.secretHash });
          expect(session.token).toBeNull();
          expect(session.retired).toEqual({
            token: old.id,
            owner: "bot",
            family: old.id,
            rotatedAt: rotated.replaced.rotatedAt,
            successor: next.id,
            successorUsed: true,
          });
          expect(await corpus.verifyToken(old.id, old.secretHash)).toBeNull();
          expect(await corpus.verifyToken(next.id, next.secretHash)).not.toBeNull();
          expect(await corpus.denied([`token:${next.id}`])).toEqual([]);
          // A token merely expired, or never rotated, is no retired one.
          expect((await corpus.session({ id: next.id, secretHash: "0".repeat(64) })).retired).toBe(
            null,
          );
        });

        it("revokes the family when a token is rotated again after its successor was used", async () => {
          const { harness, corpus } = await setup();
          const old = await agentToken(harness, corpus, 25);
          const first = rotation(old.id, 26, harness);
          expect((await corpus.rotateToken(first.input)).outcome).toBe("rotated");
          expect(await corpus.verifyToken(first.next.id, first.next.secretHash)).not.toBeNull();
          const again = await corpus.rotateToken(rotation(old.id, 27, harness).input);
          expect(again).toEqual({
            outcome: "reused",
            reuse: {
              token: old.id,
              owner: "bot",
              family: old.id,
              revoked: [old.id, first.next.id].sort(),
            },
          });
          expect(await corpus.verifyToken(first.next.id, first.next.secretHash)).toBeNull();
          expect(await corpus.verifyToken(old.id, old.secretHash)).toBeNull();
          expect((await corpus.listTokens("bot")).every((t) => t.revokedAt !== null)).toBe(true);
        });

        it("supersedes a successor never used (a lost answer); presenting it later revokes the family", async () => {
          const { harness, corpus } = await setup();
          const old = await agentToken(harness, corpus, 28);
          const lost = rotation(old.id, 29, harness);
          expect((await corpus.rotateToken(lost.input)).outcome).toBe("rotated");
          const retried = rotation(old.id, 30, harness);
          const answer = await corpus.rotateToken(retried.input);
          expect(answer).toMatchObject({
            outcome: "rotated",
            token: { id: retried.next.id, family: old.id },
            replaced: { id: old.id, successor: retried.next.id },
            superseded: lost.next.id,
          });
          expect(await corpus.verifyToken(retried.next.id, retried.next.secretHash)).not.toBeNull();
          // Its holder never received the superseded token: turning up, it is a theft.
          const session = await corpus.session({
            id: lost.next.id,
            secretHash: lost.next.secretHash,
          });
          expect(session.token).toBeNull();
          expect(session.superseded).toEqual({
            token: lost.next.id,
            owner: "bot",
            family: old.id,
            revoked: [old.id, retried.next.id].sort(),
          });
          expect(await corpus.verifyToken(retried.next.id, retried.next.secretHash)).toBeNull();
          // A repeat that finds the successor already used is a reuse, not a lost answer.
          const other = await agentToken(harness, corpus, 40);
          const used = rotation(other.id, 41, harness);
          await corpus.rotateToken(used.input);
          await corpus.verifyToken(used.next.id, used.next.secretHash);
          expect((await corpus.rotateToken(rotation(other.id, 42, harness).input)).outcome).toBe(
            "reused",
          );
        });

        it("revokes the family when a retired token is rotated after its overlap, once its chain was used", async () => {
          const { harness, corpus } = await setup();
          const old = await agentToken(harness, corpus, 43);
          const first = rotation(old.id, 44, harness, { overlapMs: 300 });
          await corpus.rotateToken(first.input);
          await harness.advance(450);
          // No later token used yet: a retired token is merely refused.
          expect(await corpus.rotateToken(rotation(old.id, 45, harness).input)).toEqual({
            outcome: "refused",
            reason: "not_rotatable",
          });
          const plain = await corpus.session({ id: old.id, secretHash: old.secretHash });
          expect(plain.retired?.successorUsed).toBe(false);
          // A thief rotated first and went on with the chain: the holder's rotation trips it.
          const second = rotation(first.next.id, 46, harness);
          expect((await corpus.rotateToken(second.input)).outcome).toBe("rotated");
          await corpus.verifyToken(second.next.id, second.next.secretHash);
          expect(
            (await corpus.session({ id: old.id, secretHash: old.secretHash })).retired,
          ).toMatchObject({ successorUsed: true });
          expect(await corpus.rotateToken(rotation(old.id, 47, harness).input)).toEqual({
            outcome: "reused",
            reuse: {
              token: old.id,
              owner: "bot",
              family: old.id,
              revoked: [first.next.id, second.next.id].sort(),
            },
          });
          expect(await corpus.verifyToken(second.next.id, second.next.secretHash)).toBeNull();
        });

        it("changes nothing when a repeated rotation is refused for want of an issuer", async () => {
          const { harness, corpus } = await setup();
          const legacy = await agentToken(harness, corpus, 48, {});
          const lost = rotation(legacy.id, 49, harness, { issuer: "owner" });
          expect((await corpus.rotateToken(lost.input)).outcome).toBe("rotated");
          // The successor recorded an issuer; the presented token did not.
          expect(await corpus.rotateToken(rotation(legacy.id, 50, harness).input)).toEqual({
            outcome: "refused",
            reason: "no_issuer",
          });
          expect(await corpus.verifyToken(lost.next.id, lost.next.secretHash)).not.toBeNull();
          const [listed] = (await corpus.listTokens("bot")).filter((t) => t.id === lost.next.id);
          expect(listed).toMatchObject({ revokedAt: null, supersededAt: null });
        });

        it("refuses a personal token, a token rotated too recently, and one without an issuer unless named", async () => {
          const { harness, corpus } = await setup();
          const personal = mintToken(new SeededRandom(31));
          await corpus.putToken({
            id: personal.id,
            secretHash: personal.secretHash,
            owner: "alice",
            kind: "personal",
            scopes: ["kiwi:read"],
            expiresAt: harness.now() + DAY,
          });
          expect(await corpus.rotateToken(rotation(personal.id, 32, harness).input)).toEqual({
            outcome: "refused",
            reason: "not_rotatable",
          });
          // A token issued before issuers were recorded rotates only with one named for it.
          const legacy = await agentToken(harness, corpus, 33, {});
          expect(await corpus.rotateToken(rotation(legacy.id, 34, harness).input)).toEqual({
            outcome: "refused",
            reason: "no_issuer",
          });
          const adopted = rotation(legacy.id, 35, harness, { issuer: "owner" });
          const rotated = await corpus.rotateToken(adopted.input);
          expect(rotated).toMatchObject({
            outcome: "rotated",
            token: { issuer: "owner", issuedVia: null, family: legacy.id },
          });
          // A token a rotation made waits the interval before it rotates again.
          const soon = await corpus.rotateToken(
            rotation(adopted.next.id, 36, harness, { intervalMs: DAY }).input,
          );
          expect(soon.outcome).toBe("too_soon");
          expect(soon.outcome === "too_soon" ? soon.rotatesAt : 0).toBeGreaterThan(harness.now());
          await expect(
            corpus.rotateToken({ ...adopted.input, overlapMs: 8 * DAY }),
          ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
        });

        it("revokes for good the agent tokens a revoked token issued, past its own expiry", async () => {
          const { harness, corpus } = await setup();
          const personal = mintToken(new SeededRandom(51));
          await corpus.putToken({
            id: personal.id,
            secretHash: personal.secretHash,
            owner: "owner",
            kind: "personal",
            scopes: ["kiwi:admin", "kiwi:read"],
            expiresAt: harness.now() + 300,
          });
          const agent = await agentToken(harness, corpus, 52, {
            issuer: "owner",
            issuedVia: `token:${personal.id}`,
          });
          const { next, input } = rotation(agent.id, 53, harness);
          expect((await corpus.rotateToken(input)).outcome).toBe("rotated");
          const other = await agentToken(harness, corpus, 54);
          expect(await corpus.revokeToken(personal.id)).toBe(true);
          expect(await corpus.verifyToken(next.id, next.secretHash)).toBeNull();
          // The admin's token has expired, and its deny entry with it: what it issued stays out.
          await harness.advance(450);
          expect(await corpus.denied([`token:${personal.id}`])).toEqual([]);
          expect(await corpus.verifyToken(next.id, next.secretHash)).toBeNull();
          expect(await corpus.verifyToken(agent.id, agent.secretHash)).toBeNull();
          const listed = await corpus.listTokens("bot");
          expect(listed.filter((t) => t.id !== other.id).every((t) => t.revokedAt !== null)).toBe(
            true,
          );
          expect(await corpus.verifyToken(other.id, other.secretHash)).not.toBeNull();
        });

        it("revokes a whole family with any of its tokens", async () => {
          const { harness, corpus } = await setup();
          const old = await agentToken(harness, corpus, 37);
          const { next, input } = rotation(old.id, 38, harness);
          await corpus.rotateToken(input);
          expect(await corpus.revokeToken(next.id)).toBe(true);
          expect(await corpus.verifyToken(old.id, old.secretHash)).toBeNull();
          expect(await corpus.denied([`token:${old.id}`, `token:${next.id}`])).toEqual([
            `token:${old.id}`,
            `token:${next.id}`,
          ]);
        });
      });

      it("denies and allows subjects until a time", async () => {
        const { harness, corpus } = await setup();
        await corpus.deny("principal:mallory", harness.now() + 60 * DAY, "compromised");
        await corpus.deny("client:old", harness.now() + 300, "kill switch");
        expect(await corpus.denied(["principal:mallory", "client:old", "principal:alice"])).toEqual(
          ["principal:mallory", "client:old"],
        );
        await harness.advance(450);
        expect(await corpus.denied(["client:old"])).toEqual([]);
        expect(await corpus.allow("principal:mallory")).toBe(true);
        expect(await corpus.denied(["principal:mallory"])).toEqual([]);
        await expect(corpus.deny("nonsense", harness.now() + DAY, "x")).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
      });
      it("answers a request's session in one call: pointer, token, denied caller subjects", async () => {
        const { harness, corpus } = await setup();
        const empty = await corpus.session(null);
        expect(empty).toEqual({
          pointer: null,
          token: null,
          retired: null,
          superseded: null,
          denied: [],
          published: null,
        });
        // Which record corpora have published is known only once every one is recorded.
        await corpus.notePublished(["tickets"], false);
        expect((await corpus.session(null)).published).toBeNull();
        await corpus.notePublished([], true);
        await corpus.notePublished(["crm", "tickets"], false);
        expect((await corpus.session(null)).published).toEqual(["crm", "tickets"]);
        const minted = mintToken(new SeededRandom(11));
        await corpus.putToken({
          id: minted.id,
          secretHash: minted.secretHash,
          owner: "alice",
          kind: "personal",
          scopes: ["kiwi:read"],
          expiresAt: harness.now() + DAY,
        });
        await corpus.deny("principal:mallory", harness.now() + DAY, "compromised");
        await corpus.deny("client:old", harness.now() + 300, "kill switch");
        await corpus.deny("destination:siem", harness.now() + DAY, "paused");
        const session = await corpus.session({ id: minted.id, secretHash: minted.secretHash });
        expect(session.pointer).toEqual(await corpus.head());
        expect(session.token).toMatchObject({ id: minted.id, owner: "alice" });
        expect(session.token?.lastUsedAt).not.toBeNull();
        // The caller subjects denied now, exactly what `denied` would answer for each.
        expect(session.denied).toEqual(["client:old", "principal:mallory"]);
        expect(
          (await corpus.session({ id: minted.id, secretHash: "0".repeat(64) })).token,
        ).toBeNull();
        await harness.advance(450);
        expect((await corpus.session(null)).denied).toEqual(["principal:mallory"]);
        await corpus.revokeToken(minted.id);
        const revoked = await corpus.session({ id: minted.id, secretHash: minted.secretHash });
        expect(revoked.token).toBeNull();
        expect(revoked.denied).toEqual(["principal:mallory", `token:${minted.id}`]);
      });
    });

    describe("deployment secrets", () => {
      it("generates a secret once, and keeps the previous one only while asked", async () => {
        const { harness, corpus } = await setup();
        const first = await corpus.secret("cursor");
        expect(first.current).toMatch(/^[0-9a-f]{64}$/);
        expect(first.previous).toBeNull();
        expect(await corpus.secret("cursor")).toEqual(first);
        const rotated = await corpus.rotateSecret("cursor", DAY);
        expect(rotated.current).not.toBe(first.current);
        expect(rotated.previous).toBe(first.current);
        expect(await corpus.secret("cursor")).toEqual(rotated);
        // A previous secret kept briefly stops opening once its time is over.
        const brief = await corpus.rotateSecret("cursor", 50);
        expect(brief.previous).toBe(rotated.current);
        await harness.advance(60);
        expect(await corpus.secret("cursor")).toEqual({ current: brief.current, previous: null });
        await expect(corpus.rotateSecret("cursor", 31 * DAY)).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
      });
    });

    describe("single-use claims", () => {
      it("accepts a key once until it expires, then again", async () => {
        const { harness, corpus } = await setup();
        expect(await corpus.claim("signal:abc", harness.now() + 1_000)).toBe(true);
        expect(await corpus.claim("signal:abc", harness.now() + 1_000)).toBe(false);
        expect(await corpus.claim("signal:other", harness.now() + 1_000)).toBe(true);
        await harness.advance(2_000);
        expect(await corpus.claim("signal:abc", harness.now() + 1_000)).toBe(true);
        await expect(corpus.claim("", harness.now())).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
      });

      it("pauses telemetry destinations through the deny-list", async () => {
        const { harness, corpus } = await setup();
        await corpus.deny("destination:siem", harness.now() + DAY, "paused");
        expect(await corpus.denied(["destination:siem"])).toEqual(["destination:siem"]);
      });
    });

    describe("audit anchors", () => {
      it("anchors a shard's chain in order and refuses gaps and forks", async () => {
        const { corpus } = await setup();
        const b1 = sealBatch([utf8("a"), utf8("b")], 1, GENESIS_CHAIN);
        const b2 = sealBatch([utf8("c")], 2, b1.chain);
        const b3 = sealBatch([utf8("d")], 3, b2.chain);
        expect(await corpus.anchorAudit(0, b1)).toEqual({ ok: true, duplicate: false });
        expect(await corpus.anchorAudit(0, b1)).toEqual({ ok: true, duplicate: true });
        expect(await corpus.anchorAudit(0, b3)).toEqual({
          ok: false,
          reason: "gap",
          expectedSeq: 2,
        });
        const forked = sealBatch([utf8("evil")], 2, GENESIS_CHAIN);
        expect(await corpus.anchorAudit(0, forked)).toEqual({
          ok: false,
          reason: "fork",
          expectedSeq: 2,
        });
        expect(await corpus.anchorAudit(0, { ...b2, chain: b1.chain })).toEqual({
          ok: false,
          reason: "inconsistent",
          expectedSeq: 2,
        });
        expect(await corpus.anchorAudit(0, b2)).toEqual({ ok: true, duplicate: false });
        const rewritten = sealBatch([utf8("other")], 1, GENESIS_CHAIN);
        expect(await corpus.anchorAudit(0, rewritten)).toEqual({
          ok: false,
          reason: "fork",
          expectedSeq: 3,
        });
        expect(await corpus.anchorAudit(1, b1)).toEqual({ ok: true, duplicate: false });
        expect((await corpus.anchors(0, 0, 10)).map((r) => r.seq)).toEqual([1, 2]);
        expect(await corpus.anchors(0, 1, 10)).toEqual([b2]);
      });
    });

    it("reads the RPC versions it declares and refuses others", async () => {
      const { harness, corpusName } = await setup();
      if (harness.rawRequest === undefined) {
        return;
      }
      const { RPC_VERSION, RPC_READS } = await import("../rpc.js");
      for (const v of RPC_READS) {
        const ok = (await harness.rawRequest(corpusName, {
          v,
          corpus: corpusName,
          op: "head",
        })) as {
          ok: boolean;
        };
        expect(ok).toEqual({ ok: true, value: null });
      }
      const refused = (await harness.rawRequest(corpusName, {
        v: Math.max(...RPC_READS) + 1,
        corpus: corpusName,
        op: "head",
      })) as {
        error?: { code: string };
      };
      expect(refused.error?.code).toBe("rpc_version");
      const misrouted = (await harness.rawRequest(corpusName, {
        v: RPC_VERSION,
        corpus: `${corpusName}-x`,
        op: "head",
      })) as {
        error?: { code: string };
      };
      expect(misrouted.error?.code).toBe("misrouted");
    });
  });
}
