import {
  EngineError,
  type BlockReader,
  type EmbedderSpec,
  type EngineIdentity,
  type EngineQuery,
  type LocalShard,
  type QueryAudit,
  type QueryCall,
  type QueryInput,
  type QueryReply,
  type QueryRun,
  type QuerySnapshot,
  type QueryStep,
  type View,
} from "@kiwi/engine";
import {
  PortError,
  type MemtableReader,
  type ShardEngine,
  type ShardEngineContext,
  type ShardEngineFactory,
} from "@kiwi/ports";
import { z } from "zod";
import {
  instantiateQueryModule,
  type RawMemtableRow,
  type RawQueryModule,
  type RawQueryRun,
  type RawShardEngine,
  type RawSnapshot,
} from "./raw.js";

/**
 * The engine's query side over a wasm module (`crates/kiwi-wasm`): views, the stepped
 * coordinator a server runs, and the shard engines a shard actor opens. Each holds its own
 * instance of the module, made on first use; nothing lives at module scope.
 */

const classesSchema = z.object({ classes: z.array(z.string()) });

const targetSchema = z.discriminatedUnion("to", [
  z.object({
    to: z.literal("shard"),
    corpus: z.number().int().min(0),
    shard: z.number().int().min(0),
  }),
  z.object({ to: z.literal("pinned"), shard: z.number().int().min(0) }),
  z.object({ to: z.literal("embed"), corpus: z.number().int().min(0) }),
  z.object({ to: z.literal("rerank") }),
]);

const auditSchema = z.object({
  namespace: z.string(),
  sections: z.array(z.string()),
  blocked: z.number().int().min(0),
  degraded: z.boolean(),
});

const stepSchema = z.union([
  z.object({
    calls: z.array(z.object({ target: targetSchema, op: z.string(), request: z.string() })),
  }),
  z.object({
    done: z.object({
      answer: z.string(),
      cursor: z.object({ pointer: z.string(), payload: z.string() }).nullable(),
      audit: z.array(auditSchema),
    }),
  }),
  z.object({ invalid: z.string() }),
  z.object({ stale: z.string() }),
]);

const summarySchema = z.object({
  segments: z.array(z.object({ id: z.string() })),
  embedder: z
    .object({ name: z.string(), model: z.string(), dims: z.number().int(), network: z.boolean() })
    .nullable(),
});

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs a module call, turning its failure into an {@link EngineError}. */
function call<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof EngineError) {
      throw error;
    }
    throw new EngineError(message(error));
  }
}

function json<T>(schema: z.ZodType<T>, text: string, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new EngineError(`the engine answered ${what} with text that is not JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new EngineError(`the engine answered ${what} with an unexpected shape`);
  }
  return parsed.data;
}

export function identityJson(identity: EngineIdentity): Record<string, unknown> {
  return {
    principal: identity.principal,
    client: identity.client,
    channel: identity.channel,
    ...(identity.labels === null ? {} : { session_labels: identity.labels }),
  };
}

function pluginJson(plugin: EmbedderSpec): Record<string, unknown> {
  return { name: plugin.name, model: plugin.model, dims: plugin.dims, network: plugin.network };
}

/** A decoded manifest of one instance. */
class WasmSnapshot implements QuerySnapshot {
  readonly id: string;
  readonly commit: string;
  readonly embedder: EmbedderSpec | null;
  readonly segments: readonly string[];
  #raw: RawSnapshot | null;

  constructor(
    readonly owner: RawQueryModule,
    raw: RawSnapshot,
    summary: z.infer<typeof summarySchema>,
  ) {
    this.#raw = raw;
    this.id = raw.id;
    this.commit = raw.commit;
    this.embedder = summary.embedder;
    this.segments = summary.segments.map((segment) => segment.id);
  }

  get raw(): RawSnapshot {
    if (this.#raw === null) {
      throw new EngineError("the snapshot was closed");
    }
    return this.#raw;
  }

  close(): void {
    this.#raw?.free();
    this.#raw = null;
  }
}

function queryJson(input: QueryInput): string {
  return JSON.stringify({
    corpora: input.corpora.map((corpus) => ({
      layout: corpus.layout,
      view: corpus.view,
      ...(corpus.config === undefined || corpus.config === null ? {} : { config: corpus.config }),
      ...(corpus.embedder === undefined || corpus.embedder === null
        ? {}
        : { embedder: corpus.embedder }),
      ...(corpus.reranker === undefined || corpus.reranker === null
        ? {}
        : { reranker: corpus.reranker }),
      ...(corpus.memtable === undefined || corpus.memtable === null
        ? {}
        : { memtable: corpus.memtable }),
      ...(corpus.identity === undefined || corpus.identity === null
        ? {}
        : { identity: identityJson(corpus.identity) }),
      ...(corpus.embedderPlugin === undefined || corpus.embedderPlugin === null
        ? {}
        : { embedder_plugin: pluginJson(corpus.embedderPlugin) }),
      ...(corpus.rerankerPlugin === undefined || corpus.rerankerPlugin === null
        ? {}
        : { reranker_plugin: pluginJson(corpus.rerankerPlugin) }),
      ...(corpus.namespace === undefined || corpus.namespace === null
        ? {}
        : { namespace: corpus.namespace }),
    })),
    tool: input.tool,
    request: input.request,
    ...(input.pinned === undefined || input.pinned === null ? {} : { pinned: input.pinned }),
  });
}

/** A stepped run of one instance. */
class WasmQueryRun implements QueryRun {
  #raw: RawQueryRun | null;

  constructor(
    readonly owner: RawQueryModule,
    raw: RawQueryRun,
  ) {
    this.#raw = raw;
  }

  get #run(): RawQueryRun {
    if (this.#raw === null) {
      throw new EngineError("the run was closed");
    }
    return this.#raw;
  }

  #snapshot(snapshot: QuerySnapshot): RawSnapshot {
    if (!(snapshot instanceof WasmSnapshot) || snapshot.owner !== this.owner) {
      throw new EngineError("a snapshot of another engine instance");
    }
    return snapshot.raw;
  }

  setSnapshot(index: number, snapshot: QuerySnapshot): void {
    const raw = this.#snapshot(snapshot);
    call(() => this.#run.setSnapshot(index, raw));
  }

  setPinned(snapshot: QuerySnapshot): void {
    const raw = this.#snapshot(snapshot);
    call(() => this.#run.setPinned(raw));
  }

  step(): QueryStep {
    const step = json(
      stepSchema,
      call(() => this.#run.step()),
      "a step",
    );
    if ("calls" in step) {
      return { kind: "calls", calls: step.calls as QueryCall[] };
    }
    if ("done" in step) {
      return {
        kind: "done",
        answer: step.done.answer,
        cursor: step.done.cursor,
        audit: step.done.audit as QueryAudit[],
      };
    }
    if ("invalid" in step) {
      return { kind: "invalid", message: step.invalid };
    }
    return { kind: "stale", message: step.stale };
  }

  reply(replies: readonly QueryReply[]): void {
    const raw = replies.map((reply) => (reply instanceof Uint8Array ? reply : reply.error));
    call(() => this.#run.reply(raw));
  }

  close(): void {
    this.#raw?.free();
    this.#raw = null;
  }
}

/**
 * The query side over one instance of a module: the query module, or the build module,
 * which exports the same calls.
 */
export class WasmQuery implements EngineQuery {
  readonly #raw: () => RawQueryModule;

  constructor(raw: () => RawQueryModule) {
    this.#raw = raw;
  }

  /** The classes `identity` may read in `manifest`, judged by `judge`'s policy if given. */
  view(manifest: Uint8Array, identity: EngineIdentity, judge?: Uint8Array | null): View {
    const raw = this.#raw();
    const answer = call(() =>
      judge === null || judge === undefined
        ? raw.view(manifest, JSON.stringify(identityJson(identity)))
        : raw.view(manifest, JSON.stringify(identityJson(identity)), judge),
    );
    return {
      classes: json(classesSchema, answer, "a view").classes,
      principal: identity.principal,
      client: identity.client,
    };
  }

  snapshot(manifest: Uint8Array): QuerySnapshot {
    const raw = this.#raw();
    const snapshot = call(() => new raw.Snapshot(manifest));
    try {
      const summary = json(
        summarySchema,
        call(() => raw.manifest_summary(manifest)),
        "a summary",
      );
      return new WasmSnapshot(raw, snapshot, summary);
    } catch (error) {
      snapshot.free();
      throw error;
    }
  }

  pluginClasses(manifest: Uint8Array, plugin: EmbedderSpec): readonly string[] {
    const raw = this.#raw();
    const answer = call(() => raw.embedder_classes(manifest, JSON.stringify(pluginJson(plugin))));
    return json(classesSchema, answer, "a plugin's classes").classes;
  }

  run(input: QueryInput): QueryRun {
    const raw = this.#raw();
    return new WasmQueryRun(
      raw,
      call(() => new raw.QueryRun(queryJson(input))),
    );
  }

  openShard(snapshot: QuerySnapshot, segments: readonly string[], blocks: BlockReader): LocalShard {
    const raw = this.#raw();
    if (!(snapshot instanceof WasmSnapshot) || snapshot.owner !== raw) {
      throw new EngineError("a snapshot of another engine instance");
    }
    let engine: RawShardEngine | null = call(
      () => new raw.ShardEngine(snapshot.raw, [...segments], blocks),
    );
    return {
      query(op: string, request: Uint8Array): Uint8Array {
        if (engine === null) {
          throw new EngineError("the shard was closed");
        }
        const open = engine;
        return call(() => open.query(op, request));
      },
      close(): void {
        engine?.free();
        engine = null;
      },
    };
  }
}

// ---------------------------------------------------------------------------------------
// Shards.
// ---------------------------------------------------------------------------------------

export interface WasmShardEnginesOptions {
  /**
   * The most live vectors one exact dense scan of a shard reads (the engine's default,
   * 250,000, when unset); a shard holding more answers without dense candidates and says
   * `degraded`.
   */
  readonly denseCap?: number;
}

/** The content id (64 hex digits) a blob key ends in. */
function contentId(key: string): string {
  const match = /([0-9a-f]{64})(?:\.seg)?$/.exec(key);
  if (match?.[1] === undefined) {
    throw new PortError("invalid_argument", `${key} names no content id`);
  }
  return match[1];
}

/** One shard's instance of the module, and the snapshot it decoded last. */
interface ShardInstance {
  readonly raw: RawQueryModule;
  snapshot: { readonly id: string; readonly raw: RawSnapshot } | null;
}

/** The memtable rows, as the engine indexes them. */
function memtableRows(memtable: MemtableReader): RawMemtableRow[] {
  const rows: RawMemtableRow[] = [];
  for (const row of memtable.scan()) {
    rows.push({
      path: row.path,
      version: row.version,
      deleted: row.deleted,
      ...(row.body === null ? {} : { body: row.body }),
      ...(row.vector === null ? {} : { vector: row.vector }),
    });
  }
  return rows;
}

/** Turns an engine failure into the port's errors, which survive the shard's transport. */
function shardFailure(error: unknown): PortError {
  if (error instanceof PortError) {
    return error;
  }
  const text = message(error);
  return text.startsWith("stale_manifest")
    ? new PortError("stale_manifest", text)
    : new PortError("invalid_argument", `the shard engine failed: ${text}`);
}

/**
 * The shard engines of a deployment over the query module: one instance of the module per
 * shard (its own memory, reused from one manifest to the next), the snapshot it serves
 * decoded once per manifest, its segments read from the shard's SQLite through the
 * `BlockSource`, and its memtable indexed again whenever it changes.
 */
export class WasmShardEngines implements ShardEngineFactory {
  readonly #module: WebAssembly.Module;
  readonly #options: WasmShardEnginesOptions;
  readonly #instances = new Map<string, ShardInstance>();

  constructor(module: WebAssembly.Module, options: WasmShardEnginesOptions = {}) {
    this.#module = module;
    this.#options = options;
  }

  #instance(context: ShardEngineContext): ShardInstance {
    const name = `${context.ref.corpus}/${context.ref.shard}`;
    let instance = this.#instances.get(name);
    if (instance === undefined) {
      instance = { raw: instantiateQueryModule(this.#module), snapshot: null };
      this.#instances.set(name, instance);
    }
    return instance;
  }

  /** Bytes of wasm memory a shard's instance holds (its high-water mark: memory never shrinks). */
  memory(ref: ShardEngineContext["ref"]): number {
    const instance = this.#instances.get(`${ref.corpus}/${ref.shard}`);
    return instance === undefined ? 0 : instance.raw.initSync().memory.buffer.byteLength;
  }

  async open(context: ShardEngineContext): Promise<ShardEngine> {
    const instance = this.#instance(context);
    const id = contentId(context.manifest);
    if (instance.snapshot?.id !== id) {
      const bytes = await context.loadManifest();
      const raw = instance.raw;
      let snapshot: RawSnapshot;
      try {
        snapshot = new raw.Snapshot(bytes);
      } catch (error) {
        throw new PortError("integrity", `manifest ${id} does not decode: ${message(error)}`);
      }
      if (snapshot.id !== id) {
        snapshot.free();
        throw new PortError("integrity", `manifest ${id} does not match its id`);
      }
      // Another open may have decoded it meanwhile.
      if (instance.snapshot?.id === id) {
        snapshot.free();
      } else {
        instance.snapshot?.raw.free();
        instance.snapshot = { id, raw: snapshot };
      }
    }
    const snapshot = instance.snapshot;
    if (snapshot === null) {
      throw new PortError("stale_manifest", `manifest ${id} is no longer decoded`);
    }
    const keys = new Map(context.segments.map((key) => [contentId(key), key]));
    const readBlock = (segment: string, offset: number, length: number): Uint8Array => {
      const key = keys.get(segment);
      if (key === undefined) {
        throw new PortError("not_found", `segment ${segment} is not held`);
      }
      return context.blocks.read(key, offset, length);
    };
    let engine: RawShardEngine;
    try {
      engine = new instance.raw.ShardEngine(snapshot.raw, [...keys.keys()], readBlock);
    } catch (error) {
      throw shardFailure(error);
    }
    if (this.#options.denseCap !== undefined) {
      engine.setDenseCap(this.#options.denseCap);
    }
    return new WasmShard(engine, context.memtable);
  }
}

/** One opened shard engine, with its memtable kept current. */
class WasmShard implements ShardEngine {
  #engine: RawShardEngine | null;
  readonly #memtable: MemtableReader;
  /** The memtable version the engine indexed; -1: none yet. */
  #indexed = -1;

  constructor(engine: RawShardEngine, memtable: MemtableReader) {
    this.#engine = engine;
    this.#memtable = memtable;
  }

  query(op: string, request: Uint8Array): Uint8Array {
    const engine = this.#engine;
    if (engine === null) {
      throw new PortError("stale_manifest", "the shard engine was closed");
    }
    try {
      const version = this.#memtable.version;
      // A shard that never held a memtable row has nothing to index.
      if (version !== this.#indexed && (this.#indexed >= 0 || this.#memtable.count() > 0)) {
        engine.setMemtable(memtableRows(this.#memtable));
        this.#indexed = version;
      }
      return engine.query(op, request);
    } catch (error) {
      throw shardFailure(error);
    }
  }

  close(): void {
    this.#engine?.free();
    this.#engine = null;
  }
}
