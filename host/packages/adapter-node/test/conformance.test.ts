import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  type MetricData,
} from "@opentelemetry/sdk-metrics";
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterAll, describe, expect, it } from "vitest";
import {
  CryptoRandom,
  GatedEmbedder,
  GatedReranker,
  LaneGate,
  NoopTelemetry,
  OpenAIEmbeddingTransport,
  OpenAIRerankTransport,
  SystemClock,
  type AttributeValue,
  type CoordinatorRequest,
  type JobStatus,
  type ShardRequest,
} from "@kiwi/ports";
import {
  conformanceJobs,
  describeBlobStore,
  describeClockAndRandom,
  describeCorpusCoordinator,
  describeEmbedder,
  describeEventBus,
  describeJobRunner,
  describeOAuthKV,
  describeReranker,
  describeScheduler,
  describeSecrets,
  describeShardHost,
  describeTelemetry,
  type CollectedMetric,
} from "@kiwi/ports/conformance";
import { ManualClock, ProbeEngineFactory, fakeOpenAIFetch } from "@kiwi/ports/testing";
import {
  EnvSecrets,
  FsBlobStore,
  IntervalScheduler,
  NodeCorpusCoordinator,
  NodeEventBus,
  NodeJobRunner,
  NodeShardHost,
  NodeSqlStore,
  OtelTelemetry,
  S3BlobStore,
  SqliteOAuthKV,
} from "../src/index.js";
import { fakeS3 } from "./fake-s3.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-conformance-"));
const closers: (() => Promise<void> | void)[] = [];
let counter = 0;
const fresh = (name: string): string => join(root, `${name}-${++counter}`);

afterAll(async () => {
  for (const close of closers.reverse()) {
    await close();
  }
  rmSync(root, { recursive: true, force: true });
});

describeBlobStore("filesystem", () => new FsBlobStore(fresh("blobs")));

describeBlobStore("S3", () => {
  const s3 = fakeS3("kiwi");
  return new S3BlobStore({
    endpoint: "https://s3.test.invalid",
    bucket: "kiwi",
    region: "auto",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret",
    prefix: "deployment/",
    fetch: s3.fetch,
  });
});

describeShardHost("in-process actors", () => {
  const blobs = new FsBlobStore(fresh("shard-blobs"));
  const host = new NodeShardHost({
    directory: fresh("shards"),
    blobs,
    engines: new ProbeEngineFactory(),
  });
  closers.push(() => host.close());
  return {
    host,
    blobs,
    rawRequest: (ref, request) => host.raw(ref, request as unknown as ShardRequest),
  };
});

describeCorpusCoordinator("SQLite", () => {
  const clock = new ManualClock(Date.now());
  const coordinator = new NodeCorpusCoordinator({ directory: fresh("corpora"), clock });
  closers.push(() => coordinator.close());
  return {
    coordinator,
    now: () => clock.now(),
    advance: async (ms) => clock.advance(ms),
    rawRequest: (corpus, request) =>
      coordinator.raw(corpus, request as unknown as CoordinatorRequest),
  };
});

describeJobRunner("SQLite job table", () => {
  const runner = new NodeJobRunner({
    path: join(fresh("jobs"), "jobs.sqlite"),
    definitions: conformanceJobs(),
    clock: new SystemClock(),
    telemetry: new NoopTelemetry(),
    worker: "conformance",
    concurrency: 3,
    pollMs: 20,
  });
  runner.run();
  closers.push(() => runner.stop());
  return {
    runner,
    async settle(id): Promise<JobStatus> {
      for (let i = 0; i < 1000; i++) {
        const status = await runner.status(id);
        if (status !== null && (status.state === "succeeded" || status.state === "failed")) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`job ${id} did not settle`);
    },
  };
});

describeEventBus("SQLite outbox", (consumers, deadLetter, policy) => {
  const bus = new NodeEventBus({
    path: join(fresh("outbox"), "outbox.sqlite"),
    consumers,
    deadLetter,
    policy,
    clock: new SystemClock(),
    telemetry: new NoopTelemetry(),
  });
  closers.push(() => bus.stop());
  return {
    bus,
    async settle() {
      for (let i = 0; i < 100 && bus.pending() > 0; i++) {
        await bus.deliverDue();
      }
    },
  };
});

describeScheduler("minute timer", (tasks) => {
  const scheduler = new IntervalScheduler(tasks, new SystemClock(), new NoopTelemetry());
  return { tick: (minute) => scheduler.fire(minute) };
});

const embeddingOptions = (fetchFn: typeof fetch, clock: ManualClock) => ({
  baseUrl: "https://ai.test.invalid/v1",
  apiKey: "sk-test",
  model: "text-embedding-3-small",
  fetch: fetchFn,
  now: () => clock.now(),
  maxBatch: 100,
});

describeEmbedder(
  "OpenAI-compatible",
  (backend, clock) =>
    new GatedEmbedder(
      new OpenAIEmbeddingTransport(embeddingOptions(fakeOpenAIFetch(backend), clock)),
      256,
      new LaneGate(clock),
    ),
);

describeReranker(
  "OpenAI-compatible",
  (backend, clock) =>
    new GatedReranker(
      new OpenAIRerankTransport({
        ...embeddingOptions(fakeOpenAIFetch(backend), clock),
        model: "bge-reranker-base",
      }),
      new LaneGate(clock),
    ),
);

describeSecrets("environment", (values) => new EnvSecrets({ ...values, PATH: "/usr/bin" }));

describeSecrets(
  "prefixed environment",
  (values) =>
    new EnvSecrets(
      Object.fromEntries([
        ...Object.entries(values).map(([k, v]) => [`KIWI_SECRET_${k}`, v]),
        ["WEBHOOK_KEY", "unprefixed"],
      ]),
      "KIWI_SECRET_",
    ),
);

describeOAuthKV("SQLite", () => {
  const clock = new ManualClock(Date.now());
  const sql = new NodeSqlStore(":memory:");
  closers.push(() => sql.close());
  return { kv: new SqliteOAuthKV(sql, clock), advance: async (ms) => clock.advance(ms) };
});

describeTelemetry("OpenTelemetry SDK", () => {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const telemetry = new OtelTelemetry({
    serviceName: "kiwi-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logProcessors: [new SimpleLogRecordProcessor({ exporter: logs })],
    metricExporter: metrics,
  });
  closers.push(() => telemetry.shutdown());
  const attributes = (value: Record<string, unknown>): Record<string, AttributeValue> =>
    Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, AttributeValue] =>
          typeof entry[1] === "string" ||
          typeof entry[1] === "number" ||
          typeof entry[1] === "boolean",
      ),
    );
  return {
    telemetry,
    async collect() {
      await telemetry.flush();
      const metricData: MetricData[] = metrics
        .getMetrics()
        .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics));
      const latest = new Map<string, CollectedMetric>();
      for (const metric of metricData) {
        for (const point of metric.dataPoints) {
          const value = point.value;
          const histogram = typeof value === "object" && value !== null && "sum" in value;
          const entry: CollectedMetric = {
            name: metric.descriptor.name,
            kind: histogram ? "histogram" : "counter",
            attributes: attributes(point.attributes),
            sum: histogram ? (value.sum ?? 0) : Number(value),
            count: histogram ? value.count : 0,
          };
          latest.set(`${entry.name}|${JSON.stringify(entry.attributes)}`, entry);
        }
      }
      return {
        spans: spans.getFinishedSpans().map((span) => ({
          name: span.name,
          traceId: span.spanContext().traceId,
          spanId: span.spanContext().spanId,
          parentSpanId: span.parentSpanContext?.spanId ?? null,
          attributes: attributes(span.attributes),
          error: span.status.code === 2,
          exception:
            span.events
              .find((event) => event.name === "exception")
              ?.attributes?.["exception.message"]?.toString() ?? null,
        })),
        logs: logs.getFinishedLogRecords().map((record) => ({
          level: (record.severityText ?? "info").toLowerCase() as
            "debug" | "info" | "warn" | "error",
          body: String(record.body),
          attributes: attributes(record.attributes),
          traceId: record.spanContext?.traceId ?? null,
          spanId: record.spanContext?.spanId ?? null,
        })),
        metrics: [...latest.values()],
      };
    },
  };
});

describeClockAndRandom("runtime", () => ({ clock: new SystemClock(), random: new CryptoRandom() }));

describe("NodeJobRunner loops", () => {
  it("claim jobs under a distinct worker name per loop", async () => {
    const path = join(fresh("loops"), "jobs.sqlite");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = new NodeJobRunner({
      path,
      definitions: [
        {
          kind: "wait",
          run: async (_input, job) => job.step("wait", async () => gate.then(() => "ok")),
        },
      ],
      clock: new SystemClock(),
      telemetry: new NoopTelemetry(),
      worker: "host",
      concurrency: 2,
      pollMs: 10,
    });
    runner.run();
    try {
      await runner.start("wait", "loop-a", null);
      await runner.start("wait", "loop-b", null);
      const reader = new NodeSqlStore(path);
      let claims: string[] = [];
      for (let i = 0; i < 200 && claims.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        claims = reader
          .exec("SELECT claim FROM jobs WHERE claim IS NOT NULL")
          .map((row) => String(row.claim));
      }
      reader.close();
      expect(new Set(claims.map((claim) => claim.split(":")[0]))).toEqual(
        new Set(["host-1", "host-2"]),
      );
    } finally {
      release();
      await runner.stop();
    }
  });
});
