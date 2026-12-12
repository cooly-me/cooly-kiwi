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
  ImmutableCache,
  errorMessage,
  isPortError,
  isUnknownOperation,
  utf8,
  type CacheSpace,
  type EmbedResult,
  type Embedder,
  type ShardPluginCall,
  type ShardPlugins,
  type ShardRunOutcome,
  type ShardRunReply,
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
import { CursorKeyInvalid, type CursorBinding } from "./cursors.js";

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
  /** Waits between attempts of a call that met a moving snapshot; real time by default. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Whether a call that reads one shard runs on it in one round trip (when the shard can):
   * the default. Off, every call runs round by round from here (tests compare the two).
   */
  readonly onShard?: boolean;
  /**
   * Where views and plugin classes are kept: the isolate's (or process's) cache of
   * content-addressed values; this instance's own by default.
   */
  readonly cache?: ImmutableCache;
}

/** Waits before each new attempt of a stale call: a publish activates its shards meanwhile. */
export const STALE_BACKOFF_MS = Object.freeze([20, 100, 400]);
/** Decoded snapshots one instance keeps unused (beyond those calls are using). */
const SNAPSHOT_CACHE = 8;

/**
 * A caller's view of a manifest under a judge's governance: a pure function of the two
 * manifests (by id) and the identity, all of which its key names.
 */
const VIEW_SPACE: CacheSpace<View> = Object.freeze({
  name: "view",
  size: (view: View) => 64 + view.classes.reduce((sum, id) => sum + id.length, 0),
});

/** The classes a plugin may read of a manifest under a judge's governance, likewise. */
const PLUGIN_CLASSES_SPACE: CacheSpace<readonly string[]> = Object.freeze({
  name: "plugin-classes",
  size: (classes: readonly string[]) => 64 + classes.reduce((sum, id) => sum + id.length, 0),
});

/**
 * A query's embedding by the embedder's model, its dimensions and the text: a model gives a
 * text the same vector whenever it is asked, so one isolate asks once.
 */
const EMBEDDING_SPACE: CacheSpace<readonly number[]> = Object.freeze({
  name: "embedding",
  size: (vector: readonly number[]) => 8 * vector.length + 64,
});

/**
 * The calls a query run makes beyond the shards, to the deployment's query embedder and
 * reranker, for the server's runs and for a shard's ({@link ShardPlugins}). A run begins with
 * the texts it may embed (a search's distinct trimmed queries), whose embedding starts at
 * once, so the embedder works while the first round goes to the shards; the run takes it
 * when it asks for exactly those texts and asks the embedder itself otherwise. Embeddings
 * are kept in the {@link ImmutableCache} by model, dimensions and text.
 */
export class QueryPluginCalls implements ShardPlugins {
  constructor(
    readonly plugins: () => QueryPlugins,
    readonly cache: ImmutableCache,
  ) {}

  begin(prefetch: readonly string[] | null): ShardPluginCall {
    const embedder = this.plugins().embedder;
    const ahead =
      prefetch === null || prefetch.length === 0 || embedder === null
        ? null
        : { texts: prefetch, result: this.#embed(embedder.port, prefetch) };
    // A failure is the run's to read when it asks; unasked, it is no one's.
    ahead?.result.catch(() => {});
    return async (call) => {
      switch (call.target) {
        case "embed":
          return this.#answerEmbed(call.request, ahead);
        case "rerank":
          return this.#answerRerank(call.request);
      }
    };
  }

  /** The texts' vectors: those the cache holds, the rest asked of the embedder at once. */
  async #embed(port: Embedder, texts: readonly string[]): Promise<EmbedResult> {
    const key = (text: string): string => JSON.stringify([port.model, port.dimensions, text]);
    const held = texts.map((text) => this.cache.get(EMBEDDING_SPACE, key(text)));
    const missing = [...new Set(texts.filter((_, index) => held[index] === undefined))];
    if (missing.length > 0) {
      const asked = await port.embed(missing, { kind: "query", lane: "query" });
      if (asked.status !== "ok") {
        return asked;
      }
      missing.forEach((text, index) => {
        const vector = asked.vectors[index];
        if (vector !== undefined) {
          this.cache.set(EMBEDDING_SPACE, key(text), Array.from(vector));
        }
      });
      const fresh = new Map(missing.map((text, index) => [text, asked.vectors[index]]));
      return {
        status: "ok",
        vectors: texts.map((text, index) =>
          Float32Array.from(held[index] ?? fresh.get(text) ?? []),
        ),
      };
    }
    return { status: "ok", vectors: held.map((vector) => Float32Array.from(vector ?? [])) };
  }

  async #answerEmbed(
    body: string,
    ahead: { readonly texts: readonly string[]; readonly result: Promise<EmbedResult> } | null,
  ): Promise<ShardRunReply> {
    const embedder = this.plugins().embedder;
    const texts = record(JSON.parse(body)).texts;
    if (embedder === null || !Array.isArray(texts)) {
      return { error: "no query embedder" };
    }
    const asked = texts.map(String);
    const result =
      ahead !== null &&
      ahead.texts.length === asked.length &&
      ahead.texts.every((text, index) => text === asked[index])
        ? await ahead.result
        : await this.#embed(embedder.port, asked);
    if (result.status !== "ok") {
      return { error: `degraded: ${result.reason}` };
    }
    return utf8(JSON.stringify({ vectors: result.vectors.map((v) => Array.from(v)) }));
  }

  async #answerRerank(body: string): Promise<ShardRunReply> {
    const reranker = this.plugins().reranker;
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
}

/** A run's answer: its JSON, its cursor's payload and pointer, each corpus's audit part. */
interface RunOutcome {
  readonly answer: Record<string, unknown>;
  readonly cursor: { pointer: string; payload: string } | null;
  readonly audit: readonly QueryAudit[];
}

/** A corpus made ready for a run. */
interface Prepared {
  readonly corpus: ScopeCorpus;
  readonly entry: SnapshotEntry;
  readonly manifest: Uint8Array;
  readonly snapshot: QuerySnapshot;
  /** The manifest whose governance judges the corpus: its own, or its repository's. */
  readonly judge: { readonly id: string; readonly manifest: Uint8Array } | null;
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

/** A decoded snapshot kept by the instance, and the calls using it. */
interface SnapshotEntry {
  readonly manifest: Uint8Array;
  readonly snapshot: QuerySnapshot;
  /** Calls using it now; it is closed only once none does and it was evicted. */
  refs: number;
  evicted: boolean;
}

/**
 * The decoded snapshots of one instance: each manifest decoded once (a decode in flight is
 * shared), counted while calls use it, kept least recently used once they are done, and
 * closed only when evicted and unused, so a snapshot is never closed under a call.
 */
export class SnapshotCache {
  readonly #entries = new Map<string, SnapshotEntry>();
  readonly #loading = new Map<string, Promise<SnapshotEntry>>();

  constructor(
    readonly decode: (manifest: Uint8Array) => QuerySnapshot,
    readonly unused = SNAPSHOT_CACHE,
  ) {}

  /** Snapshots decoded now, in use or kept. */
  get size(): number {
    return this.#entries.size;
  }

  /** The snapshot of manifest `id`, counted as used until {@link release}. */
  async acquire(id: string, load: () => Promise<Uint8Array>): Promise<SnapshotEntry> {
    let entry = this.#entries.get(id);
    if (entry === undefined) {
      let loading = this.#loading.get(id);
      if (loading === undefined) {
        loading = (async () => {
          const manifest = await load();
          const decoded: SnapshotEntry = {
            manifest,
            snapshot: this.decode(manifest),
            refs: 0,
            evicted: false,
          };
          this.#entries.set(id, decoded);
          return decoded;
        })();
        this.#loading.set(id, loading);
        const settle = (): void => {
          this.#loading.delete(id);
        };
        loading.then(settle, settle);
      }
      entry = await loading;
    }
    // Most recently used last.
    this.#entries.delete(id);
    this.#entries.set(id, entry);
    entry.refs += 1;
    return entry;
  }

  release(entry: SnapshotEntry): void {
    entry.refs -= 1;
    if (entry.refs === 0 && entry.evicted) {
      entry.snapshot.close();
      return;
    }
    this.#evict();
  }

  /** Drops the least recently used unused snapshots beyond the ones kept. */
  #evict(): void {
    const idle = [...this.#entries.entries()].filter(([, entry]) => entry.refs === 0);
    for (const [id, entry] of idle.slice(0, Math.max(0, idle.length - this.unused))) {
      this.#entries.delete(id);
      entry.evicted = true;
      entry.snapshot.close();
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

/**
 * What the audit records of an answer: its sections (qualified when federated), counts, and
 * each corpus's part with the corpus it is of (`corpora`, by the call's order).
 */
export function answerFacts(
  answer: Record<string, unknown>,
  audit: readonly QueryAudit[],
  corpora: readonly string[],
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
    corpora: audit.map((part, index) => ({ ...part, corpus: corpora[index] ?? part.namespace })),
  };
}

/** The read tools over the engine's stepped coordinator and the deployment's shards. */
export class ShardQueries implements QueryOrchestrator {
  readonly #engine: KiwiEngine;
  readonly #plugins: () => QueryPlugins;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #snapshots: SnapshotCache;
  readonly #cache: ImmutableCache;
  readonly #onShard: boolean;
  readonly #pluginCalls: QueryPluginCalls;
  #resolvedPlugins: QueryPlugins | null = null;

  constructor(options: ShardQueriesOptions) {
    this.#engine = options.engine;
    this.#plugins = options.plugins ?? (() => ({ embedder: null, reranker: null }));
    this.#sleep = options.sleep ?? sleepFor;
    this.#snapshots = new SnapshotCache((manifest) => this.#engine.query.snapshot(manifest));
    this.#cache = options.cache ?? new ImmutableCache();
    this.#onShard = options.onShard ?? true;
    this.#pluginCalls = new QueryPluginCalls(() => this.#pluginsNow, this.#cache);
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
      { uri: `kiwi://atom/${encodeURIComponent(args.id)}@${args.rev}` },
      undefined,
      { rev: args.rev, id: args.id },
    );
  }

  async viewClasses(scope: CallScope): Promise<readonly string[]> {
    const corpora = await scope.corpora();
    const entries: SnapshotEntry[] = [];
    try {
      for (const corpus of corpora) {
        entries.push(
          await this.#snapshots.acquire(corpus.snapshot.pointer.manifest, () =>
            corpus.snapshot.manifest(),
          ),
        );
      }
      const classes = new Set<string>();
      corpora.forEach((corpus, index) => {
        for (const id of this.#prepare(scope, corpora, entries, corpus, index).view.classes) {
          classes.add(id);
        }
      });
      return [...classes].sort();
    } finally {
      for (const entry of entries) {
        this.#snapshots.release(entry);
      }
    }
  }

  /** The plugins a shard's runs reach: the same embedder and reranker as the server's. */
  get shardPlugins(): ShardPlugins {
    return this.#pluginCalls;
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
    resource?: { readonly rev: string; readonly id: string },
  ): Promise<ToolAnswer> {
    for (let attempt = 0; ; attempt += 1) {
      const corpora = await scope.corpora();
      const entries: SnapshotEntry[] = [];
      const outcome = await this.#attempt(
        scope,
        corpora,
        entries,
        tool,
        toolRequest,
        after,
        resource,
      ).finally(() => {
        for (const entry of entries) {
          this.#snapshots.release(entry);
        }
      });
      if (outcome !== null) {
        return outcome;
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

  /** One attempt on the corpora served now: the answer, or `null` when a shard moved on. */
  async #attempt(
    scope: CallScope,
    corpora: readonly ScopeCorpus[],
    entries: SnapshotEntry[],
    tool: QueryTool,
    toolRequest: JsonValue,
    after: string | undefined,
    resource: { readonly rev: string; readonly id: string } | undefined,
  ): Promise<ToolAnswer | null> {
    {
      await scope.telemetry.span("kiwi.snapshots", {}, async () => {
        for (const corpus of corpora) {
          entries.push(
            await this.#snapshots.acquire(corpus.snapshot.pointer.manifest, () =>
              corpus.snapshot.manifest(),
            ),
          );
        }
      });
      const prepared = await scope.telemetry.span("kiwi.view", {}, async () =>
        corpora.map((corpus, index) => this.#prepare(scope, corpora, entries, corpus, index)),
      );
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
        resource === undefined
          ? null
          : await this.#pinned(scope, prepared, resource.rev, resource.id);
      try {
        const outcome = await this.#run(scope, tool, engineRequest, prepared, pinned);
        return outcome === null ? null : await this.#finish(scope, outcome, binding, prepared);
      } finally {
        pinned?.shard.close();
        pinned?.snapshot.close();
      }
    }
  }

  /**
   * A corpus's snapshot and the caller's view of it, judged by the governance that governs
   * it now: its own, or for a record corpus its repository's current one.
   */
  #prepare(
    scope: CallScope,
    corpora: readonly ScopeCorpus[],
    entries: readonly SnapshotEntry[],
    corpus: ScopeCorpus,
    index: number,
  ): Prepared {
    const entry = entries[index];
    const by = corpus.judgedBy === null ? null : corpora[corpus.judgedBy];
    const judgeEntry = corpus.judgedBy === null ? undefined : entries[corpus.judgedBy];
    if (
      entry === undefined ||
      (corpus.judgedBy !== null && (by === undefined || judgeEntry === undefined))
    ) {
      throw new EngineError(`corpus ${index} names a corpus the call does not read`);
    }
    const judge =
      by === null || by === undefined || judgeEntry === undefined
        ? null
        : { id: by.snapshot.pointer.manifest, manifest: judgeEntry.manifest };
    const id = corpus.snapshot.pointer.manifest;
    return {
      corpus,
      entry,
      manifest: entry.manifest,
      snapshot: entry.snapshot,
      judge,
      view: this.#view(id, entry.manifest, scope.identity, judge),
    };
  }

  /** The caller's view of a manifest under a judge, kept per manifest, judge and identity. */
  #view(
    id: string,
    manifest: Uint8Array,
    identity: EngineIdentity,
    judge: Prepared["judge"],
  ): View {
    const key = JSON.stringify([
      id,
      judge?.id ?? null,
      identity.principal,
      identity.client,
      identity.channel,
      identity.labels,
    ]);
    return this.#cache.loadSync(VIEW_SPACE, key, () =>
      this.#engine.view(manifest, identity, judge?.manifest ?? null),
    );
  }

  /** The classes of a snapshot a plugin may read, under the governance that governs it now. */
  #pluginClasses(prepared: Prepared, plugin: EmbedderSpec): readonly string[] {
    const key = JSON.stringify([
      prepared.snapshot.id,
      prepared.judge?.id ?? null,
      plugin.name,
      plugin.model,
      plugin.dims,
      plugin.network,
    ]);
    return this.#cache.loadSync(PLUGIN_CLASSES_SPACE, key, () =>
      this.#engine.query.pluginClasses(prepared.manifest, plugin, prepared.judge?.manifest ?? null),
    );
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
      layout: shardLayout(prepared.snapshot.segments, scope.ports.shardCount),
      view: prepared.view.classes,
      config: prepared.corpus.retrieval,
      embedder: dense ? this.#pluginClasses(prepared, embedder) : null,
      reranker: reranker === null ? null : this.#pluginClasses(prepared, reranker),
      memtable: prepared.corpus.memtable,
      identity: scope.identity,
      embedderPlugin: dense ? embedder : null,
      rerankerPlugin: reranker,
      namespace: prepared.corpus.namespace,
      judgedBy: prepared.corpus.judgedBy,
    };
  }

  /**
   * A call that reads one corpus of one shard, with no pinned snapshot, runs on that shard in
   * one round trip ({@link ShardClient.run}): its engine answers the rounds where the
   * segments are, the same engine and the same requests as round by round, so the same
   * answer. `undefined` when the call reads more, or the shard cannot (the call then runs
   * round by round); `null` when the shard moved on.
   */
  async #runOnShard(
    scope: CallScope,
    input: QueryInput,
    prepared: readonly Prepared[],
    pinned: Pinned | null,
    prefetch: readonly string[] | null,
  ): Promise<RunOutcome | null | undefined> {
    const only = prepared[0];
    const layout = input.corpora[0]?.layout ?? [];
    if (!this.#onShard || pinned !== null || prepared.length !== 1 || only === undefined) {
      return undefined;
    }
    if (layout.length !== 1) {
      return undefined;
    }
    let outcome: ShardRunOutcome;
    try {
      outcome = await scope.telemetry.span("kiwi.call.shard.run", {}, () =>
        scope.ports.shards
          .shard({ corpus: only.corpus.name, shard: 0 })
          .run(BLOB_LAYOUT.manifest(only.snapshot.id), input, prefetch),
      );
    } catch (error) {
      // A shard that cannot, or one still on 0.3.0-rc.1 (objects take new code lazily).
      if (isPortError(error, "unsupported") || isUnknownOperation(error)) {
        return undefined;
      }
      if (isPortError(error, "stale_manifest")) {
        return null;
      }
      throw error;
    }
    switch (outcome.kind) {
      case "done":
        return {
          answer: record(JSON.parse(outcome.answer)),
          cursor: outcome.cursor,
          audit: outcome.audit as QueryAudit[],
        };
      case "invalid":
        throw new ToolRefusal("invalid_request", outcome.message);
      case "stale":
        return null;
    }
  }

  /** One attempt: the answer, or `null` when a shard moved on. */
  async #run(
    scope: CallScope,
    tool: QueryTool,
    toolRequest: JsonValue,
    prepared: readonly Prepared[],
    pinned: Pinned | null,
  ): Promise<RunOutcome | null> {
    const queryCorpora = await scope.telemetry.span("kiwi.plugins", {}, async () =>
      prepared.map((p) => this.#queryCorpus(scope, p)),
    );
    const input: QueryInput = {
      corpora: queryCorpora,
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
    const prefetch = this.#prefetchTexts(tool, toolRequest, queryCorpora);
    const onShard = await this.#runOnShard(scope, input, prepared, pinned, prefetch);
    if (onShard !== undefined) {
      return onShard;
    }
    const plugins = this.#pluginCalls.begin(prefetch);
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
        const step = await scope.telemetry.span("kiwi.engine.step", {}, async () => run.step());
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
                Promise.all(
                  step.calls.map((call) =>
                    scope.telemetry.span(`kiwi.call.${call.target.to}.${call.op}`, {}, () =>
                      this.#call(scope, prepared, pinned, call, plugins),
                    ),
                  ),
                ),
            );
            await scope.telemetry.span("kiwi.engine.reply", {}, async () => {
              run.reply(replies);
            });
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
    plugins: ShardPluginCall,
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
          return await plugins({ target: "embed", op: call.op, request: call.request });
        case "rerank":
          return await plugins({ target: "rerank", op: call.op, request: call.request });
      }
    } catch (error) {
      if (isPortError(error, "stale_manifest")) {
        return { error: `stale_manifest: ${error.message}` };
      }
      return { error: errorMessage(error) };
    }
  }

  /**
   * The texts a search's run will embed when a corpus of the call reads densely: the engine
   * embeds a search's distinct original queries, trimmed (in the common case; the run asks
   * the embedder itself when its texts differ).
   */
  #prefetchTexts(
    tool: QueryTool,
    toolRequest: JsonValue,
    corpora: readonly QueryCorpus[],
  ): readonly string[] | null {
    const args = record(toolRequest);
    if (
      tool !== "kiwi_search" ||
      this.#pluginsNow.embedder === null ||
      args.literal !== undefined ||
      !Array.isArray(args.queries) ||
      !corpora.some((corpus) => corpus.embedderPlugin !== null)
    ) {
      return null;
    }
    const texts = [
      ...new Set(args.queries.map((query) => String(query).trim()).filter((q) => q !== "")),
    ];
    return texts.length === 0 ? null : texts;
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
    prepared: readonly Prepared[],
  ): Promise<ToolAnswer> {
    const { answer, cursor, audit } = outcome;
    if (cursor !== null) {
      let sealed: string;
      try {
        sealed = await scope.cursors.seal(cursor.payload, binding);
      } catch (error) {
        if (error instanceof CursorKeyInvalid) {
          throw new ToolRefusal("unavailable", error.message);
        }
        throw error;
      }
      setAt(answer, cursor.pointer, sealed);
    }
    return {
      answer: answer as JsonValue,
      facts: answerFacts(
        answer,
        audit,
        prepared.map((p) => p.corpus.name),
      ),
    };
  }

  /**
   * The snapshot a resource's `rev` names, when it is not a corpus's current one: a commit
   * the corpus published along its served lineage (the coordinator resolves it), read by a
   * shard engine of the server's own and judged by the policy that governs the corpus now.
   * An id qualified with a corpus's namespace is looked for in that corpus only, as the
   * engine locates it. `null` lets the engine answer (the current snapshot, or `not
   * available`).
   */
  async #pinned(
    scope: CallScope,
    prepared: readonly Prepared[],
    rev: string,
    id: string,
  ): Promise<Pinned | null> {
    if (!/^[0-9a-f]{7,64}$/.test(rev) || prepared.some((p) => p.snapshot.commit.startsWith(rev))) {
      return null;
    }
    const namespaceOf = (p: Prepared): string =>
      p.corpus.namespace ?? p.corpus.snapshot.governance.namespace;
    const qualified =
      prepared.length > 1 ? prepared.findIndex((p) => id.startsWith(`${namespaceOf(p)}:`)) : -1;
    const candidates = qualified >= 0 ? [qualified] : prepared.map((_, index) => index);
    for (const index of candidates) {
      const current = prepared[index];
      if (current === undefined) {
        continue;
      }
      const found = await scope.ports.coordinator.corpus(current.corpus.name).resolveRev(rev);
      if (found === null) {
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = await readManifest(scope.ports.blobs, found.manifest);
      } catch (error) {
        // A snapshot garbage collection removed is not available any more.
        if (isPortError(error, "not_found")) {
          return null;
        }
        throw error;
      }
      const snapshot = this.#engine.query.snapshot(bytes);
      try {
        const view = this.#engine.view(
          bytes,
          scope.identity,
          current.judge?.manifest ?? current.manifest,
        );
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
}
