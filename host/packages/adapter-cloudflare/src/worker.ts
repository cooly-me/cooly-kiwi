import { WorkerEntrypoint } from "cloudflare:workers";
import {
  DeferredEventBus,
  KiwiServer,
  type IngestAnswer,
  type RecordIngest,
  TELEMETRY_DELIVERY,
  type KiwiComponents,
  type OtlpTarget,
} from "@kiwi/server";
import {
  deadLettersToBlobStore,
  errorMessage,
  type ShardEngineFactory,
  type ShardPlugins,
} from "@kiwi/ports";
import { workerConfig } from "./config.js";
import type { KiwiEnv } from "./env.js";
import { QueueEventBus, type KiwiQueueMessage, type QueueProducer } from "./events.js";
import { createWorkerPorts, type WorkerPorts } from "./index.js";
import { CronScheduler } from "./scheduler.js";
import { WorkersTelemetry } from "./telemetry.js";

/**
 * The Worker entry. One Worker holds the server and every class; the deployment's module
 * (`src/main.ts`, which names the engine binding) is these handlers and classes over its
 * components:
 *
 * ```ts
 * const components = (env: KiwiEnv) => wasmWorkerComponents(env, { module: buildModule });
 * export { CorpusDO, JobIndexDO, AiGateDO } from "@kiwi/adapter-cloudflare";
 * export class ShardDO extends KiwiShardDO {
 *   constructor(ctx: DurableObjectState, env: KiwiEnv) {
 *     const c = components(env);
 *     super(ctx, env, c.shardEngines, c.shardPlugins);
 *   }
 * }
 * export class KiwiJobs extends KiwiJobsWorkflow {
 *   constructor(ctx: ExecutionContext, env: KiwiEnv) { super(ctx, env, components(env).jobs.definitions); }
 * }
 * export class KiwiIngest extends KiwiIngestEntrypoint {
 *   constructor(ctx: ExecutionContext, env: KiwiEnv) { super(ctx, env, components(env).orchestration.ingest); }
 * }
 * export default Object.freeze({
 *   fetch: (request: Request, env: KiwiEnv, ctx: ExecutionContext) => handleFetch(components(env), request, env, ctx),
 *   queue: (batch: MessageBatch<KiwiQueueMessage>, env: KiwiEnv, ctx: ExecutionContext) => handleQueue(components(env), batch, env, ctx),
 *   scheduled: (controller: ScheduledController, env: KiwiEnv, ctx: ExecutionContext) => handleScheduled(components(env), controller, env, ctx),
 * });
 * ```
 *
 * Everything is built per invocation from the bindings, and what must be shared lives in
 * Durable Objects, R2 and KV. The one value the module keeps is its `ImmutableCache` of
 * content-addressed values (`cache` in `WorkerComposition`), which spares a warm
 * isolate the blob reads and the parsing a request would otherwise repeat.
 */

/** The components of a deployment on Workers, with the engine its shards open. */
export type WorkerComponents = KiwiComponents & {
  readonly shardEngines: ShardEngineFactory;
  /** What a shard's runs reach beyond it (the query embedder, the reranker); none: round by round. */
  readonly shardPlugins?: ShardPlugins;
};

/** What a composition may replace (tests: outbound HTTP and the queue). */
export interface WorkerOverrides {
  readonly fetch?: typeof globalThis.fetch;
  readonly queue?: QueueProducer;
}

/** The deployment's variables beside its bindings. */
function variables(env: KiwiEnv): Readonly<Record<string, unknown>> {
  return env as unknown as Readonly<Record<string, unknown>>;
}

/** The rate limiter binding (`ratelimits` in wrangler.jsonc), when the Worker has one. */
interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

function rateLimiterOf(env: KiwiEnv): RateLimiter | null {
  const binding = variables(env).KIWI_RATE_LIMIT;
  return typeof binding === "object" && binding !== null && "limit" in binding
    ? (binding as RateLimiter)
    : null;
}

/** The server of one invocation, and the ports it runs on. */
export function workerServer(
  components: WorkerComponents,
  env: KiwiEnv,
  overrides: WorkerOverrides = {},
): { server: KiwiServer; ports: WorkerPorts } {
  const config = workerConfig(variables(env));
  const ports = createWorkerPorts(env, { jobs: components.jobs.definitions, consumers: [] });
  const fetch = overrides.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const queue = overrides.queue ?? env.KIWI_EVENTS;
  const limiter = rateLimiterOf(env);
  const server: KiwiServer = new KiwiServer({
    config,
    components,
    clock: ports.clock,
    random: ports.random,
    secrets: ports.secrets,
    blobs: ports.blobs,
    shards: ports.shards,
    coordinator: ports.coordinator,
    jobs: ports.jobs,
    events: new DeferredEventBus(
      async () =>
        new QueueEventBus(
          queue,
          await server.consumers(),
          deadLettersToBlobStore(ports.blobs, ports.clock),
          ports.clock,
          TELEMETRY_DELIVERY,
        ),
    ),
    oauthKV: ports.oauthKV,
    telemetry: ports.telemetry,
    telemetryWith: (target: OtlpTarget) =>
      new WorkersTelemetry({
        serviceName: "kiwi",
        clock: ports.clock,
        random: ports.random,
        ...(env.KIWI_METRICS === undefined ? {} : { analytics: env.KIWI_METRICS }),
        otlp: { endpoint: target.endpoint, headers: target.headers, fetch },
      }),
    fetch,
    ...(limiter === null
      ? {}
      : { admit: async (key: string) => (await limiter.limit({ key })).success }),
  });
  return { server, ports };
}

/** The Worker's `fetch`. */
export function handleFetch(
  components: WorkerComponents,
  request: Request,
  env: KiwiEnv,
  ctx: ExecutionContext,
  overrides: WorkerOverrides = {},
): Promise<Response> {
  return workerServer(components, env, overrides).server.fetch(request, ctx);
}

/**
 * The Worker's `queue`: fans telemetry events out to the destinations of the served
 * governance and delivers them, each destination retried and dead-lettered on its own.
 */
export async function handleQueue(
  components: WorkerComponents,
  batch: Pick<MessageBatch<KiwiQueueMessage>, "messages">,
  env: KiwiEnv,
  ctx: ExecutionContext,
  overrides: WorkerOverrides = {},
): Promise<void> {
  const { server, ports } = workerServer(components, env, overrides);
  const bus = new QueueEventBus(
    overrides.queue ?? env.KIWI_EVENTS,
    await server.consumers(),
    deadLettersToBlobStore(ports.blobs, ports.clock),
    ports.clock,
    TELEMETRY_DELIVERY,
  );
  try {
    await bus.handleBatch(batch);
  } finally {
    ctx.waitUntil(server.runtime.flushTelemetry());
  }
}

/** The cron expressions the server's tasks need (`triggers.crons` in wrangler.jsonc). */
export function kiwiCrons(components: WorkerComponents, env: KiwiEnv): readonly string[] {
  return new CronScheduler(workerServer(components, env).server.tasks()).triggers;
}

/** The Worker's `scheduled`: runs the server's tasks due for the trigger that fired. */
export async function handleScheduled(
  components: WorkerComponents,
  controller: ScheduledController,
  env: KiwiEnv,
  ctx: ExecutionContext,
): Promise<void> {
  const { server, ports } = workerServer(components, env);
  const report = await new CronScheduler(server.tasks()).scheduled(controller);
  for (const failure of report.failed) {
    ports.telemetry.log("error", "scheduled task failed", {
      "kiwi.task": failure.task,
      "exception.message": errorMessage(failure.error),
    });
  }
  ctx.waitUntil(server.runtime.flushTelemetry());
}

/**
 * Record ingest over RPC, for a Worker on the same account with a Service Binding to this
 * one: `env.KIWI.ingest("tickets", "sync-bot", {op: "write", records: [...]})`. The binding
 * is the credential; the caller names a principal of the served directory.
 */
export class KiwiIngestEntrypoint extends WorkerEntrypoint<KiwiEnv> {
  readonly #ingest: RecordIngest | null;

  constructor(ctx: ExecutionContext, env: KiwiEnv, ingest: RecordIngest | null) {
    super(ctx, env);
    this.#ingest = ingest;
  }

  async ingest(corpus: string, principal: string, body: unknown): Promise<IngestAnswer> {
    if (this.#ingest === null) {
      return {
        ok: false,
        status: 404,
        error: "not_found",
        message: "this deployment takes no records",
      };
    }
    return this.#ingest.rpc(corpus, principal, body);
  }
}
