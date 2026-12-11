import { UnboundShardEngines, WasmEngine, type QuerySide } from "@kiwi/engine-wasm";
import { loadBuildModule } from "@kiwi/engine-wasm/node";
import {
  BuildOrchestration,
  UnservedQueries,
  type BuildDeps,
  type QueryOrchestrator,
} from "@kiwi/server";
import type { ShardEngineFactory } from "@kiwi/ports";
import type { KiwiNode, NodeComponents } from "./serve.js";

/**
 * A self-hosted deployment's components over the engine's wasm build module: the build
 * orchestration (builds, merges, backfills, PR checks, record flushes, GC, the reconcile
 * tick), proposals and record ingest, bound to the deployment's ports once they exist.
 *
 *     KIWI_COMPONENTS=@kiwi/adapter-node/main node kiwi-node.mjs
 *
 * The query side is given by `query`; without it, read tools are refused as unavailable.
 */

/** The plugin name the policy governs the embedder by: `plugin:embedder`. */
export const EMBEDDER_NAME = "embedder";

export interface NodeComposition {
  readonly module: WebAssembly.Module;
  readonly query?: {
    readonly engine: QuerySide;
    readonly orchestrator: QueryOrchestrator;
    readonly shardEngines: ShardEngineFactory;
  };
}

export function wasmNodeComponents(composition: NodeComposition): NodeComponents {
  const engine = new WasmEngine(
    composition.module,
    composition.query === undefined ? {} : { query: composition.query.engine },
  );
  let deps: BuildDeps | null = null;
  const orchestration = new BuildOrchestration(() => {
    if (deps === null) {
      throw new Error("the deployment's ports are not attached yet");
    }
    return deps;
  });
  return {
    engine,
    query: composition.query?.orchestrator ?? new UnservedQueries(),
    proposals: orchestration.proposals,
    ingest: orchestration.ingest,
    signals: orchestration.signals,
    jobs: orchestration.jobs,
    shardEngines: composition.query?.shardEngines ?? new UnboundShardEngines(),
    attach(node: KiwiNode): void {
      const host = node.host;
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
        forge: () => node.server.runtime.forge(),
        fetch: (input, init) => globalThis.fetch(input, init),
        embedder:
          host.embedder === null
            ? null
            : { port: host.embedder, name: EMBEDDER_NAME, network: true },
      };
    },
  };
}

/** `KIWI_COMPONENTS`'s entry: the components over the package's build module. */
export default async function nodeComponents(): Promise<NodeComponents> {
  return wasmNodeComponents({ module: await loadBuildModule() });
}
