import { describe, expect, it } from "vitest";
import { normalizeVector, type Embedder, type Reranker } from "../ai.js";
import { isPortError } from "../errors.js";
import { FakeAiBackend, ManualClock, fakeEmbedding } from "../testing/index.js";

/**
 * Builds the adapter's Embedder (or Reranker) over `backend`, wrapped in the adapter's
 * native transport shape, with `dimensions` 256 and its lane gate on `clock`.
 */
export type MakeEmbedder = (
  backend: FakeAiBackend,
  clock: ManualClock,
) => Promise<Embedder> | Embedder;
export type MakeReranker = (
  backend: FakeAiBackend,
  clock: ManualClock,
) => Promise<Reranker> | Reranker;

function norm(vector: Float32Array): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

/** The Embedder contract. */
export function describeEmbedder(name: string, make: MakeEmbedder): void {
  describe(`Embedder conformance: ${name}`, () => {
    it("embeds every text, in order, as unit vectors of the declared dimension", async () => {
      const backend = new FakeAiBackend();
      const embedder = await make(backend, new ManualClock());
      expect(embedder.dimensions).toBe(256);
      expect(embedder.model.length).toBeGreaterThan(0);
      const result = await embedder.embed(["alpha", "beta", "alpha"], {
        kind: "document",
        lane: "query",
      });
      if (result.status !== "ok") {
        throw new Error("expected vectors");
      }
      expect(result.vectors).toHaveLength(3);
      for (const vector of result.vectors) {
        expect(vector).toBeInstanceOf(Float32Array);
        expect(vector.length).toBe(256);
        expect(Math.abs(norm(vector) - 1)).toBeLessThan(1e-5);
      }
      expect(result.vectors[0]).toEqual(result.vectors[2]);
      expect(result.vectors[0]).not.toEqual(result.vectors[1]);
    });

    it("truncates the model's vector (Matryoshka) before normalising", async () => {
      const backend = new FakeAiBackend();
      const embedder = await make(backend, new ManualClock());
      const result = await embedder.embed(["gamma"], { kind: "query", lane: "query" });
      if (result.status !== "ok") {
        throw new Error("expected vectors");
      }
      // The adapter may prefix the text for its model; the backend saw what was sent.
      const sent = backend.lastInputs[0] ?? "";
      expect(sent).toContain("gamma");
      const expected = normalizeVector(fakeEmbedding(sent, backend.nativeDimensions), 256);
      const vector = result.vectors[0] ?? new Float32Array();
      expect(vector.length).toBe(256);
      vector.forEach((value, i) => expect(value).toBeCloseTo(expected[i] ?? 0, 5));
    });

    it("answers an empty list without calling the model", async () => {
      const backend = new FakeAiBackend();
      const embedder = await make(backend, new ManualClock());
      expect(await embedder.embed([], { kind: "document", lane: "backfill" })).toEqual({
        status: "ok",
        vectors: [],
      });
      expect(backend.embedCalls).toBe(0);
    });

    it("splits large inputs into batches and keeps their order", async () => {
      const backend = new FakeAiBackend();
      const embedder = await make(backend, new ManualClock());
      const texts = Array.from({ length: 300 }, (_, i) => `text ${i}`);
      const result = await embedder.embed(texts, { kind: "document", lane: "backfill" });
      if (result.status !== "ok") {
        throw new Error("expected vectors");
      }
      expect(result.vectors).toHaveLength(300);
      const single = await embedder.embed(["text 299"], { kind: "document", lane: "query" });
      expect(single.status === "ok" ? single.vectors[0] : null).toEqual(result.vectors[299]);
      expect(backend.embedCalls).toBeGreaterThan(2);
    });

    it("answers degraded on quota and throttles the backfill lane first", async () => {
      const backend = new FakeAiBackend();
      const clock = new ManualClock();
      const embedder = await make(backend, clock);
      backend.failNext("quota");
      const failed = await embedder.embed(["q"], { kind: "query", lane: "query" });
      expect(failed).toMatchObject({ status: "degraded", reason: "quota" });
      const calls = backend.embedCalls;
      const backfill = await embedder.embed(["d"], { kind: "document", lane: "backfill" });
      expect(backfill.status).toBe("degraded");
      expect(backend.embedCalls).toBe(calls);
      const query = await embedder.embed(["q"], { kind: "query", lane: "query" });
      expect(query.status).toBe("ok");
      clock.advance(10 * 60_000);
      expect((await embedder.embed(["d"], { kind: "document", lane: "backfill" })).status).toBe(
        "ok",
      );
    });

    it("honours the provider's retry-after on the query lane", async () => {
      const backend = new FakeAiBackend();
      const clock = new ManualClock();
      const embedder = await make(backend, clock);
      backend.failNext("rate_limited", 5_000);
      const limited = await embedder.embed(["q"], { kind: "query", lane: "query" });
      expect(limited).toMatchObject({ status: "degraded", reason: "rate_limited" });
      if (limited.status === "degraded" && limited.retryAfterMs !== null) {
        // The provider said when to come back: the query lane waits that long.
        expect(limited.retryAfterMs).toBe(5_000);
        expect((await embedder.embed(["q"], { kind: "query", lane: "query" })).status).toBe(
          "degraded",
        );
        clock.advance(5_001);
      }
      expect((await embedder.embed(["q"], { kind: "query", lane: "query" })).status).toBe("ok");
    });

    it("answers degraded when the provider is unavailable", async () => {
      const backend = new FakeAiBackend();
      const embedder = await make(backend, new ManualClock());
      backend.failNext("unavailable");
      expect(await embedder.embed(["q"], { kind: "query", lane: "query" })).toMatchObject({
        status: "degraded",
        reason: "unavailable",
      });
      expect((await embedder.embed(["q"], { kind: "query", lane: "query" })).status).toBe("ok");
    });

    it("refuses oversized input", async () => {
      const embedder = await make(new FakeAiBackend(), new ManualClock());
      await expect(
        embedder.embed(["x".repeat(40_000)], { kind: "query", lane: "query" }),
      ).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
    });
  });
}

/** The Reranker contract. */
export function describeReranker(name: string, make: MakeReranker): void {
  describe(`Reranker conformance: ${name}`, () => {
    it("scores every document in input order", async () => {
      const backend = new FakeAiBackend();
      const reranker = await make(backend, new ManualClock());
      const result = await reranker.rerank(
        "red fox",
        ["a blue whale", "the red fox jumps", "a red car"],
        { lane: "query" },
      );
      if (result.status !== "ok") {
        throw new Error("expected scores");
      }
      expect(result.scores).toHaveLength(3);
      const [whale, fox, car] = result.scores;
      expect(fox ?? 0).toBeGreaterThan(car ?? 0);
      expect(car ?? 0).toBeGreaterThan(whale ?? 0);
    });

    it("answers an empty list without calling the model", async () => {
      const backend = new FakeAiBackend();
      const reranker = await make(backend, new ManualClock());
      expect(await reranker.rerank("q", [], { lane: "query" })).toEqual({
        status: "ok",
        scores: [],
      });
      expect(backend.rerankCalls).toBe(0);
    });

    it("answers degraded on quota and when unavailable", async () => {
      const backend = new FakeAiBackend();
      const reranker = await make(backend, new ManualClock());
      backend.failNext("quota");
      expect(await reranker.rerank("q", ["d"], { lane: "query" })).toMatchObject({
        status: "degraded",
        reason: "quota",
      });
      backend.failNext("unavailable");
      expect(await reranker.rerank("q", ["d"], { lane: "query" })).toMatchObject({
        status: "degraded",
        reason: "unavailable",
      });
      expect((await reranker.rerank("q", ["d"], { lane: "query" })).status).toBe("ok");
    });

    it("refuses an empty query", async () => {
      const reranker = await make(new FakeAiBackend(), new ManualClock());
      await expect(reranker.rerank("", ["d"], { lane: "query" })).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
    });
  });
}
