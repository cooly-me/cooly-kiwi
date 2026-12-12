import type { KiwiEnv } from "./env.js";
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
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: { readonly gateway?: AiGatewayOptions },
  ): Promise<unknown>;
}

/** How a Workers AI call goes through an AI Gateway (its `gateway` option). */
export interface AiGatewayOptions {
  readonly id: string;
  readonly skipCache: boolean;
  readonly cacheTtl: number;
}

/**
 * Which model serves a plugin (`KIWI_EMBEDDER`, `KIWI_RERANKER`): `off` (the default) or
 * `workers-ai`. Models are opt-in: a deployment sends no text to a model unless it chose
 * one, and answers lexically (and in the fused order) until it does.
 */
export type ModelChoice = "off" | "workers-ai";

export class ModelChoiceError extends Error {
  override readonly name = "ModelChoiceError";
}

/** The model `name` chooses; an unknown value fails closed. */
export function modelChoiceOf(env: KiwiEnv, name: "KIWI_EMBEDDER" | "KIWI_RERANKER"): ModelChoice {
  const value = (env as unknown as Readonly<Record<string, unknown>>)[name];
  if (value === undefined || value === "" || value === "off") {
    return "off";
  }
  if (value === "workers-ai") {
    return value;
  }
  throw new ModelChoiceError(
    value === "openai"
      ? `${name} openai is the Node server's; on Cloudflare use workers-ai or off`
      : `${name} is ${JSON.stringify(value)}; use workers-ai or off`,
  );
}

/**
 * The Workers AI binding for the plugin `name` chooses, `null` when it chose none, the
 * Worker has no AI binding, or a jurisdiction turned Workers AI off (`residentEnv`).
 */
export function workersAiFor(
  env: KiwiEnv,
  name: "KIWI_EMBEDDER" | "KIWI_RERANKER",
): WorkersAi | null {
  return modelChoiceOf(env, name) === "workers-ai" ? workersAiOf(env) : null;
}

/**
 * How long an AI Gateway keeps a model's answer: a model gives the same input the same
 * embedding (and the same scores), so a week.
 */
export const AI_GATEWAY_CACHE_TTL_SECONDS = 7 * 86_400;

/**
 * The deployment's Workers AI binding, `null` without one. With `KIWI_AI_GATEWAY` (an AI
 * Gateway's id on the same account), every call goes through that gateway, whose cache
 * answers an input it has seen without running the model again.
 */
export function workersAiOf(env: KiwiEnv): WorkersAi | null {
  const ai = env.KIWI_AI as unknown as WorkersAi | undefined;
  if (ai === undefined) {
    return null;
  }
  const id = (env as unknown as Readonly<Record<string, unknown>>).KIWI_AI_GATEWAY;
  if (id === undefined || id === "") {
    return ai;
  }
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new Error(`KIWI_AI_GATEWAY is ${JSON.stringify(id)}, not an AI Gateway id`);
  }
  const gateway: AiGatewayOptions = {
    id,
    skipCache: false,
    cacheTtl: AI_GATEWAY_CACHE_TTL_SECONDS,
  };
  return { run: (model, inputs) => ai.run(model, inputs, { gateway }) };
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
