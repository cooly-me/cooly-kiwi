import {
  CryptoRandom,
  SystemClock,
  deadLettersToBlobStore,
  type BlobStore,
  type Clock,
  type CorpusCoordinator,
  type DeliveryPolicy,
  type Embedder,
  type EventConsumer,
  type JobDefinition,
  type OAuthKV,
  type Random,
  type Reranker,
  type Secrets,
  type ShardHost,
  type Telemetry,
} from "@kiwi/ports";
import { workersAiEmbedder, workersAiReranker } from "./ai.js";
import { DurableLaneGate } from "./ai-gate.js";
import { JobIndex } from "./job-index.js";
import { R2BlobStore } from "./blob-r2.js";
import { DurableCorpusCoordinator, DurableShardHost } from "./durable.js";
import type { KiwiEnv } from "./env.js";
import { QueueEventBus } from "./events.js";
import { WorkflowJobRunner } from "./jobs.js";
import { residentEnv } from "./jurisdiction.js";
import { WorkerSecrets } from "./secrets.js";
import { WorkersTelemetry } from "./telemetry.js";

export * from "./ai.js";
export * from "./ai-gate.js";
export * from "./job-index.js";
export * from "./blob-r2.js";
export * from "./compose.js";
export * from "./durable.js";
export * from "./env.js";
export * from "./events.js";
export * from "./jobs.js";
export * from "./jurisdiction.js";
export * from "./residency.js";
export * from "./scheduler.js";
export * from "./secrets.js";
export * from "./sql.js";
export * from "./telemetry.js";
export * from "./worker.js";

export interface WorkerPortsOptions {
  readonly jobs: readonly JobDefinition[];
  readonly consumers: readonly EventConsumer[];
  readonly delivery?: DeliveryPolicy;
  readonly serviceName?: string;
  /** An OTLP collector for metrics; Workers Logs carries spans and logs on its own. */
  readonly otlpEndpoint?: string;
  readonly otlpHeaders?: Readonly<Record<string, string>>;
}

/** The ports of one request (or one queue batch, one tick), built from the bindings. */
export interface WorkerPorts {
  readonly clock: Clock;
  readonly random: Random;
  readonly telemetry: Telemetry;
  readonly secrets: Secrets;
  readonly blobs: BlobStore;
  readonly shards: ShardHost;
  readonly coordinator: CorpusCoordinator;
  readonly jobs: WorkflowJobRunner;
  readonly events: QueueEventBus;
  readonly oauthKV: OAuthKV;
  readonly embedder: Embedder | null;
  readonly reranker: Reranker | null;
}

/**
 * Builds the ports for one invocation. Everything is per invocation (no module state);
 * what must be shared lives in Durable Objects (the AI gate, job records). Flush the
 * telemetry with `ctx.waitUntil(ports.telemetry.flush())`. The deployment's jurisdiction is
 * applied to the bindings here (`residentEnv`).
 */
export function createWorkerPorts(bindings: KiwiEnv, options: WorkerPortsOptions): WorkerPorts {
  const env = residentEnv(bindings);
  const clock = new SystemClock();
  const random = new CryptoRandom();
  const blobs = new R2BlobStore(env.KIWI_BLOBS);
  const telemetry = new WorkersTelemetry({
    serviceName: options.serviceName ?? "kiwi",
    clock,
    random,
    ...(env.KIWI_METRICS === undefined ? {} : { analytics: env.KIWI_METRICS }),
    ...(options.otlpEndpoint === undefined
      ? {}
      : { otlp: { endpoint: options.otlpEndpoint, headers: options.otlpHeaders ?? {} } }),
  });
  const gate = new DurableLaneGate(env.KIWI_AI_GATE, clock);
  return {
    clock,
    random,
    telemetry,
    secrets: new WorkerSecrets(env as unknown as Record<string, unknown>),
    blobs,
    shards: new DurableShardHost(env.KIWI_SHARD),
    coordinator: new DurableCorpusCoordinator(env.KIWI_CORPUS),
    jobs: new WorkflowJobRunner(env.KIWI_JOBS, new JobIndex(env.KIWI_JOB_INDEX), options.jobs),
    events: new QueueEventBus(
      env.KIWI_EVENTS,
      options.consumers,
      deadLettersToBlobStore(blobs, clock),
      clock,
      options.delivery,
    ),
    oauthKV: env.KIWI_OAUTH_KV,
    embedder:
      env.KIWI_AI === undefined
        ? null
        : workersAiEmbedder(
            env.KIWI_AI as unknown as Parameters<typeof workersAiEmbedder>[0],
            gate,
          ),
    reranker:
      env.KIWI_AI === undefined
        ? null
        : workersAiReranker(
            env.KIWI_AI as unknown as Parameters<typeof workersAiReranker>[0],
            gate,
          ),
  };
}
