import { join } from "node:path";
import {
  CoordinatorCore,
  RpcCorpusClient,
  RpcShardClient,
  ShardCore,
  assertCorpusName,
  assertShardRef,
  type BlobStore,
  type Clock,
  type CoordinatorRequest,
  type CorpusClient,
  type CorpusCoordinator,
  type RpcResult,
  type ShardClient,
  type ShardEngineFactory,
  type ShardPlugins,
  type ShardHost,
  type ShardRef,
  type ShardRequest,
} from "@kiwi/ports";
import { NodeSqlStore } from "./sqlite.js";

/**
 * An in-process actor: one SQLite file and one core on the process's single thread, with the
 * same interleaving as a Durable Object: each core step between awaits runs alone (the cores
 * do their reads and writes synchronously), and a step that awaits I/O (hydration) lets other
 * requests in. Requests and responses are structured-cloned, as Durable Object RPC copies
 * them, so code that runs on Node never relies on sharing memory with an actor.
 */
class Actor<Request, Core extends { dispatch(request: Request): Promise<RpcResult<unknown>> }> {
  constructor(
    readonly sql: NodeSqlStore,
    readonly core: Core,
  ) {}

  async call(request: Request): Promise<RpcResult<unknown>> {
    return structuredClone(await this.core.dispatch(structuredClone(request)));
  }
}

export interface NodeShardHostOptions {
  /** Directory holding one SQLite file per shard, at `<directory>/<corpus>/<shard>.sqlite`. */
  readonly directory: string;
  readonly blobs: BlobStore;
  readonly engines: ShardEngineFactory;
  /** What a read run on a shard reaches beyond it; none: every read is round by round. */
  readonly plugins?: ShardPlugins | null;
}

/** In-process, single-threaded shard actors, created on first use. */
export class NodeShardHost implements ShardHost {
  readonly #actors = new Map<string, Actor<ShardRequest, ShardCore>>();

  constructor(readonly options: NodeShardHostOptions) {}

  shard(ref: ShardRef): ShardClient {
    assertShardRef(ref);
    return new RpcShardClient(ref, (request) => this.#actor(ref).call(request));
  }

  /** Sends a raw wire request (tests check RPC versioning with it). */
  raw(ref: ShardRef, request: ShardRequest): Promise<RpcResult<unknown>> {
    return this.#actor(ref).call(request);
  }

  #actor(ref: ShardRef): Actor<ShardRequest, ShardCore> {
    const name = `${ref.corpus}/${ref.shard}`;
    let actor = this.#actors.get(name);
    if (actor === undefined) {
      const sql = new NodeSqlStore(join(this.options.directory, ref.corpus, `${ref.shard}.sqlite`));
      actor = new Actor(
        sql,
        new ShardCore(sql, this.options.blobs, this.options.engines, this.options.plugins ?? null),
      );
      this.#actors.set(name, actor);
    }
    return actor;
  }

  /** Closes every shard's engine and database. */
  close(): void {
    for (const actor of this.#actors.values()) {
      actor.core.close();
      actor.sql.close();
    }
    this.#actors.clear();
  }
}

export interface NodeCorpusCoordinatorOptions {
  /** Directory holding one SQLite file per corpus, `<directory>/<corpus>.sqlite`. */
  readonly directory: string;
  readonly clock: Clock;
}

/** One coordinator actor per corpus, each on its own SQLite file. */
export class NodeCorpusCoordinator implements CorpusCoordinator {
  readonly #actors = new Map<string, Actor<CoordinatorRequest, CoordinatorCore>>();

  constructor(readonly options: NodeCorpusCoordinatorOptions) {}

  corpus(name: string): CorpusClient {
    assertCorpusName(name);
    return new RpcCorpusClient(name, (request) => this.#actor(name).call(request));
  }

  raw(corpus: string, request: CoordinatorRequest): Promise<RpcResult<unknown>> {
    return this.#actor(corpus).call(request);
  }

  #actor(name: string): Actor<CoordinatorRequest, CoordinatorCore> {
    let actor = this.#actors.get(name);
    if (actor === undefined) {
      const sql = new NodeSqlStore(join(this.options.directory, `${name}.sqlite`));
      actor = new Actor(sql, new CoordinatorCore(sql, this.options.clock));
      this.#actors.set(name, actor);
    }
    return actor;
  }

  close(): void {
    for (const actor of this.#actors.values()) {
      actor.sql.close();
    }
    this.#actors.clear();
  }
}
