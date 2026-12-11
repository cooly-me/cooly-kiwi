import type { Clock } from "./clock.js";
import { check } from "./errors.js";

/**
 * Embeddings and reranking. Both are optional to a query: when the model is unavailable or
 * over quota the port answers `degraded` instead of failing, and the query falls back to
 * lexical retrieval and says so.
 *
 * Calls go through one of two lanes. `query` serves a person waiting for an answer;
 * `backfill` embeds a corpus in the background. On a quota or rate signal the backfill lane
 * is throttled first and longest, so queries keep the remaining capacity.
 */
export type AiLane = "query" | "backfill";

export type DegradedReason = "quota" | "rate_limited" | "unavailable";

export interface Degraded {
  readonly status: "degraded";
  readonly reason: DegradedReason;
  /** When the provider said how long to wait, in milliseconds. */
  readonly retryAfterMs: number | null;
}

export type EmbedKind = "query" | "document";

export interface EmbedOptions {
  readonly kind: EmbedKind;
  readonly lane: AiLane;
}

export type EmbedResult = { readonly status: "ok"; readonly vectors: Float32Array[] } | Degraded;

export interface Embedder {
  /** The model identifier, recorded in the manifest so vectors never mix models. */
  readonly model: string;
  /** Length of every vector (Matryoshka truncation applied, then L2-normalised). */
  readonly dimensions: number;
  /** One unit-length vector per text, in order. An empty list answers at once. */
  embed(texts: readonly string[], options: EmbedOptions): Promise<EmbedResult>;
}

export interface RerankOptions {
  readonly lane: AiLane;
}

export type RerankResult = { readonly status: "ok"; readonly scores: number[] } | Degraded;

export interface Reranker {
  readonly model: string;
  /** One relevance score per document, in input order; higher is more relevant. */
  rerank(
    query: string,
    documents: readonly string[],
    options: RerankOptions,
  ): Promise<RerankResult>;
}

/** Thrown by a transport for a failure it recognised; anything else counts as `unavailable`. */
export class AiFailure extends Error {
  override readonly name = "AiFailure";

  constructor(
    readonly reason: DegradedReason,
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

/** One provider call, without batching, lanes or normalisation. */
export interface EmbeddingTransport {
  readonly model: string;
  /** Most texts per call. */
  readonly maxBatch: number;
  embed(texts: readonly string[], kind: EmbedKind): Promise<readonly ArrayLike<number>[]>;
}

export interface RerankTransport {
  readonly model: string;
  /** Most documents per call. */
  readonly maxDocuments: number;
  rerank(query: string, documents: readonly string[]): Promise<readonly number[]>;
}

export interface LaneGateOptions {
  /** How long the backfill lane pauses after a quota or rate signal. */
  readonly backfillCooldownMs?: number;
  /** Backfill calls in flight at once. */
  readonly backfillConcurrency?: number;
}

/**
 * Admission per lane. A quota or rate signal pauses the backfill lane for the cooldown (or
 * twice the provider's retry-after, whichever is longer); it pauses the query lane only for
 * the provider's retry-after. A backfill call never runs while another `backfillConcurrency`
 * are in flight.
 */
export class LaneGate {
  readonly #clock: Clock;
  readonly #cooldownMs: number;
  readonly #concurrency: number;
  #queryPausedUntil = 0;
  #backfillPausedUntil = 0;
  #backfillInFlight = 0;

  constructor(clock: Clock, options: LaneGateOptions = {}) {
    this.#clock = clock;
    this.#cooldownMs = options.backfillCooldownMs ?? 60_000;
    this.#concurrency = options.backfillConcurrency ?? 2;
  }

  /** Admits a call, or answers why not. Pair an admission with {@link release}. */
  admit(lane: AiLane): Degraded | null {
    const now = this.#clock.now();
    if (lane === "query") {
      return now < this.#queryPausedUntil
        ? degraded("rate_limited", this.#queryPausedUntil - now)
        : null;
    }
    if (now < this.#backfillPausedUntil) {
      return degraded("rate_limited", this.#backfillPausedUntil - now);
    }
    if (this.#backfillInFlight >= this.#concurrency) {
      return degraded("rate_limited", null);
    }
    this.#backfillInFlight += 1;
    return null;
  }

  release(lane: AiLane): void {
    if (lane === "backfill") {
      this.#backfillInFlight = Math.max(0, this.#backfillInFlight - 1);
    }
  }

  signal(reason: DegradedReason, retryAfterMs: number | null): void {
    if (reason === "unavailable") {
      return;
    }
    const now = this.#clock.now();
    const backfillPause = Math.max(this.#cooldownMs, 2 * (retryAfterMs ?? 0));
    this.#backfillPausedUntil = Math.max(this.#backfillPausedUntil, now + backfillPause);
    if (retryAfterMs !== null) {
      this.#queryPausedUntil = Math.max(this.#queryPausedUntil, now + retryAfterMs);
    }
  }
}

function degraded(reason: DegradedReason, retryAfterMs: number | null): Degraded {
  return { status: "degraded", reason, retryAfterMs };
}

function classify(error: unknown): AiFailure {
  return error instanceof AiFailure
    ? error
    : new AiFailure("unavailable", error instanceof Error ? error.message : String(error));
}

/** Truncates to `dimensions` (Matryoshka) and scales to unit length. */
export function normalizeVector(values: ArrayLike<number>, dimensions: number): Float32Array {
  check(
    values.length >= dimensions,
    `the model returned ${values.length} dimensions, fewer than ${dimensions}`,
  );
  const out = new Float32Array(dimensions);
  let norm = 0;
  for (let i = 0; i < dimensions; i++) {
    const value = Number(values[i]);
    check(Number.isFinite(value), "the model returned a non-finite value");
    out[i] = value;
    norm += value * value;
  }
  check(norm > 0, "the model returned a zero vector");
  const scale = 1 / Math.sqrt(norm);
  for (let i = 0; i < dimensions; i++) {
    out[i] = (out[i] ?? 0) * scale;
  }
  return out;
}

const MAX_TEXT = 32 * 1024;

/** An {@link Embedder} over a transport: batching, lanes, degraded answers, normalisation. */
export class GatedEmbedder implements Embedder {
  readonly model: string;
  readonly #transport: EmbeddingTransport;
  readonly #gate: LaneGate;

  constructor(
    transport: EmbeddingTransport,
    readonly dimensions: number,
    gate: LaneGate,
  ) {
    check(
      Number.isInteger(dimensions) && dimensions >= 1 && dimensions <= 4096,
      "dimensions is 1 to 4096",
    );
    check(
      Number.isInteger(transport.maxBatch) && transport.maxBatch >= 1,
      "maxBatch is at least 1",
    );
    this.model = transport.model;
    this.#transport = transport;
    this.#gate = gate;
  }

  async embed(texts: readonly string[], options: EmbedOptions): Promise<EmbedResult> {
    check(texts.length <= 10_000, "embed at most 10000 texts at once");
    for (const text of texts) {
      check(text.length <= MAX_TEXT, "a text to embed is at most 32 KiB");
    }
    if (texts.length === 0) {
      return { status: "ok", vectors: [] };
    }
    const vectors: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += this.#transport.maxBatch) {
      const batch = texts.slice(start, start + this.#transport.maxBatch);
      const refused = this.#gate.admit(options.lane);
      if (refused !== null) {
        return refused;
      }
      try {
        const raw = await this.#transport.embed(batch, options.kind);
        if (raw.length !== batch.length) {
          return degraded("unavailable", null);
        }
        for (const values of raw) {
          vectors.push(normalizeVector(values, this.dimensions));
        }
      } catch (error) {
        const failure = classify(error);
        this.#gate.signal(failure.reason, failure.retryAfterMs);
        return degraded(failure.reason, failure.retryAfterMs);
      } finally {
        this.#gate.release(options.lane);
      }
    }
    return { status: "ok", vectors };
  }
}

/** A {@link Reranker} over a transport: lanes, degraded answers, score checks. */
export class GatedReranker implements Reranker {
  readonly model: string;
  readonly #transport: RerankTransport;
  readonly #gate: LaneGate;

  constructor(transport: RerankTransport, gate: LaneGate) {
    this.model = transport.model;
    this.#transport = transport;
    this.#gate = gate;
  }

  async rerank(
    query: string,
    documents: readonly string[],
    options: RerankOptions,
  ): Promise<RerankResult> {
    check(query.length >= 1 && query.length <= MAX_TEXT, "a rerank query is 1 character to 32 KiB");
    check(
      documents.length <= this.#transport.maxDocuments,
      `rerank at most ${this.#transport.maxDocuments} documents`,
    );
    if (documents.length === 0) {
      return { status: "ok", scores: [] };
    }
    const refused = this.#gate.admit(options.lane);
    if (refused !== null) {
      return refused;
    }
    try {
      const scores = await this.#transport.rerank(query, documents);
      if (scores.length !== documents.length || !scores.every(Number.isFinite)) {
        return degraded("unavailable", null);
      }
      return { status: "ok", scores: [...scores] };
    } catch (error) {
      const failure = classify(error);
      this.#gate.signal(failure.reason, failure.retryAfterMs);
      return degraded(failure.reason, failure.retryAfterMs);
    } finally {
      this.#gate.release(options.lane);
    }
  }
}

/** Reads an HTTP `Retry-After` header (seconds or a date) as milliseconds. */
export function retryAfterMs(header: string | null, now: number): number | null {
  if (header === null) {
    return null;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** Classifies an HTTP failure of an AI endpoint. */
export function failureForStatus(
  status: number,
  retryAfter: number | null,
  detail: string,
): AiFailure {
  if (status === 429) {
    return new AiFailure(
      /quota|insufficient|billing|exceeded your/i.test(detail) ? "quota" : "rate_limited",
      detail,
      retryAfter,
    );
  }
  if (status === 402) {
    return new AiFailure("quota", detail, retryAfter);
  }
  return new AiFailure("unavailable", detail, retryAfter);
}
