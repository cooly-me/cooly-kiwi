import { WasmEngine, WasmShardEngines } from "@kiwi/engine-wasm";
import { loadBuildModule, loadQueryModule } from "@kiwi/engine-wasm/node";
import { BuildOrchestration, ShardQueries, type BuildDeps } from "@kiwi/server";
import type { ForgeCredentials } from "@kiwi/connect-client";
import { ImmutableCache, type Embedder, type Reranker } from "@kiwi/ports";
import type { KiwiNode, NodeComponents } from "./serve.js";

/**
 * A self-hosted deployment's components over the engine's wasm modules: the build
 * orchestration (builds, merges, backfills, PR checks, record flushes, GC, the reconcile
 * tick), proposals and record ingest over the build module; the read tools over the query
 * module, through the shard actors (one instance of the query module per shard), with the
 * host's embedder and reranker. Bound to the deployment's ports once they exist.
 *
 *     KIWI_COMPONENTS=@kiwi/adapter-node/main node kiwi-node.mjs
 */

/** The plugin name the policy governs the embedder by: `plugin:embedder`. */
export const EMBEDDER_NAME = "embedder";
/** The plugin name the policy governs the reranker by: `plugin:reranker`. */
export const RERANKER_NAME = "reranker";

export interface NodeComposition {
  readonly module: WebAssembly.Module;
  /** The query module: shards and queries. */
  readonly queryModule: WebAssembly.Module;
  /** The most live vectors one exact dense scan of a shard reads (the engine's default if unset). */
  readonly denseCap?: number;
  /** Replacements for tests: the forge, outbound HTTP to GitHub, the embedder, the reranker. */
  readonly forge?: () => Promise<ForgeCredentials | null>;
  readonly fetch?: typeof globalThis.fetch;
  readonly githubApi?: string;
  readonly embedder?: Embedder | null;
  readonly reranker?: Reranker | null;
  /** Documents a build compiles before it reads the commit's archive (tests make it small). */
  readonly archiveThreshold?: number;
  /** Records one step of a record corpus's rewrite compiles (tests make it small). */
  readonly rewriteBatch?: number;
  /**
   * Whether a call that reads one shard runs on it in one call (default); off, every call
   * runs round by round (tests compare the two).
   */
  readonly onShard?: boolean;
}

export function wasmNodeComponents(
  composition: NodeComposition,
): NodeComponents & { readonly orchestration: BuildOrchestration } {
  const engine = new WasmEngine(composition.module, { query: composition.queryModule });
  let deps: BuildDeps | null = null;
  let reranker: Reranker | null = null;
  const bound = (): BuildDeps => {
    if (deps === null) {
      throw new Error("the deployment's ports are not attached yet");
    }
    return deps;
  };
  const orchestration = new BuildOrchestration(bound);
  // The process's cache of content-addressed values, shared by the server and its queries.
  const cache = new ImmutableCache();
  const query = new ShardQueries({
    engine,
    cache,
    ...(composition.onShard === undefined ? {} : { onShard: composition.onShard }),
    plugins: () => ({
      embedder: bound().embedder,
      reranker: reranker === null ? null : { port: reranker, name: RERANKER_NAME, network: true },
    }),
  });
  return {
    engine,
    cache,
    query,
    shardPlugins: query.shardPlugins,
    proposals: orchestration.proposals,
    ingest: orchestration.ingest,
    signals: orchestration.signals,
    jobs: orchestration.jobs,
    shardEngines: new WasmShardEngines(
      composition.queryModule,
      composition.denseCap === undefined ? {} : { denseCap: composition.denseCap },
    ),
    orchestration,
    attach(node: KiwiNode): void {
      const host = node.host;
      const embedder = composition.embedder !== undefined ? composition.embedder : host.embedder;
      reranker = composition.reranker !== undefined ? composition.reranker : host.reranker;
      deps = {
        config: node.config,
        engine,
        clock: host.clock,
        random: host.random,
        blobs: host.blobs,
        coordinator: host.coordinator,
        shards: host.shards,
        jobs: host.jobs,
        events: host.events,
        telemetry: host.telemetry,
        forge: composition.forge ?? (() => node.server.runtime.forge()),
        ...(node.source === null ? {} : { source: node.source }),
        fetch: composition.fetch ?? ((input, init) => globalThis.fetch(input, init)),
        embedder: embedder === null ? null : { port: embedder, name: EMBEDDER_NAME, network: true },
        ...(composition.githubApi === undefined ? {} : { githubApi: composition.githubApi }),
        ...(composition.archiveThreshold === undefined
          ? {}
          : { archiveThreshold: composition.archiveThreshold }),
        ...(composition.rewriteBatch === undefined
          ? {}
          : { rewriteBatch: composition.rewriteBatch }),
      };
    },
  };
}

/** `KIWI_COMPONENTS`'s entry: the components over the package's wasm modules. */
export default async function nodeComponents(): Promise<NodeComponents> {
  const [module, queryModule] = await Promise.all([loadBuildModule(), loadQueryModule()]);
  return wasmNodeComponents({ module, queryModule });
}
