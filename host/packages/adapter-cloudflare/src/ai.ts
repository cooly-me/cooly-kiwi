import {
  AiFailure,
  GatedEmbedder,
  GatedReranker,
  type EmbedKind,
  type EmbeddingTransport,
  type LaneAdmission,
  type RerankTransport,
} from "@kiwi/ports";

/** The part of the Workers AI binding Kiwi calls. */
export interface WorkersAi {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/** EmbeddingGemma 2: text in, Matryoshka dimensions 128, 256, 512 or 768. */
export const EMBEDDING_MODEL = "@cf/google/embeddinggemma-2";
export const RERANK_MODEL = "@cf/baai/bge-reranker-base";
export const EMBEDDING_DIMENSIONS = 256;

/**
 * Classifies a Workers AI error. Workers AI reports limits in the error message with a
 * numeric code: 3036 when the account's allocation is used up, 3040 when capacity is
 * temporarily exceeded, and "429"/"rate limit" when calls come too fast.
 */
export function classifyWorkersAiError(error: unknown): AiFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (/\b3036\b|allocation|quota|neurons/i.test(message)) {
    return new AiFailure("quota", message);
  }
  if (/\b3040\b|\b429\b|capacity|rate.?limit|too many requests/i.test(message)) {
    return new AiFailure("rate_limited", message);
  }
  return new AiFailure("unavailable", message);
}

/**
 * Embeddings through Workers AI. EmbeddingGemma 2 is prompted per its task prefixes
 * (`task: search result | query: …` for queries, `title: none | text: …` for documents)
 * and asked for the shorter Matryoshka vector directly.
 */
export class WorkersAiEmbeddingTransport implements EmbeddingTransport {
  readonly model = EMBEDDING_MODEL;
  readonly maxBatch = 32;

  constructor(
    readonly ai: WorkersAi,
    readonly dimensions: 128 | 256 | 512 | 768 = EMBEDDING_DIMENSIONS,
  ) {}

  async embed(texts: readonly string[], kind: EmbedKind): Promise<readonly ArrayLike<number>[]> {
    const input = texts.map((text) =>
      kind === "query" ? `task: search result | query: ${text}` : `title: none | text: ${text}`,
    );
    let answer: unknown;
    try {
      answer = await this.ai.run(this.model, { input, dimensions: this.dimensions });
    } catch (error) {
      throw classifyWorkersAiError(error);
    }
    const data = (answer as { data?: { index?: number; embedding?: number[] }[] }).data ?? [];
    const vectors = new Array<ArrayLike<number>>(texts.length);
    for (const item of data) {
      if (typeof item.index === "number" && Array.isArray(item.embedding)) {
        vectors[item.index] = item.embedding;
      }
    }
    if (vectors.some((vector) => vector === undefined) || data.length !== texts.length) {
      throw new AiFailure("unavailable", "Workers AI answered a malformed embedding list");
    }
    return vectors;
  }
}

/** Reranking through Workers AI's `bge-reranker-base`. */
export class WorkersAiRerankTransport implements RerankTransport {
  readonly model = RERANK_MODEL;
  readonly maxDocuments = 64;

  constructor(readonly ai: WorkersAi) {}

  async rerank(query: string, documents: readonly string[]): Promise<readonly number[]> {
    let answer: unknown;
    try {
      answer = await this.ai.run(this.model, {
        query,
        contexts: documents.map((text) => ({ text })),
        top_k: documents.length,
      });
    } catch (error) {
      throw classifyWorkersAiError(error);
    }
    const scores = new Array<number>(documents.length).fill(Number.NaN);
    for (const item of (answer as { response?: { id?: number; score?: number }[] }).response ??
      []) {
      if (typeof item.id === "number" && typeof item.score === "number") {
        scores[item.id] = item.score;
      }
    }
    if (scores.some((score) => Number.isNaN(score))) {
      throw new AiFailure("unavailable", "Workers AI answered a malformed rerank list");
    }
    return scores;
  }
}

export function workersAiEmbedder(ai: WorkersAi, gate: LaneAdmission): GatedEmbedder {
  return new GatedEmbedder(new WorkersAiEmbeddingTransport(ai), EMBEDDING_DIMENSIONS, gate);
}

export function workersAiReranker(ai: WorkersAi, gate: LaneAdmission): GatedReranker {
  return new GatedReranker(new WorkersAiRerankTransport(ai), gate);
}
