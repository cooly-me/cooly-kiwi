/**
 * The deployment's module (`main` in the repository root's wrangler.jsonc): the Worker entry
 * and every class over the engine's wasm modules. Everything is built per invocation from the
 * bindings; the one value the isolate keeps across invocations is its cache of
 * content-addressed values (docs/architecture.md, "Module-scope state").
 */
import buildModule from "@kiwi/engine-wasm/kiwi_build.wasm";
import queryModule from "@kiwi/engine-wasm/kiwi_query.wasm";
import { ImmutableCache } from "@kiwi/ports";
import {
  AiGateDO,
  CorpusDO,
  JobIndexDO,
  KiwiIngestEntrypoint,
  KiwiJobsWorkflow,
  KiwiShardDO,
  handleFetch,
  handleQueue,
  handleScheduled,
  wasmWorkerComponents,
  type KiwiEnv,
  type KiwiQueueMessage,
} from "./index.js";

const cache = new ImmutableCache();

const components = (env: KiwiEnv) =>
  wasmWorkerComponents(env, { module: buildModule, queryModule, cache });

export { AiGateDO, CorpusDO, JobIndexDO };

export class ShardDO extends KiwiShardDO {
  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    const built = components(env);
    super(ctx, env, built.shardEngines, built.shardPlugins);
  }
}

export class KiwiJobs extends KiwiJobsWorkflow {
  constructor(ctx: ExecutionContext, env: KiwiEnv) {
    super(ctx, env, components(env).jobs.definitions);
  }
}

export class KiwiIngest extends KiwiIngestEntrypoint {
  constructor(ctx: ExecutionContext, env: KiwiEnv) {
    super(ctx, env, components(env).orchestration.ingest);
  }
}

export default Object.freeze({
  fetch: (request: Request, env: KiwiEnv, ctx: ExecutionContext) =>
    handleFetch(components(env), request, env, ctx),
  queue: (batch: MessageBatch<KiwiQueueMessage>, env: KiwiEnv, ctx: ExecutionContext) =>
    handleQueue(components(env), batch, env, ctx),
  scheduled: (controller: ScheduledController, env: KiwiEnv, ctx: ExecutionContext) =>
    handleScheduled(components(env), controller, env, ctx),
} satisfies ExportedHandler<KiwiEnv, KiwiQueueMessage>);
