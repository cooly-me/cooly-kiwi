import {
  EngineError,
  type AnswerFacts,
  type EmbedderSpec,
  type EngineIdentity,
  type KiwiEngine,
  type LocalShard,
  type QueryAudit,
  type QueryCall,
  type QueryCorpus,
  type QueryInput,
  type QueryReply,
  type QuerySnapshot,
  type QueryTool,
  type View,
} from "@kiwi/engine";
import {
  errorMessage,
  isPortError,
  utf8,
  type CorpusClient,
  type Embedder,
  type JsonValue,
  type Reranker,
} from "@kiwi/ports";
import { BlockCache } from "../builds/blocks.js";
import { shardLayout } from "../layout.js";
import { ToolRefusal } from "../mcp/calls.js";
import type { MapArgs, ReadArgs, SearchArgs, TraceArgs } from "../mcp/schemas.js";
import type {
  CallScope,
  QueryOrchestrator,
  ResourceArgs,
  ScopeCorpus,
  ToolAnswer,
} from "../orchestration.js";
import { BLOB_LAYOUT, readManifest } from "../snapshots.js";
import { CursorKeyMissing, type CursorBinding } from "./cursors.js";

/**
 * The query orchestration over the engine's stepped coordinator. A call reads every corpus
 * its scope names (federation: ids qualified `namespace:id`); the run asks round after
 * round for shard operations, which go to each corpus's shards through the `ShardHost`
 * (every request names its manifest), for the query embedder (on the query lane, through
 * the AI gate) and for the reranker; the replies go back in order. A shard that moved to
 * another manifest makes the run stale: the call runs again, a few times, on what is served
 * then. A resource names its pinned snapshot by `rev`, resolved through the coordinator's
 * published commits and read by a shard engine of the server's own, judged by the current
 * policy. Cursors leave sealed and come back opened.
 */

/** A plugin of queries, as the policy names it: the principal `plugin:<name>`. */
export interface QueryPlugin<P> {
  readonly port: P;
  readonly name: string;
  /** Whether it sends text off the machine (the policy sees the `network` channel). */
  readonly network: boolean;
}

export interface QueryPlugins {
  readonly embedder: QueryPlugin<Embedder> | null;
  readonly reranker: QueryPlugin<Reranker> | null;
}

export interface ShardQueriesOptions {
  readonly engine: KiwiEngine;
  /** The query embedder and reranker, resolved on first use; none by default. */
  readonly plugins?: () => QueryPlugins;
  /** Shards a corpus spreads its segments over (as its builds do; default 1). */
  readonly shardCount?: number;
  /** Waits between attempts of a call that met a moving snapshot; real time by default. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Waits before each new attempt of a stale call: a publish activates its shards meanwhile. */
export const STALE_BACKOFF_MS = Object.freeze([20, 100, 400]);
/** Decoded snapshots one instance keeps (each corpus's current one and a few before). */
const SNAPSHOT_CACHE = 8;
/** Views and plugin classes one instance keeps. */
const VIEW_CACHE = 256;
/** Pointers a `rev` is looked for among, newest first. */
const REV_POINTERS = 10_000;

/** A corpus made ready for a run. */
interface Prepared {
  readonly corpus: ScopeCorpus;
  readonly manifest: Uint8Array;
  readonly snapshot: QuerySnapshot;
  readonly view: View;
}

/** A resource's pinned snapshot, read by the server's own shard engine. */
interface Pinned {
  readonly corpus: number;
  readonly snapshot: QuerySnapshot;
  readonly view: View;
  readonly shard: LocalShard;
  readonly blocks: BlockCache;
}

/** A small least-recently-used map. */
class Recent<V> {
  readonly #entries = new Map<string, V>();

  constructor(
    readonly limit: number,
    readonly evicted: (value: V) => void = () => {},
  ) {}

  get(key: string): V | undefined {
    const value = this.#entries.get(key);
    if (value !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.#entries.delete(key);
    this.#entries.set(key, value);
    while (this.#entries.size > this.limit) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      const dropped = this.#entries.get(oldest);
      this.#entries.delete(oldest);
      if (dropped !== undefined) {
        this.evicted(dropped);
      }
    }
  }
}

function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The plain MCP arguments as the engine's request: absent fields left out. */
function request(args: object): JsonValue {
  return JSON.parse(JSON.stringify(args)) as JsonValue;
}

/** Puts `value` at the JSON pointer `pointer` of `target` (whose path exists). */
function setAt(target: unknown, pointer: string, value: string): void {
  const parts = pointer
    .split("/")
    .slice(1)
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  const last = parts.pop();
  let node: unknown = target;
  for (const part of parts) {
    node = record(node)[part];
  }
  const parent = record(node);
  if (last === undefined || !(last in parent)) {
    throw new EngineError(`the answer has nothing at ${pointer}`);
  }
  parent[last] = value;
}

/** The items an answer returns. */
function itemCount(answer: Record<string, unknown>): number {
  for (const key of ["results", "atoms", "matches", "nodes"]) {
    const items = answer[key];
    if (Array.isArray(items)) {
      return items.length;
    }
  }
  return typeof answer.text === "string" ? 1 : 0;
}

/** What the audit records of an answer: its sections (qualified when federated) and counts. */
export function answerFacts(
  answer: Record<string, unknown>,
  audit: readonly QueryAudit[],
): AnswerFacts {
  const federated = audit.length > 1;
  const qualify = (part: QueryAudit, id: string): string =>
    federated ? `${part.namespace}:${id}` : id;
  const ids = [
    ...new Set(audit.flatMap((part) => part.sections.map((section) => qualify(part, section)))),
  ];
  const docs = [
    ...new Set(
      audit.flatMap((part) =>
        part.sections.map((section) => qualify(part, section.split("#")[0] ?? section)),
      ),
    ),
  ];
  const budget = record(answer.budget);
  return {
    ids,
    docs,
    results: itemCount(answer),
    blocked: audit.reduce((sum, part) => sum + part.blocked, 0),
    degraded: audit.some((part) => part.degraded),
    budget: typeof budget.limit === "number" ? budget.limit : null,
    tokens: typeof budget.used === "number" ? budget.used : 0,
    ...(federated ? { corpora: audit } : {}),
  };
}

/** The read tools over the engine's stepped coordinator and the deployment's shards. */
export class ShardQueries implements QueryOrchestrator {
  readonly #engine: KiwiEngine;
  readonly #plugins: () => QueryPlugins;
  readonly #shardCount: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #snapshots = new Recent<{ manifest: Uint8Array; snapshot: QuerySnapshot }>(
    SNAPSHOT_CACHE,
    (entry) => entry.snapshot.close(),
  );
  readonly #views = new Recent<View>(VIEW_CACHE);
  readonly #classes = new Recent<readonly string[]>(VIEW_CACHE);
  #resolvedPlugins: QueryPlugins | null = null;

  constructor(options: ShardQueriesOptions) {
    this.#engine = options.engine;
    this.#plugins = options.plugins ?? (() => ({ embedder: null, reranker: null }));
    this.#shardCount = options.shardCount ?? 1;
    this.#sleep = options.sleep ?? sleepFor;
  }

  map(scope: CallScope, args: MapArgs): Promise<ToolAnswer> {
    return this.#answer(scope, "kiwi_map", request(args));
  }

  search(scope: CallScope, args: SearchArgs): Promise<ToolAnswer> {
    return this.#answer(scope, "kiwi_search", request(args), args.after);
  }

  read(scope: CallScope, args: ReadArgs): Promise<ToolAnswer> {
    return this.#answer(scope, "kiwi_read", request(args), args.after);
  }

  trace(scope: CallScope, args: TraceArgs): Promise<ToolAnswer> {
    return this.#answer(scope, "kiwi_trace", request(args));
  }

  resource(scope: CallScope, args: ResourceArgs): Promise<ToolAnswer> {
    return this.#answer(
      scope,
      "resource",
      { uri: `kiwi://atom/${args.id}@${args.rev}` },
      undefined,
      {
        rev: args.rev,
      },
    );
  }

  get #pluginsNow(): QueryPlugins {
    this.#resolvedPlugins ??= this.#plugins();
    return this.#resolvedPlugins;
  }

  /** Runs a tool, again on what is served now each time a shard moved on meanwhile. */
  async #answer(
    scope: CallScope,
    tool: QueryTool,
    toolRequest: JsonValue,
    after?: string,
    resource?: { readonly rev: string },
  ): Promise<ToolAnswer> {
    for (let attempt = 0; ; attempt += 1) {
      const corpora = await scope.corpora();
      const prepared = await Promise.all(corpora.map((corpus) => this.#prepare(scope, corpus)));
      const binding: CursorBinding = {
        principal: scope.identity.principal,
        client: scope.identity.client,
        corpora: prepared.map((p) => ({ corpus: p.corpus.name, manifest: p.snapshot.id })),
      };
      let engineRequest = toolRequest;
      if (after !== undefined) {
        // A cursor that does not open stands for no section (no id holds a NUL), so the
        // engine refuses it exactly as it refuses a cursor naming nothing.
        const opened = await scope.cursors.open(after, binding);
        engineRequest = { ...record(toolRequest), after: opened ?? "\u0000" } as JsonValue;
      }
      const pinned =
        resource === undefined ? null : await this.#pinned(scope, prepared, resource.rev);
      try {
        const outcome = await this.#run(scope, tool, engineRequest, prepared, pinned);
        if (outcome !== null) {
          return await this.#finish(scope, outcome, binding);
        }
      } finally {
        pinned?.shard.close();
        pinned?.snapshot.close();
      }
      const wait = STALE_BACKOFF_MS[attempt];
      if (wait === undefined) {
        throw new ToolRefusal(
          "busy",
          "The knowledge base changed while Kiwi answered; call again in a moment.",
        );
      }
      scope.telemetry.log("info", "a query met a moving snapshot and runs again", {
        "kiwi.attempt": attempt + 1,
      });
      await this.#sleep(wait);
    }
  }

  /** A corpus's manifest, decoded snapshot and the caller's view of it. */
  async #prepare(scope: CallScope, corpus: ScopeCorpus): Promise<Prepared> {
    const id = corpus.snapshot.pointer.manifest;
    let entry = this.#snapshots.get(id);
    if (entry === undefined) {
      const manifest = await corpus.snapshot.manifest();
      entry = { manifest, snapshot: this.#engine.query.snapshot(manifest) };
      this.#snapshots.set(id, entry);
    }
    return {
      corpus,
      manifest: entry.manifest,
      snapshot: entry.snapshot,
      view: this.#view(id, entry.manifest, scope.identity),
    };
  }

  /** The caller's view of a manifest, kept per manifest and identity. */
  #view(id: string, manifest: Uint8Array, identity: EngineIdentity): View {
    const key = JSON.stringify([id, identity]);
    let view = this.#views.get(key);
    if (view === undefined) {
      view = this.#engine.view(manifest, identity);
      this.#views.set(key, view);
    }
    return view;
  }

  /** The classes of a snapshot a plugin may read, when its vectors are the plugin's. */
  #pluginClasses(prepared: Prepared, plugin: EmbedderSpec): readonly string[] {
    const key = JSON.stringify([prepared.snapshot.id, plugin]);
    let classes = this.#classes.get(key);
    if (classes === undefined) {
      classes = this.#engine.query.pluginClasses(prepared.manifest, plugin);
      this.#classes.set(key, classes);
    }
    return classes;
  }

  #embedderSpec(): EmbedderSpec | null {
    const embedder = this.#pluginsNow.embedder;
    return embedder === null
      ? null
      : {
          name: embedder.name,
          model: embedder.port.model,
          dims: embedder.port.dimensions,
          network: embedder.network,
        };
  }

  #rerankerSpec(): EmbedderSpec | null {
    const reranker = this.#pluginsNow.reranker;
    return reranker === null
      ? null
      : { name: reranker.name, model: reranker.port.model, dims: 0, network: reranker.network };
  }

  #queryCorpus(scope: CallScope, prepared: Prepared): QueryCorpus {
    const embedder = this.#embedderSpec();
    const reranker = this.#rerankerSpec();
    const vectors = prepared.snapshot.embedder;
    // A query embeds only with the model the snapshot's vectors were made with.
    const dense =
      embedder !== null &&
      vectors !== null &&
      vectors.model === embedder.model &&
      vectors.dims === embedder.dims;
    return {
      layout: shardLayout(prepared.snapshot.segments, this.#shardCount),
      view: prepared.view.classes,
      config: prepared.corpus.retrieval,
      embedder: dense ? this.#pluginClasses(prepared, embedder) : null,
      reranker: reranker === null ? null : this.#pluginClasses(prepared, reranker),
      memtable: prepared.corpus.memtable,
      identity: scope.identity,
      embedderPlugin: dense ? embedder : null,
      rerankerPlugin: reranker,
      namespace: prepared.corpus.namespace,
    };
  }

  /** One attempt: the answer, or `null` when a shard moved on. */
  async #run(
    scope: CallScope,
    tool: QueryTool,
    toolRequest: JsonValue,
    prepared: readonly Prepared[],
    pinned: Pinned | null,
  ): Promise<{
    answer: Record<string, unknown>;
    cursor: { pointer: string; payload: string } | null;
    audit: readonly QueryAudit[];
  } | null> {
    const input: QueryInput = {
      corpora: prepared.map((p) => this.#queryCorpus(scope, p)),
      tool,
      request: toolRequest,
      pinned:
        pinned === null
          ? null
          : {
              corpus: pinned.corpus,
              layout: [pinned.snapshot.segments],
              view: pinned.view.classes,
            },
    };
    let run;
    try {
      run = this.#engine.query.run(input);
    } catch (error) {
      throw new ToolRefusal("invalid_request", errorMessage(error));
    }
    try {
      prepared.forEach((p, index) => run.setSnapshot(index, p.snapshot));
      if (pinned !== null) {
        run.setPinned(pinned.snapshot);
      }
      for (let round = 0; ; round += 1) {
        const step = run.step();
        switch (step.kind) {
          case "done":
            return {
              answer: record(JSON.parse(step.answer)),
              cursor: step.cursor,
              audit: step.audit,
            };
          case "invalid":
            throw new ToolRefusal("invalid_request", step.message);
          case "stale":
            return null;
          case "calls": {
            const replies = await scope.telemetry.span(
              "kiwi.query.round",
              { "kiwi.round": round, "kiwi.calls": step.calls.length },
              () =>
                Promise.all(step.calls.map((call) => this.#call(scope, prepared, pinned, call))),
            );
            run.reply(replies);
            break;
          }
        }
      }
    } finally {
      run.close();
    }
  }

  /** Answers one call of a round. */
  async #call(
    scope: CallScope,
    prepared: readonly Prepared[],
    pinned: Pinned | null,
    call: QueryCall,
  ): Promise<QueryReply> {
    const target = call.target;
    try {
      switch (target.to) {
        case "shard": {
          const corpus = prepared[target.corpus];
          if (corpus === undefined) {
            return { error: `no corpus ${target.corpus}` };
          }
          return await scope.ports.shards
            .shard({ corpus: corpus.corpus.name, shard: target.shard })
            .query(BLOB_LAYOUT.manifest(corpus.snapshot.id), call.op, utf8(call.request));
        }
        case "pinned": {
          if (pinned === null || target.shard !== 0) {
            return { error: `no pinned shard ${target.shard}` };
          }
          return await pinned.blocks.run(() => pinned.shard.query(call.op, utf8(call.request)));
        }
        case "embed":
          return await this.#embed(call.request);
        case "rerank":
          return await this.#rerank(call.request);
      }
    } catch (error) {
      if (isPortError(error, "stale_manifest")) {
        return { error: `stale_manifest: ${error.message}` };
      }
      return { error: errorMessage(error) };
    }
  }

  async #embed(body: string): Promise<QueryReply> {
    const embedder = this.#pluginsNow.embedder;
    const texts = record(JSON.parse(body)).texts;
    if (embedder === null || !Array.isArray(texts)) {
      return { error: "no query embedder" };
    }
    const result = await embedder.port.embed(texts.map(String), { kind: "query", lane: "query" });
    if (result.status !== "ok") {
      return { error: `degraded: ${result.reason}` };
    }
    return utf8(JSON.stringify({ vectors: result.vectors.map((v) => Array.from(v)) }));
  }

  async #rerank(body: string): Promise<QueryReply> {
    const reranker = this.#pluginsNow.reranker;
    const parsed = record(JSON.parse(body));
    if (reranker === null || !Array.isArray(parsed.passages)) {
      return { error: "no reranker" };
    }
    const result = await reranker.port.rerank(
      String(parsed.query ?? ""),
      parsed.passages.map(String),
      { lane: "query" },
    );
    if (result.status !== "ok") {
      return { error: `degraded: ${result.reason}` };
    }
    return utf8(JSON.stringify({ scores: result.scores }));
  }

  /** The answer with its cursor sealed, and what the audit records of it. */
  async #finish(
    scope: CallScope,
    outcome: {
      answer: Record<string, unknown>;
      cursor: { pointer: string; payload: string } | null;
      audit: readonly QueryAudit[];
    },
    binding: CursorBinding,
  ): Promise<ToolAnswer> {
    const { answer, cursor, audit } = outcome;
    if (cursor !== null) {
      let sealed: string;
      try {
        sealed = await scope.cursors.seal(cursor.payload, binding);
      } catch (error) {
        if (error instanceof CursorKeyMissing) {
          throw new ToolRefusal("unavailable", error.message);
        }
        throw error;
      }
      setAt(answer, cursor.pointer, sealed);
    }
    return { answer: answer as JsonValue, facts: answerFacts(answer, audit) };
  }

  /**
   * The snapshot a resource's `rev` names, when it is not a corpus's current one: a commit
   * the corpus published, given in full or by at least seven hex digits, read by a shard
   * engine of the server's own and judged by the current policy. `null` lets the engine
   * answer (the current snapshot, or `not available`).
   */
  async #pinned(
    scope: CallScope,
    prepared: readonly Prepared[],
    rev: string,
  ): Promise<Pinned | null> {
    const hash = rev.startsWith("dir:") ? rev.slice(4) : rev;
    if (!/^[0-9a-f]{7,64}$/.test(hash) || prepared.some((p) => p.snapshot.commit.startsWith(rev))) {
      return null;
    }
    for (const [index, current] of prepared.entries()) {
      const manifest = await this.#revManifest(
        scope.ports.coordinator.corpus(current.corpus.name),
        rev,
      );
      if (manifest === null) {
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = await readManifest(scope.ports.blobs, manifest);
      } catch (error) {
        // A snapshot garbage collection removed is not available any more.
        if (isPortError(error, "not_found")) {
          return null;
        }
        throw error;
      }
      const snapshot = this.#engine.query.snapshot(bytes);
      try {
        const view = this.#engine.view(bytes, scope.identity, current.manifest);
        const blocks = new BlockCache(scope.ports.blobs);
        const shard = await blocks.run((read) =>
          this.#engine.query.openShard(snapshot, snapshot.segments, read),
        );
        return { corpus: index, snapshot, view, shard, blocks };
      } catch (error) {
        snapshot.close();
        throw error;
      }
    }
    return null;
  }

  /** The newest manifest a corpus published for the one commit `rev` names, or `null`. */
  async #revManifest(coordinator: CorpusClient, rev: string): Promise<string | null> {
    if (/^[0-9a-f]{40}$/.test(rev)) {
      return coordinator.manifestOf(rev);
    }
    let before: number | null = null;
    let seen = 0;
    let found: { commit: string; manifest: string } | null = null;
    while (seen < REV_POINTERS) {
      const page = await coordinator.history(before, 1000);
      for (const pointer of page) {
        if (pointer.commit.startsWith(rev)) {
          if (found !== null && found.commit !== pointer.commit) {
            // Two commits share the prefix: it names neither.
            return null;
          }
          found ??= { commit: pointer.commit, manifest: pointer.manifest };
        }
      }
      seen += page.length;
      const last = page.at(-1);
      if (page.length < 1000 || last === undefined) {
        break;
      }
      before = last.generation;
    }
    return found?.manifest ?? null;
  }
}
