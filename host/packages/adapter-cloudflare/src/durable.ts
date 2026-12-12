import { DurableObject } from "cloudflare:workers";
import {
  CoordinatorCore,
  RpcCorpusClient,
  RpcShardClient,
  ShardCore,
  SystemClock,
  assertCorpusName,
  assertShardRef,
  shardName,
  type CoordinatorRequest,
  type CorpusClient,
  type CorpusCoordinator,
  type RpcResult,
  type ShardClient,
  type ShardEngineFactory,
  type ShardHost,
  type ShardPlugins,
  type ShardRef,
  type ShardRequest,
} from "@kiwi/ports";
import { R2BlobStore } from "./blob-r2.js";
import type { KiwiEnv } from "./env.js";
import { ResidencyError, assertResidency } from "./residency.js";
import { DurableSqlStore } from "./sql.js";

/** The RPC surface both Kiwi Durable Objects expose: one versioned call. */
export interface KiwiActorStub<Request> {
  call(request: Request): Promise<RpcResult<unknown>>;
}

/**
 * The `ShardDO` class over an engine factory: one object per `(corpus, shard)`, holding the
 * shard's segments, memtable and audit chain in its SQLite storage. The Worker entry
 * subclasses it with a two-argument constructor that names its engine, and the plugins a
 * read run on the shard reaches (without them, every read is answered round by round).
 */
export class KiwiShardDO extends DurableObject<KiwiEnv> implements KiwiActorStub<ShardRequest> {
  readonly #core: ShardCore;

  constructor(
    ctx: DurableObjectState,
    env: KiwiEnv,
    engines: ShardEngineFactory,
    plugins: ShardPlugins | null = null,
  ) {
    super(ctx, env);
    this.#core = new ShardCore(
      new DurableSqlStore(ctx.storage),
      new R2BlobStore(env.KIWI_BLOBS),
      engines,
      plugins,
    );
  }

  call(request: ShardRequest): Promise<RpcResult<unknown>> {
    return this.#core.dispatch(request);
  }
}

/** The `ShardDO` class for an engine factory (tests and compositions that hold one). */
export function createShardDO(engines: ShardEngineFactory): typeof DurableObject<KiwiEnv> {
  return class ShardDO extends KiwiShardDO {
    constructor(ctx: DurableObjectState, env: KiwiEnv) {
      super(ctx, env, engines);
    }
  };
}

/**
 * The `CorpusDO` class: one object per corpus, its coordinator. Before its first call it
 * checks the deployment's residency (`assertResidency`) and refuses every call on a mismatch.
 */
export class CorpusDO extends DurableObject<KiwiEnv> implements KiwiActorStub<CoordinatorRequest> {
  readonly #core: CoordinatorCore;
  #resident: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    this.#core = new CoordinatorCore(new DurableSqlStore(ctx.storage), new SystemClock());
  }

  async call(request: CoordinatorRequest): Promise<RpcResult<unknown>> {
    // The workers types predate `DurableObjectId.jurisdiction`, which the runtime sets.
    const id = this.ctx.id as DurableObjectId & { readonly jurisdiction?: string };
    // A refusal stands for the object's lifetime; a failure to read the records is retried.
    this.#resident ??= assertResidency(this.env, this.ctx.storage, id.jurisdiction).catch(
      (error: unknown) => {
        if (!(error instanceof ResidencyError)) this.#resident = null;
        throw error;
      },
    );
    await this.#resident;
    return this.#core.dispatch(request);
  }
}

function stub<Request>(namespace: DurableObjectNamespace, name: string): KiwiActorStub<Request> {
  return namespace.get(namespace.idFromName(name)) as unknown as KiwiActorStub<Request>;
}

/** Shards as Durable Objects, addressed by `<corpus>/<shard>`. */
export class DurableShardHost implements ShardHost {
  constructor(readonly namespace: DurableObjectNamespace) {}

  shard(ref: ShardRef): ShardClient {
    assertShardRef(ref);
    const actor = stub<ShardRequest>(this.namespace, shardName(ref));
    return new RpcShardClient(ref, (request) => actor.call(request));
  }
}

/** Corpus coordinators as Durable Objects, addressed by corpus name. */
export class DurableCorpusCoordinator implements CorpusCoordinator {
  constructor(readonly namespace: DurableObjectNamespace) {}

  corpus(name: string): CorpusClient {
    assertCorpusName(name);
    const actor = stub<CoordinatorRequest>(this.namespace, name);
    return new RpcCorpusClient(name, (request) => actor.call(request));
  }
}
