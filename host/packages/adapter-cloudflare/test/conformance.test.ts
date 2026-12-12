import { createScheduledController, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  CryptoRandom,
  GatedEmbedder,
  GatedReranker,
  LaneGate,
  OpenAIEmbeddingTransport,
  SystemClock,
  cronOf,
  isDue,
  shardName,
  type AttributeValue,
  type DeadLetter,
  type LogLevel,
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
  type CollectedLog,
  type CollectedMetric,
  type CollectedSpan,
} from "@kiwi/ports/conformance";
import { FakeAiBackend, fakeOpenAIFetch } from "@kiwi/ports/testing";
import {
  CronScheduler,
  DurableCorpusCoordinator,
  DurableShardHost,
  QueueEventBus,
  R2BlobStore,
  WorkerSecrets,
  WorkersAiEmbeddingTransport,
  WorkersAiRerankTransport,
  WorkersTelemetry,
  WorkflowJobRunner,
  JobIndex,
  DurableLaneGate,
  instanceIdOf,
  type KiwiActorStub,
  type WorkersAi,
} from "../src/index.js";
import { ManualQueue } from "./manual-queue.js";

describeBlobStore("R2", () => new R2BlobStore(env.KIWI_BLOBS));
describeBlobStore("R2 with a prefix", () => new R2BlobStore(env.KIWI_BLOBS, "deployments/acme/"));

describeShardHost("ShardDO", () => ({
  host: new DurableShardHost(env.KIWI_SHARD),
  blobs: new R2BlobStore(env.KIWI_BLOBS),
  rawRequest: (ref, request) => {
    const stub = env.KIWI_SHARD.get(
      env.KIWI_SHARD.idFromName(shardName(ref)),
    ) as unknown as KiwiActorStub<Record<string, unknown>>;
    return stub.call(request);
  },
}));

describeCorpusCoordinator("CorpusDO", () => ({
  coordinator: new DurableCorpusCoordinator(env.KIWI_CORPUS),
  now: () => Date.now(),
  // A Durable Object reads the platform clock; time passes by waiting.
  advance: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  rawRequest: (corpus, request) => {
    const stub = env.KIWI_CORPUS.get(
      env.KIWI_CORPUS.idFromName(corpus),
    ) as unknown as KiwiActorStub<Record<string, unknown>>;
    return stub.call(request);
  },
}));

describeJobRunner("Workflows", () => {
  const runner = new WorkflowJobRunner(
    env.KIWI_JOBS,
    new JobIndex(env.KIWI_JOB_INDEX),
    conformanceJobs(),
  );
  return {
    runner,
    async settle(id) {
      for (let i = 0; i < 600; i++) {
        const status = await runner.status(id);
        if (status !== null && (status.state === "succeeded" || status.state === "failed")) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`job ${id} did not settle`);
    },
  };
});

describe("Workflows job records", () => {
  it("keep the first input and the outcome after Workflows forgot the instance", async () => {
    const forgotten = new Set<string>();
    let created = 0;
    const workflow: Workflow = {
      get: async (instanceId: string) => {
        if (forgotten.has(instanceId)) {
          throw new Error("instance.not_found");
        }
        return env.KIWI_JOBS.get(instanceId);
      },
      create: async (options?: WorkflowInstanceCreateOptions) => {
        created += 1;
        return env.KIWI_JOBS.create(options);
      },
      createBatch: (batch: WorkflowInstanceCreateOptions[]) => env.KIWI_JOBS.createBatch(batch),
    };
    const runner = new WorkflowJobRunner(
      workflow,
      new JobIndex(env.KIWI_JOB_INDEX),
      conformanceJobs(),
    );
    const id = `kept/${crypto.randomUUID().slice(0, 8)}`;
    await runner.start("echo", id, { value: "first" });
    for (let i = 0; i < 400; i++) {
      const status = await runner.status(id);
      if (status?.state === "succeeded") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // Past its retention, Workflows no longer knows the instance.
    forgotten.add(instanceIdOf(id));
    const again = await runner.start("echo", id, { value: "second" });
    expect(again).toEqual({ id, state: "succeeded", output: `a:first|b|${id}`, error: null });
    expect(await runner.status(id)).toEqual(again);
    expect(created).toBe(1);
  });
});

describe("AI lane gate across isolates", () => {
  it("throttles backfill everywhere after one isolate's quota signal, and keeps queries going", async () => {
    const name = `gate-${crypto.randomUUID().slice(0, 8)}`;
    const clock = new SystemClock();
    const isolateA = new DurableLaneGate(env.KIWI_AI_GATE, clock, name);
    const isolateB = new DurableLaneGate(env.KIWI_AI_GATE, clock, name);
    await isolateA.signal("quota", null);
    expect(await isolateB.admit("backfill")).toMatchObject({
      admitted: false,
      degraded: { reason: "rate_limited" },
    });
    expect((await isolateB.admit("query")).admitted).toBe(true);
  });

  it("shares the backfill slots between isolates", async () => {
    const name = `slots-${crypto.randomUUID().slice(0, 8)}`;
    const clock = new SystemClock();
    const isolateA = new DurableLaneGate(env.KIWI_AI_GATE, clock, name);
    const isolateB = new DurableLaneGate(env.KIWI_AI_GATE, clock, name);
    const first = await isolateA.admit("backfill");
    const second = await isolateB.admit("backfill");
    expect([first.admitted, second.admitted]).toEqual([true, true]);
    expect((await isolateB.admit("backfill")).admitted).toBe(false);
    if (first.admitted) {
      await first.release();
    }
    const third = await isolateB.admit("backfill");
    expect(third.admitted).toBe(true);
  });
});

describeEventBus("Queues", (consumers, deadLetter, policy) => {
  const queue = new ManualQueue();
  const bus = new QueueEventBus(queue, consumers, deadLetter, new SystemClock(), policy);
  return { bus, settle: () => queue.drain((batch) => bus.handleBatch(batch)) };
});

describe("Queues fan-out", () => {
  it("dead-letters an event to every destination when its fan-out keeps failing", async () => {
    const queue = new ManualQueue({ maxRetries: 10, refuse: (body) => body.kind === "deliver" });
    const letters: DeadLetter[] = [];
    const sink = (destination: string) => ({
      destination,
      topics: ["kiwi.audit"],
      deliver: async () => undefined,
    });
    const bus = new QueueEventBus(
      queue,
      [sink("one"), sink("two")],
      async (letter) => void letters.push(letter),
      new SystemClock(),
      { maxAttempts: 3, backoffMs: () => 0, batchSize: 10 },
    );
    await bus.publish("kiwi.audit", [{ id: "stuck", data: { n: 1 } }]);
    await queue.drain((batch) => bus.handleBatch(batch));
    expect(
      letters.map((letter) => [letter.destination, letter.event.id, letter.event.attempt]),
    ).toEqual([
      ["one", "stuck", 3],
      ["two", "stuck", 3],
    ]);
  });
});

describe("Queues binding", () => {
  it("accepts the bus's messages on the real producer", async () => {
    const bus = new QueueEventBus(
      env.KIWI_EVENTS,
      [{ destination: "sink", topics: ["kiwi.audit"], deliver: async () => undefined }],
      async () => undefined,
      new SystemClock(),
    );
    await expect(
      bus.publish(
        "kiwi.audit",
        Array.from({ length: 150 }, (_, i) => ({ id: `e${i}`, data: { i } })),
      ),
    ).resolves.toBeUndefined();
  });
});

describeScheduler("cron triggers", (tasks) => {
  const scheduler = new CronScheduler(tasks);
  return {
    async tick(minute) {
      const reports = [];
      // Every trigger due this minute fires, each as its own `scheduled` invocation.
      for (const cron of scheduler.triggers) {
        const task = tasks.find((candidate) => cronOf(candidate.periodMinutes) === cron);
        if (task !== undefined && isDue(task.periodMinutes, minute)) {
          reports.push(
            await scheduler.scheduled(createScheduledController({ scheduledTime: minute, cron })),
          );
        }
      }
      return {
        ran: reports.flatMap((report) => report.ran),
        failed: reports.flatMap((report) => report.failed),
      };
    },
  };
});

/** Workers AI as a binding over the fake backend, failing the way Workers AI fails. */
function fakeWorkersAi(backend: FakeAiBackend): WorkersAi {
  return {
    async run(model, inputs) {
      const failure = backend.failure();
      if (failure !== null) {
        throw new Error(
          failure.reason === "quota"
            ? "AiError: 3036: Account limited: you have used up your daily free allocation of 10,000 neurons"
            : failure.reason === "rate_limited"
              ? "AiError: 3040: Capacity temporarily exceeded, please try again."
              : "AiError: 5007: Internal server error",
        );
      }
      if (model === "@cf/google/embeddinggemma-2") {
        const input = inputs.input as string[];
        return {
          object: "list",
          data: backend.embed(input).map((embedding, index) => ({
            object: "embedding",
            index,
            embedding: embedding.slice(0, Number(inputs.dimensions ?? 768)),
          })),
        };
      }
      if (model === "@cf/baai/bge-reranker-base") {
        const contexts = inputs.contexts as { text: string }[];
        const scores = backend.rerank(
          String(inputs.query),
          contexts.map((context) => context.text),
        );
        return {
          response: scores.map((score, id) => ({ id, score })).sort((a, b) => b.score - a.score),
        };
      }
      throw new Error(`unknown model ${model}`);
    },
  };
}

describeEmbedder(
  "Workers AI (EmbeddingGemma 2, 256)",
  (backend, clock) =>
    new GatedEmbedder(
      new WorkersAiEmbeddingTransport(fakeWorkersAi(backend)),
      256,
      new LaneGate(clock),
    ),
);

describeReranker(
  "Workers AI (bge-reranker-base)",
  (backend, clock) =>
    new GatedReranker(new WorkersAiRerankTransport(fakeWorkersAi(backend)), new LaneGate(clock)),
);

describeEmbedder(
  "OpenAI-compatible, on Workers",
  (backend, clock) =>
    new GatedEmbedder(
      new OpenAIEmbeddingTransport({
        baseUrl: "https://ai.test.invalid/v1",
        apiKey: "sk-test",
        model: "text-embedding-3-small",
        fetch: fakeOpenAIFetch(backend),
        now: () => clock.now(),
        maxBatch: 100,
      }),
      256,
      new LaneGate(clock),
    ),
);

describeSecrets(
  "Worker secrets",
  (values) =>
    new WorkerSecrets({ ...values, KIWI_BLOBS: env.KIWI_BLOBS, KIWI_OAUTH_KV: env.KIWI_OAUTH_KV }),
);

describe("Worker secrets bindings", () => {
  it("reads Secrets Store bindings and ignores other bindings", async () => {
    const secrets = new WorkerSecrets({
      STORE_SECRET: { get: async () => "from-store" },
      KV_BINDING: env.KIWI_OAUTH_KV,
    });
    expect(await secrets.get("STORE_SECRET")).toBe("from-store");
    expect(await secrets.get("KV_BINDING")).toBeNull();
  });
});

describeOAuthKV("Workers KV", () => ({ kv: env.KIWI_OAUTH_KV }));

describeTelemetry("Workers logs and OTLP metrics", () => {
  const lines: { line: string; level: LogLevel }[] = [];
  const pushes: unknown[] = [];
  const points: AnalyticsEngineDataPoint[] = [];
  const telemetry = new WorkersTelemetry({
    serviceName: "kiwi-test",
    clock: new SystemClock(),
    random: new CryptoRandom(),
    sink: (line, level) => lines.push({ line, level }),
    analytics: { writeDataPoint: (point) => void points.push(point ?? {}) },
    otlp: {
      endpoint: "https://otel.test.invalid",
      fetch: async (_input, init) => {
        pushes.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 200 });
      },
    },
  });
  return {
    telemetry,
    async collect() {
      await telemetry.flush();
      const records = lines.map((entry) => JSON.parse(entry.line) as Record<string, unknown>);
      const spans: CollectedSpan[] = records
        .filter((record) => record.kind === "span")
        .map((record) => {
          const events = record.events as { attributes: Record<string, string> }[];
          return {
            name: String(record.name),
            traceId: String(record.trace_id),
            spanId: String(record.span_id),
            parentSpanId: record.parent_span_id === null ? null : String(record.parent_span_id),
            attributes: record.attributes as Record<string, AttributeValue>,
            error: (record.status as { code: string }).code === "ERROR",
            exception: events[0]?.attributes["exception.message"] ?? null,
          };
        });
      const logs: CollectedLog[] = records
        .filter((record) => record.kind === "log")
        .map((record) => ({
          level: String(record.severity_text).toLowerCase() as LogLevel,
          body: String(record.body),
          attributes: record.attributes as Record<string, AttributeValue>,
          traceId: record.trace_id === null ? null : String(record.trace_id),
          spanId: record.span_id === null ? null : String(record.span_id),
        }));
      const metrics: CollectedMetric[] = [];
      type OtlpPoint = {
        attributes: { key: string; value: Record<string, string | number | boolean> }[];
        asDouble?: number;
        sum?: number;
        count?: string;
      };
      type OtlpMetric = {
        name: string;
        sum?: { dataPoints: OtlpPoint[] };
        histogram?: { dataPoints: OtlpPoint[] };
      };
      for (const push of pushes as {
        resourceMetrics: { scopeMetrics: { metrics: OtlpMetric[] }[] }[];
      }[]) {
        for (const metric of push.resourceMetrics.flatMap((r) =>
          r.scopeMetrics.flatMap((s) => s.metrics),
        )) {
          const histogram = metric.histogram !== undefined;
          for (const point of (metric.histogram ?? metric.sum)?.dataPoints ?? []) {
            metrics.push({
              name: metric.name,
              kind: histogram ? "histogram" : "counter",
              attributes: Object.fromEntries(
                point.attributes.map(({ key, value }) => {
                  const raw = Object.values(value)[0] ?? "";
                  return [key, "intValue" in value ? Number(raw) : raw];
                }),
              ),
              sum: histogram ? (point.sum ?? 0) : (point.asDouble ?? 0),
              count: histogram ? Number(point.count) : 0,
            });
          }
        }
      }
      expect(points.length).toBe(metrics.length);
      return { spans, logs, metrics };
    },
  };
});

describeClockAndRandom("Workers runtime", () => ({
  clock: new SystemClock(),
  random: new CryptoRandom(),
}));

describe("ShardDO", () => {
  it("keeps its SQLite state across stubs", async () => {
    const host = new DurableShardHost(env.KIWI_SHARD);
    const ref = { corpus: `persist-${crypto.randomUUID().slice(0, 8)}`, shard: 0 };
    await host.shard(ref).appendAudit([new TextEncoder().encode("first")]);
    expect((await new DurableShardHost(env.KIWI_SHARD).shard(ref).status()).auditSeq).toBe(1);
  });
});
