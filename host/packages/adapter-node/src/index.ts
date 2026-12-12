import { hostname } from "node:os";
import { join } from "node:path";
import {
  CryptoRandom,
  GatedEmbedder,
  GatedReranker,
  LaneGate,
  NoopTelemetry,
  OpenAIEmbeddingTransport,
  OpenAIRerankTransport,
  SystemClock,
  deadLettersToBlobStore,
  type BlobStore,
  type Clock,
  type CorpusCoordinator,
  type DeliveryPolicy,
  type Embedder,
  type EventConsumer,
  type JobDefinition,
  type OpenAICompatibleOptions,
  type OpenAIEmbeddingOptions,
  type Random,
  type Reranker,
  type ScheduledTask,
  type Secrets,
  type ShardEngineFactory,
  type ShardPlugins,
  type ShardHost,
  type Telemetry,
} from "@kiwi/ports";
import { NodeCorpusCoordinator, NodeShardHost } from "./actors.js";
import { FsBlobStore } from "./blob-fs.js";
import { S3BlobStore, type S3BlobStoreOptions } from "./blob-s3.js";
import { EnvSecrets, SqliteOAuthKV } from "./platform.js";
import { NodeSqlStore } from "./sqlite.js";
import { IntervalScheduler, NodeEventBus, NodeJobRunner } from "./workers.js";

export * from "./actors.js";
export * from "./blob-fs.js";
export * from "./blob-s3.js";
export * from "./git-source.js";
export * from "./platform.js";
export * from "./public-fetch.js";
export * from "./serve.js";
export * from "./sqlite.js";
export * from "./telemetry.js";
export * from "./workers.js";

export interface NodeHostConfig {
  /** Where the SQLite files (and, with the filesystem store, the blobs) live. */
  readonly dataDir: string;
  /** The blob store: the filesystem under `dataDir/blobs`, or an S3-compatible bucket. */
  readonly blobs: { readonly kind: "fs" } | ({ readonly kind: "s3" } & S3BlobStoreOptions);
  readonly engines: ShardEngineFactory;
  /** What a read run on a shard reaches beyond it (the query embedder, the reranker). */
  readonly plugins?: ShardPlugins | null;
  readonly jobs: readonly JobDefinition[];
  readonly consumers: readonly EventConsumer[];
  /** How the outbox retries and dead-letters (the ports' default otherwise). */
  readonly delivery?: DeliveryPolicy;
  readonly tasks: readonly ScheduledTask[];
  /** An OpenAI-compatible embedding endpoint and the vector length; none for lexical only. */
  readonly embedder?: OpenAIEmbeddingOptions & { readonly dimensions: number };
  readonly reranker?: OpenAICompatibleOptions;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Prefix of the environment variables that hold secrets. */
  readonly secretPrefix?: string;
  /** Where secrets the environment lacks are read from, one file per name. */
  readonly secretsDir?: string;
  readonly telemetry?: Telemetry;
  readonly clock?: Clock;
  readonly random?: Random;
}

/** Every port of a self-hosted deployment, wired. */
export interface NodeHost {
  readonly clock: Clock;
  readonly random: Random;
  readonly telemetry: Telemetry;
  readonly secrets: Secrets;
  readonly blobs: BlobStore;
  readonly shards: NodeShardHost & ShardHost;
  readonly coordinator: NodeCorpusCoordinator & CorpusCoordinator;
  readonly jobs: NodeJobRunner;
  readonly events: NodeEventBus;
  readonly scheduler: IntervalScheduler;
  readonly oauthKV: SqliteOAuthKV;
  readonly embedder: Embedder | null;
  readonly reranker: Reranker | null;
  /** Starts the job, delivery and scheduler loops. */
  run(): void;
  /** Stops the loops and closes every database. */
  stop(): Promise<void>;
}

export function createNodeHost(config: NodeHostConfig): NodeHost {
  const clock = config.clock ?? new SystemClock();
  const random = config.random ?? new CryptoRandom();
  const telemetry = config.telemetry ?? new NoopTelemetry();
  const blobs: BlobStore =
    config.blobs.kind === "fs"
      ? new FsBlobStore(join(config.dataDir, "blobs"))
      : new S3BlobStore(config.blobs);
  const shards = new NodeShardHost({
    directory: join(config.dataDir, "shards"),
    blobs,
    engines: config.engines,
    plugins: config.plugins ?? null,
  });
  const coordinator = new NodeCorpusCoordinator({
    directory: join(config.dataDir, "corpora"),
    clock,
  });
  const jobs = new NodeJobRunner({
    path: join(config.dataDir, "jobs.sqlite"),
    definitions: config.jobs,
    clock,
    telemetry,
    worker: `${hostname().replace(/:/g, "-")}-${process.pid}`,
  });
  const events = new NodeEventBus({
    path: join(config.dataDir, "outbox.sqlite"),
    consumers: config.consumers,
    deadLetter: deadLettersToBlobStore(blobs, clock),
    clock,
    telemetry,
    ...(config.delivery === undefined ? {} : { policy: config.delivery }),
  });
  const scheduler = new IntervalScheduler(config.tasks, clock, telemetry);
  const kvStore = new NodeSqlStore(join(config.dataDir, "oauth.sqlite"));
  const oauthKV = new SqliteOAuthKV(kvStore, clock);
  const gate = new LaneGate(clock);
  const embedder =
    config.embedder === undefined
      ? null
      : new GatedEmbedder(
          new OpenAIEmbeddingTransport(config.embedder),
          config.embedder.dimensions,
          gate,
        );
  const reranker =
    config.reranker === undefined
      ? null
      : new GatedReranker(new OpenAIRerankTransport(config.reranker), gate);
  return {
    clock,
    random,
    telemetry,
    secrets: new EnvSecrets(config.env, config.secretPrefix ?? "", config.secretsDir ?? null),
    blobs,
    shards,
    coordinator,
    jobs,
    events,
    scheduler,
    oauthKV,
    embedder,
    reranker,
    run() {
      jobs.run();
      events.run();
      scheduler.run();
    },
    async stop() {
      scheduler.stop();
      await Promise.all([jobs.stop(), events.stop()]);
      shards.close();
      coordinator.close();
      kvStore.close();
      await telemetry.flush();
    },
  };
}
