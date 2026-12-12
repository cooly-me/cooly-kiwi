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
  type MemtableRow,
  type ShardEngine,
  type ShardEngineContext,
  type ShardEngineFactory,
  type ShardPluginCall,
  type ShardRunOutcome,
  type ShardRunReply,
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
      ...(corpus.judgedBy === undefined || corpus.judgedBy === null
        ? {}
        : { judged_by: corpus.judgedBy }),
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

  pluginClasses(
    manifest: Uint8Array,
    plugin: EmbedderSpec,
    judge?: Uint8Array | null,
  ): readonly string[] {
    const raw = this.#raw();
    const spec = JSON.stringify(pluginJson(plugin));
    const answer = call(() =>
      judge === null || judge === undefined
        ? raw.embedder_classes(manifest, spec)
        : raw.embedder_classes(manifest, spec, judge),
    );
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
  /**
   * The wasm memory a shard's instance may keep between operations
   * ({@link SHARD_MEMORY_LIMIT} by default). Wasm memory never shrinks: an instance past it
   * is dropped after the operation, and the shard's next operation starts a fresh one.
   */
  readonly maxMemory?: number;
  /** How long an instance may go unused before it is dropped (five minutes by default). */
  readonly idleMs?: number;
  /** The time, in milliseconds (`Date.now` by default). */
  readonly now?: () => number;
  /**
   * Runs `fn` once after `ms` (by default a `setTimeout` that never keeps a process alive):
   * idle instances are dropped on it even when no other shard is used.
   */
  readonly schedule?: (fn: () => void, ms: number) => void;
}

function defaultSchedule(fn: () => void, ms: number): void {
  const timer: unknown = setTimeout(fn, ms);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref(): void }).unref();
  }
}

/** The memory a shard's instance may keep: the engine's caches and one operation's set. */
export const SHARD_MEMORY_LIMIT = 20 * 1024 * 1024;
const IDLE_MS = 5 * 60_000;

/** The content id (64 hex digits) a blob key ends in. */
function contentId(key: string): string {
  const match = /([0-9a-f]{64})(?:\.seg)?$/.exec(key);
  if (match?.[1] === undefined) {
    throw new PortError("invalid_argument", `${key} names no content id`);
  }
  return match[1];
}

/** One shard's instance of the module, the snapshot it decoded last, and its engines. */
interface ShardInstance {
  readonly name: string;
  readonly raw: RawQueryModule;
  snapshot: { readonly id: string; readonly raw: RawSnapshot } | null;
  lastUsed: number;
  readonly engines: Set<WasmShard>;
}

/** Memtable rows, as the engine indexes them. */
function memtableRows(rows: Iterable<MemtableRow>): RawMemtableRow[] {
  const out: RawMemtableRow[] = [];
  for (const row of rows) {
    out.push({
      path: row.path,
      version: row.version,
      deleted: row.deleted,
      ...(row.body === null ? {} : { body: row.body }),
      ...(row.vector === null ? {} : { vector: row.vector }),
    });
  }
  return out;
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
 * `BlockSource`, and its memtable indexed again whenever it changes. An instance whose
 * memory passes the limit after an operation, or that went unused too long, is dropped;
 * the shard's next operation opens a fresh one from the manifest it kept.
 */
export class WasmShardEngines implements ShardEngineFactory {
  readonly #module: WebAssembly.Module;
  readonly #options: WasmShardEnginesOptions;
  readonly #instances = new Map<string, ShardInstance>();
  /** Whether a sweep is scheduled. */
  #sweeping = false;

  constructor(module: WebAssembly.Module, options: WasmShardEnginesOptions = {}) {
    this.#module = module;
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** The shard's live instance, made when it has none. */
  instance(name: string): ShardInstance {
    this.#sweep(name);
    let instance = this.#instances.get(name);
    if (instance === undefined) {
      instance = {
        name,
        raw: instantiateQueryModule(this.#module),
        snapshot: null,
        lastUsed: this.#now(),
        engines: new Set(),
      };
      this.#instances.set(name, instance);
    }
    instance.lastUsed = this.#now();
    this.#arm();
    return instance;
  }

  /** Drops every instance (but `keep`) unused for longer than the idle time. */
  #sweep(keep: string | null): void {
    const idle = this.#now() - (this.#options.idleMs ?? IDLE_MS);
    for (const instance of [...this.#instances.values()]) {
      if (instance.name !== keep && instance.lastUsed < idle) {
        this.#retire(instance);
      }
    }
  }

  /**
   * Schedules a sweep while any instance lives, so an idle one is dropped on time even
   * when no shard is used again: one pending sweep at a time, an idle time apart.
   */
  #arm(): void {
    if (this.#sweeping || this.#instances.size === 0) {
      return;
    }
    this.#sweeping = true;
    (this.#options.schedule ?? defaultSchedule)(() => {
      this.#sweeping = false;
      this.#sweep(null);
      this.#arm();
    }, this.#options.idleMs ?? IDLE_MS);
  }

  /** Drops an instance: its engines let go of it, and its memory goes with it. */
  #retire(instance: ShardInstance): void {
    if (this.#instances.get(instance.name) === instance) {
      this.#instances.delete(instance.name);
    }
    for (const engine of instance.engines) {
      engine.release();
    }
    instance.engines.clear();
    instance.snapshot?.raw.free();
    instance.snapshot = null;
  }

  /** After an operation: an instance past the memory limit is dropped. */
  settled(instance: ShardInstance): void {
    instance.lastUsed = this.#now();
    this.#sweep(instance.name);
    const limit = this.#options.maxMemory ?? SHARD_MEMORY_LIMIT;
    if (instance.raw.initSync().memory.buffer.byteLength > limit) {
      this.#retire(instance);
    }
  }

  /** Shards holding an instance now. */
  get instances(): number {
    return this.#instances.size;
  }

  /** Bytes of wasm memory a shard's instance holds (its high-water mark: memory never shrinks). */
  memory(ref: ShardEngineContext["ref"]): number {
    const instance = this.#instances.get(`${ref.corpus}/${ref.shard}`);
    return instance === undefined ? 0 : instance.raw.initSync().memory.buffer.byteLength;
  }

  async open(context: ShardEngineContext): Promise<ShardEngine> {
    const name = `${context.ref.corpus}/${context.ref.shard}`;
    const id = contentId(context.manifest);
    // Kept by the engine, so it opens again after its instance was dropped.
    const manifest = await context.loadManifest();
    const shard = new WasmShard(this, name, id, manifest, context, this.#options.denseCap);
    // Opening now checks the manifest and the segments, and fails here rather than later.
    shard.ensure();
    return shard;
  }
}

/** One opened shard engine, with its memtable kept current; it opens again when dropped. */
class WasmShard implements ShardEngine {
  readonly #factory: WasmShardEngines;
  readonly #name: string;
  readonly #id: string;
  /** The manifest's bytes, kept to open again on a fresh instance. */
  readonly #manifest: Uint8Array;
  readonly #keys: Map<string, string>;
  readonly #context: ShardEngineContext;
  readonly #denseCap: number | undefined;
  #open: { instance: ShardInstance; engine: RawShardEngine } | null = null;
  #closed = false;
  /** The memtable version the engine indexed; -1: none yet. */
  #indexed = -1;

  constructor(
    factory: WasmShardEngines,
    name: string,
    id: string,
    manifest: Uint8Array,
    context: ShardEngineContext,
    denseCap: number | undefined,
  ) {
    this.#factory = factory;
    this.#name = name;
    this.#id = id;
    this.#manifest = manifest;
    this.#context = context;
    this.#denseCap = denseCap;
    this.#keys = new Map(context.segments.map((key) => [contentId(key), key]));
  }

  /** The engine over the shard's live instance, opened again after the instance was dropped. */
  ensure(): { instance: ShardInstance; engine: RawShardEngine } {
    if (this.#closed) {
      throw new PortError("stale_manifest", "the shard engine was closed");
    }
    if (this.#open !== null) {
      return this.#open;
    }
    const instance = this.#factory.instance(this.#name);
    if (instance.snapshot?.id !== this.#id) {
      let snapshot: RawSnapshot;
      try {
        snapshot = new instance.raw.Snapshot(this.#manifest);
      } catch (error) {
        throw new PortError("integrity", `manifest ${this.#id} does not decode: ${message(error)}`);
      }
      if (snapshot.id !== this.#id) {
        snapshot.free();
        throw new PortError("integrity", `manifest ${this.#id} does not match its id`);
      }
      instance.snapshot?.raw.free();
      instance.snapshot = { id: this.#id, raw: snapshot };
    }
    const snapshot = instance.snapshot;
    const readBlock = (segment: string, offset: number, length: number): Uint8Array => {
      const key = this.#keys.get(segment);
      if (key === undefined) {
        throw new PortError("not_found", `segment ${segment} is not held`);
      }
      return this.#context.blocks.read(key, offset, length);
    };
    let engine: RawShardEngine;
    try {
      engine = new instance.raw.ShardEngine(snapshot.raw, [...this.#keys.keys()], readBlock);
    } catch (error) {
      throw shardFailure(error);
    }
    if (this.#denseCap !== undefined) {
      engine.setDenseCap(this.#denseCap);
    }
    instance.engines.add(this);
    this.#indexed = -1;
    this.#open = { instance, engine };
    return this.#open;
  }

  /** Lets go of the instance (it is being dropped); the next query opens again. */
  release(): void {
    this.#open?.engine.free();
    this.#open = null;
  }

  query(op: string, request: Uint8Array): Uint8Array {
    const { instance, engine } = this.ensure();
    try {
      const memtable = this.#context.memtable;
      if (this.#indexed < 0) {
        // A fresh engine indexes every row shown; a shard that holds none has nothing to.
        const version = memtable.version;
        if (memtable.count() > 0) {
          engine.setMemtable(memtableRows(memtable.scan()));
        }
        this.#indexed = version;
      } else if (memtable.version !== this.#indexed) {
        // Then only what changed since: rows written, and rows gone.
        const changes = memtable.changes(this.#indexed);
        engine.applyMemtable(memtableRows(changes.rows), [...changes.removed]);
        this.#indexed = changes.version;
      }
      return engine.query(op, request);
    } catch (error) {
      throw shardFailure(error);
    } finally {
      this.#factory.settled(instance);
    }
  }

  /**
   * Runs a read tool here: the stepped coordinator on this shard's instance, over a snapshot
   * of its own (so nothing the shard does meanwhile, a new activation or a dropped instance,
   * frees what the run reads), its shard calls answered by {@link query} as a round trip
   * would answer them, its embedder and reranker calls through `plugins`.
   */
  async run(input: unknown, plugins: ShardPluginCall): Promise<ShardRunOutcome> {
    const { instance } = this.ensure();
    const raw = instance.raw;
    let snapshot: RawSnapshot | null = null;
    let run: RawQueryRun | null = null;
    try {
      snapshot = call(() => new raw.Snapshot(this.#manifest));
      const open = call(() => new raw.QueryRun(queryJson(input as QueryInput)));
      run = open;
      const own = snapshot;
      call(() => open.setSnapshot(0, own));
      for (let round = 0; round < MAX_RUN_ROUNDS; round += 1) {
        const step = json(
          stepSchema,
          call(() => open.step()),
          "a step",
        );
        if ("done" in step) {
          return {
            kind: "done",
            answer: step.done.answer,
            cursor: step.done.cursor,
            audit: step.done.audit,
          };
        }
        if ("invalid" in step) {
          return { kind: "invalid", message: step.invalid };
        }
        if ("stale" in step) {
          return { kind: "stale", message: step.stale };
        }
        const replies = await Promise.all(step.calls.map((c) => this.#answer(c, plugins)));
        call(() =>
          open.reply(replies.map((reply) => (reply instanceof Uint8Array ? reply : reply.error))),
        );
      }
      throw new EngineError(`a run took more than ${MAX_RUN_ROUNDS} rounds`);
    } finally {
      run?.free();
      snapshot?.free();
    }
  }

  /** One call of a run's round: this shard's, or a plugin's. */
  async #answer(
    target: { target: z.infer<typeof targetSchema>; op: string; request: string },
    plugins: ShardPluginCall,
  ): Promise<ShardRunReply> {
    const to = target.target;
    if (to.to === "embed" || to.to === "rerank") {
      try {
        return await plugins({ target: to.to, op: target.op, request: target.request });
      } catch (error) {
        return { error: message(error) };
      }
    }
    if (to.to !== "shard" || to.corpus !== 0 || to.shard !== 0) {
      throw new PortError("unsupported", "a run on a shard reads that shard alone");
    }
    try {
      return this.query(target.op, new TextEncoder().encode(target.request));
    } catch (error) {
      const failure = shardFailure(error);
      return {
        error:
          failure.code === "stale_manifest"
            ? `stale_manifest: ${failure.message}`
            : failure.message,
      };
    }
  }

  close(): void {
    const open = this.#open;
    this.release();
    open?.instance.engines.delete(this);
    this.#closed = true;
  }
}

/** The rounds a run on a shard may take, as the server's loop allows. */
const MAX_RUN_ROUNDS = 4096;
