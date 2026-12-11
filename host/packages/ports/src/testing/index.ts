/**
 * Test doubles shared by the conformance suites and the adapters' tests. Nothing here is
 * used in production code.
 */
import { AiFailure, type DegradedReason } from "../ai.js";
import { fromUtf8, sha256, utf8 } from "../bytes.js";
import type { Clock, Random } from "../clock.js";
import { PortError } from "../errors.js";
import type { ShardEngine, ShardEngineContext, ShardEngineFactory } from "../shard.js";

/** A clock tests move by hand. */
export class ManualClock implements Clock {
  #now: number;

  constructor(start = Date.UTC(2026, 0, 1)) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  advance(ms: number): void {
    this.#now += ms;
  }
}

/** Deterministic bytes (xorshift128+), for reproducible tests only. */
export class SeededRandom implements Random {
  #s0: bigint;
  #s1: bigint;

  constructor(seed = 1) {
    this.#s0 = BigInt(seed) | 1n;
    this.#s1 = BigInt(seed) * 0x9e3779b97f4a7c15n + 1n;
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      let s1 = this.#s0;
      const s0 = this.#s1;
      this.#s0 = s0;
      s1 ^= (s1 << 23n) & 0xffffffffffffffffn;
      this.#s1 = s1 ^ s0 ^ (s1 >> 17n) ^ (s0 >> 26n);
      out[i] = Number((this.#s1 + s0) & 0xffn);
    }
    return out;
  }
}

/**
 * The engine the shard conformance suite runs against. Operations (request and response are
 * UTF-8 JSON unless noted):
 *
 * - `read` `{segment, offset, length}` → the raw bytes
 * - `size` `{segment}` → `{size}`
 * - `segments` → the active segments
 * - `memtable` → `[{path, version, deleted, body, vector}]` with body and vector as text
 * - `manifest` → the manifest the engine was opened for
 * - `fail` → throws
 */
export class ProbeEngineFactory implements ShardEngineFactory {
  open(context: ShardEngineContext): ShardEngine {
    return new ProbeEngine(context);
  }
}

class ProbeEngine implements ShardEngine {
  #closed = false;

  constructor(readonly context: ShardEngineContext) {}

  query(op: string, request: Uint8Array): Uint8Array {
    if (this.#closed) {
      throw new Error("query on a closed engine");
    }
    const json = (value: unknown): Uint8Array => utf8(JSON.stringify(value));
    const args =
      request.byteLength === 0 ? {} : (JSON.parse(fromUtf8(request)) as Record<string, unknown>);
    switch (op) {
      case "read":
        return this.context.blocks.read(
          String(args.segment),
          Number(args.offset),
          Number(args.length),
        );
      case "size":
        return json({ size: this.context.blocks.size(String(args.segment)) });
      case "segments":
        return json(this.context.segments);
      case "memtable":
        return json(
          [...this.context.memtable.scan()].map((row) => ({
            path: row.path,
            version: row.version,
            deleted: row.deleted,
            body: row.body === null ? null : fromUtf8(row.body),
            vector: row.vector === null ? null : fromUtf8(row.vector),
          })),
        );
      case "manifest":
        return utf8(this.context.manifest);
      case "memtable_version":
        return json({ version: this.context.memtable.version });
      case "memtable_changes": {
        const changes = this.context.memtable.changes(Number(args.since ?? 0));
        return json({
          rows: changes.rows.map((row) => [row.path, row.version, row.deleted]),
          removed: changes.removed,
          version: changes.version,
        });
      }
      case "fail":
        throw new PortError("invalid_argument", "the probe engine was asked to fail");
      default:
        throw new PortError("invalid_argument", `the probe engine has no operation ${op}`);
    }
  }

  close(): void {
    this.#closed = true;
  }
}

/** A deterministic unit-scale embedding of `text`, `dimensions` long. */
export function fakeEmbedding(text: string, dimensions: number): number[] {
  const out: number[] = [];
  let seed = sha256(utf8(text));
  while (out.length < dimensions) {
    for (const byte of seed) {
      if (out.length < dimensions) {
        out.push(byte / 127.5 - 1);
      }
    }
    seed = sha256(seed);
  }
  return out;
}

/** A deterministic relevance: the share of the query's words the document contains. */
export function fakeRelevance(query: string, document: string): number {
  const words = query.toLowerCase().split(/\W+/).filter(Boolean);
  const text = document.toLowerCase();
  return words.length === 0 ? 0 : words.filter((word) => text.includes(word)).length / words.length;
}

export interface FakeFailure {
  readonly reason: DegradedReason;
  readonly retryAfterMs: number | null;
}

/**
 * A model provider for the AI conformance suites. Adapters wrap it in their transport's
 * native shape (an HTTP endpoint, a Workers AI binding) and turn `failure()` into their
 * native error (a 429 with `Retry-After`, a Workers AI error).
 */
export class FakeAiBackend {
  readonly nativeDimensions = 768;
  embedCalls = 0;
  rerankCalls = 0;
  /** The texts of the last embedding call, as the transport sent them. */
  lastInputs: readonly string[] = [];
  readonly #failures: FakeFailure[] = [];

  failNext(reason: DegradedReason, retryAfterMs: number | null = null, times = 1): void {
    for (let i = 0; i < times; i++) {
      this.#failures.push({ reason, retryAfterMs });
    }
  }

  /** The failure planned for this call, if any; adapters' fakes call it first. */
  failure(): FakeFailure | null {
    return this.#failures.shift() ?? null;
  }

  embed(texts: readonly string[]): number[][] {
    this.embedCalls += 1;
    this.lastInputs = [...texts];
    return texts.map((text) => fakeEmbedding(text, this.nativeDimensions));
  }

  rerank(query: string, documents: readonly string[]): number[] {
    this.rerankCalls += 1;
    return documents.map((document) => fakeRelevance(query, document));
  }

  /** The failure as the error a transport would raise after recognising it. */
  static asError(failure: FakeFailure): AiFailure {
    return new AiFailure(failure.reason, `fake ${failure.reason}`, failure.retryAfterMs);
  }
}

/** A unique name for test isolation on stores shared between tests. */
export function uniqueName(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * An OpenAI-compatible endpoint (`/embeddings`, `/rerank`) over a {@link FakeAiBackend}, as a
 * `fetch` function. Quota answers 429 with OpenAI's quota message, a rate limit 429 with
 * `Retry-After`, unavailability 503.
 */
export function fakeOpenAIFetch(backend: FakeAiBackend): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const failure = backend.failure();
    if (failure !== null) {
      if (failure.reason === "unavailable") {
        return new Response("upstream down", { status: 503 });
      }
      const headers = new Headers();
      if (failure.retryAfterMs !== null) {
        headers.set("retry-after", String(failure.retryAfterMs / 1000));
      }
      const message =
        failure.reason === "quota" ? "You exceeded your current quota" : "Rate limit reached";
      return new Response(JSON.stringify({ error: { message } }), { status: 429, headers });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      input?: string[];
      query?: string;
      documents?: string[];
    };
    if (url.pathname.endsWith("/embeddings")) {
      const vectors = backend.embed(body.input ?? []);
      return Response.json({
        object: "list",
        data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
      });
    }
    if (url.pathname.endsWith("/rerank")) {
      const scores = backend.rerank(body.query ?? "", body.documents ?? []);
      return Response.json({
        results: scores
          .map((relevance_score, index) => ({ index, relevance_score }))
          .sort((a, b) => b.relevance_score - a.relevance_score),
      });
    }
    return new Response("not found", { status: 404 });
  };
}
