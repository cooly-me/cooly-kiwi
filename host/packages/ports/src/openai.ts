import {
  AiFailure,
  failureForStatus,
  retryAfterMs,
  type EmbedKind,
  type EmbeddingTransport,
  type RerankTransport,
} from "./ai.js";
import { check } from "./errors.js";

/**
 * Transports for OpenAI-compatible endpoints, over `fetch` only, so both adapters use them:
 * `POST {baseUrl}/embeddings` (OpenAI's shape) and `POST {baseUrl}/rerank` (the shape vLLM,
 * Text Embeddings Inference, Jina and llama.cpp serve: `{model, query, documents, top_n}` →
 * `{results: [{index, relevance_score}]}`).
 */
export interface OpenAICompatibleOptions {
  /** For example `https://api.openai.com/v1`; no trailing slash needed. */
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly model: string;
  readonly fetch?: typeof fetch;
  /** Milliseconds before a call is abandoned as unavailable. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export interface OpenAIEmbeddingOptions extends OpenAICompatibleOptions {
  readonly maxBatch?: number;
  /** Sent as `dimensions` when the endpoint can shorten vectors itself. */
  readonly requestDimensions?: number;
  /** Text put before each query and each document (a model's task prompt). */
  readonly queryPrefix?: string;
  readonly documentPrefix?: string;
}

function endpoint(baseUrl: string, path: string): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/${path}`);
  check(url.protocol === "https:" || url.protocol === "http:", "an AI endpoint is http(s)");
  return url.toString();
}

async function post(
  options: OpenAICompatibleOptions,
  path: string,
  body: unknown,
): Promise<unknown> {
  const doFetch = options.fetch ?? fetch;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.apiKey !== null) {
    headers.authorization = `Bearer ${options.apiKey}`;
  }
  let response: Response;
  try {
    response = await doFetch(endpoint(options.baseUrl, path), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
  } catch (error) {
    throw new AiFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 500);
    throw failureForStatus(
      response.status,
      retryAfterMs(response.headers.get("retry-after"), (options.now ?? Date.now)()),
      `${response.status} ${detail}`,
    );
  }
  return response.json();
}

export class OpenAIEmbeddingTransport implements EmbeddingTransport {
  readonly model: string;
  readonly maxBatch: number;

  constructor(readonly options: OpenAIEmbeddingOptions) {
    this.model = options.model;
    this.maxBatch = options.maxBatch ?? 64;
  }

  async embed(texts: readonly string[], kind: EmbedKind): Promise<readonly ArrayLike<number>[]> {
    const prefix =
      (kind === "query" ? this.options.queryPrefix : this.options.documentPrefix) ?? "";
    const body: Record<string, unknown> = {
      model: this.model,
      input: texts.map((text) => `${prefix}${text}`),
      encoding_format: "float",
    };
    if (this.options.requestDimensions !== undefined) {
      body.dimensions = this.options.requestDimensions;
    }
    const json = (await post(this.options, "embeddings", body)) as {
      data?: { index?: number; embedding?: number[] }[];
    };
    const data = json.data ?? [];
    const vectors = new Array<ArrayLike<number>>(texts.length);
    for (const item of data) {
      if (typeof item.index === "number" && Array.isArray(item.embedding)) {
        vectors[item.index] = item.embedding;
      }
    }
    if (vectors.length !== texts.length || vectors.some((vector) => vector === undefined)) {
      throw new AiFailure("unavailable", "the endpoint answered a malformed embedding list");
    }
    return vectors;
  }
}

export class OpenAIRerankTransport implements RerankTransport {
  readonly model: string;
  readonly maxDocuments = 100;

  constructor(readonly options: OpenAICompatibleOptions) {
    this.model = options.model;
  }

  async rerank(query: string, documents: readonly string[]): Promise<readonly number[]> {
    const json = (await post(this.options, "rerank", {
      model: this.model,
      query,
      documents,
      top_n: documents.length,
    })) as { results?: { index?: number; relevance_score?: number }[] };
    const scores = new Array<number>(documents.length).fill(Number.NaN);
    for (const result of json.results ?? []) {
      if (typeof result.index === "number" && typeof result.relevance_score === "number") {
        scores[result.index] = result.relevance_score;
      }
    }
    if (scores.some((score) => Number.isNaN(score))) {
      throw new AiFailure("unavailable", "the endpoint answered a malformed rerank list");
    }
    return scores;
  }
}
