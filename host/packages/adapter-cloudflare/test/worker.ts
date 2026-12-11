/**
 * The test Worker: the adapter's classes and the Worker entry over test components, in the
 * shape a deployment's `src/main.ts` takes over the engine binding.
 */
import { conformanceJobs } from "@kiwi/ports/conformance";
import { ProbeEngineFactory } from "@kiwi/ports/testing";
import { fakeComponents } from "@kiwi/server/testing";
import {
  AiGateDO,
  CorpusDO,
  JobIndexDO,
  KiwiJobsWorkflow,
  KiwiShardDO,
  handleFetch,
  handleQueue,
  handleScheduled,
  type KiwiEnv,
  type KiwiQueueMessage,
  type WorkerComponents,
} from "../src/index.js";

export { AiGateDO, CorpusDO, JobIndexDO };

/** The fake components, with the conformance jobs and probe shards the port suites use. */
export const components = (env: KiwiEnv): WorkerComponents => {
  const fake = fakeComponents(
    String((env as unknown as Record<string, unknown>).KIWI_CORPUS_NAME ?? "default"),
  );
  return {
    ...fake,
    shardEngines: new ProbeEngineFactory(),
    jobs: { definitions: [...fake.jobs.definitions, ...conformanceJobs()] },
  };
};

export class ShardDO extends KiwiShardDO {
  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env, components(env).shardEngines);
  }
}

export class KiwiJobs extends KiwiJobsWorkflow {
  constructor(ctx: ExecutionContext, env: KiwiEnv) {
    super(ctx, env, components(env).jobs.definitions);
  }
}

export default {
  fetch: (request: Request, env: KiwiEnv, ctx: ExecutionContext) =>
    handleFetch(components(env), request, env, ctx),
  queue: (batch: MessageBatch<KiwiQueueMessage>, env: KiwiEnv, ctx: ExecutionContext) =>
    handleQueue(components(env), batch, env, ctx),
  scheduled: (controller: ScheduledController, env: KiwiEnv, ctx: ExecutionContext) =>
    handleScheduled(components(env), controller, env, ctx),
} satisfies ExportedHandler<KiwiEnv, KiwiQueueMessage>;
