import {
  toHex,
  type Attributes,
  type Clock,
  type LogLevel,
  type Random,
  type Span,
  type Telemetry,
} from "@kiwi/ports";

/**
 * Telemetry native to Workers. Spans and logs are structured JSON log lines following
 * OpenTelemetry's field names (`trace_id`, `span_id`, `parent_span_id`, `severity_text`,
 * `attributes`, …); Workers Logs collects them and exports them over OTLP to any
 * destination. Metrics are aggregated in the instance and, at `flush`, pushed as OTLP/HTTP
 * JSON to a collector's `/v1/metrics` and written to Analytics Engine (which backs
 * `kiwi_admin stats`). Each instance aggregates its own metrics; nothing is module-wide.
 */
export interface WorkersTelemetryOptions {
  readonly serviceName: string;
  readonly clock: Clock;
  readonly random: Random;
  /** Where a JSON line goes; Workers Logs by default. */
  readonly sink?: (line: string, level: LogLevel) => void;
  readonly analytics?: AnalyticsEngineDataset;
  readonly otlp?: {
    /** The collector's base URL; metrics go to `<endpoint>/v1/metrics`. */
    readonly endpoint: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly fetch?: typeof fetch;
  };
}

interface Aggregate {
  readonly name: string;
  readonly kind: "counter" | "histogram";
  readonly attributes: Attributes;
  sum: number;
  count: number;
  min: number;
  max: number;
}

function workersLog(line: string, level: LogLevel): void {
  // Workers Logs captures console output; this is the one place Kiwi writes to it.
  // eslint-disable-next-line no-console
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
}

export class WorkersTelemetry implements Telemetry {
  readonly #options: WorkersTelemetryOptions;
  readonly #sink: (line: string, level: LogLevel) => void;
  readonly #aggregates = new Map<string, Aggregate>();
  #windowStart: number;

  constructor(options: WorkersTelemetryOptions) {
    this.#options = options;
    this.#sink = options.sink ?? workersLog;
    this.#windowStart = options.clock.now();
  }

  span<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
    return this.#run(toHex(this.#options.random.bytes(16)), null, name, attributes, fn);
  }

  log(level: LogLevel, body: string, attributes?: Attributes): void {
    this.#log(null, null, level, body, attributes);
  }

  count(name: string, value = 1, attributes: Attributes = {}): void {
    this.#aggregate(name, "counter", attributes, value);
  }

  record(name: string, value: number, attributes: Attributes = {}): void {
    this.#aggregate(name, "histogram", attributes, value);
  }

  async flush(): Promise<void> {
    if (this.#aggregates.size === 0) {
      return;
    }
    const aggregates = [...this.#aggregates.values()];
    const start = this.#windowStart;
    const end = this.#options.clock.now();
    this.#aggregates.clear();
    this.#windowStart = end;
    const analytics = this.#options.analytics;
    if (analytics !== undefined) {
      for (const aggregate of aggregates) {
        analytics.writeDataPoint({
          indexes: [aggregate.name],
          blobs: [aggregate.name, aggregate.kind, JSON.stringify(aggregate.attributes)],
          doubles: [aggregate.sum, aggregate.count, aggregate.min, aggregate.max],
        });
      }
    }
    const otlp = this.#options.otlp;
    if (otlp !== undefined) {
      const response = await (otlp.fetch ?? fetch)(
        `${otlp.endpoint.replace(/\/+$/, "")}/v1/metrics`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...otlp.headers },
          body: JSON.stringify(this.#otlpMetrics(aggregates, start, end)),
        },
      );
      await response.body?.cancel();
      if (!response.ok) {
        this.log("warn", "OTLP metrics push failed", {
          "http.response.status_code": response.status,
        });
      }
    }
  }

  async #run<T>(
    traceId: string,
    parentSpanId: string | null,
    name: string,
    attributes: Attributes,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> {
    const spanId = toHex(this.#options.random.bytes(8));
    const start = this.#options.clock.now();
    const recorded: Record<string, string | number | boolean> = { ...attributes };
    const handle: Span = {
      traceId,
      spanId,
      setAttributes: (more) => Object.assign(recorded, more),
      log: (level, body, more) => this.#log(traceId, spanId, level, body, more),
      span: (childName, childAttributes, child) =>
        this.#run(traceId, spanId, childName, childAttributes, child),
    };
    let failure: unknown = undefined;
    let failed = false;
    try {
      return await fn(handle);
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      const end = this.#options.clock.now();
      const exception =
        failure instanceof Error
          ? { type: failure.name, message: failure.message }
          : { type: "Error", message: String(failure) };
      this.#emit("info", {
        kind: "span",
        name,
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        start_time_unix_nano: String(start * 1e6),
        end_time_unix_nano: String(end * 1e6),
        duration_ms: end - start,
        attributes: recorded,
        status: failed ? { code: "ERROR", message: exception.message } : { code: "OK" },
        events: failed
          ? [
              {
                name: "exception",
                attributes: {
                  "exception.type": exception.type,
                  "exception.message": exception.message,
                },
              },
            ]
          : [],
      });
    }
  }

  #log(
    traceId: string | null,
    spanId: string | null,
    level: LogLevel,
    body: string,
    attributes?: Attributes,
  ): void {
    this.#emit(level, {
      kind: "log",
      time_unix_nano: String(this.#options.clock.now() * 1e6),
      severity_text: level.toUpperCase(),
      body,
      attributes: attributes ?? {},
      trace_id: traceId,
      span_id: spanId,
    });
  }

  #emit(level: LogLevel, record: Record<string, unknown>): void {
    this.#sink(JSON.stringify({ "service.name": this.#options.serviceName, ...record }), level);
  }

  #aggregate(
    name: string,
    kind: "counter" | "histogram",
    attributes: Attributes,
    value: number,
  ): void {
    const key = `${kind}\u0000${name}\u0000${JSON.stringify(Object.entries(attributes).sort())}`;
    const aggregate = this.#aggregates.get(key) ?? {
      name,
      kind,
      attributes: { ...attributes },
      sum: 0,
      count: 0,
      min: Number.POSITIVE_INFINITY,
      max: Number.NEGATIVE_INFINITY,
    };
    aggregate.sum += value;
    aggregate.count += 1;
    aggregate.min = Math.min(aggregate.min, value);
    aggregate.max = Math.max(aggregate.max, value);
    this.#aggregates.set(key, aggregate);
  }

  /** OTLP/HTTP JSON `ExportMetricsServiceRequest`, delta temporality. */
  #otlpMetrics(aggregates: readonly Aggregate[], start: number, end: number): unknown {
    const attributes = (values: Attributes): unknown[] =>
      Object.entries(values).map(([key, value]) => ({
        key,
        value:
          typeof value === "string"
            ? { stringValue: value }
            : typeof value === "boolean"
              ? { boolValue: value }
              : Number.isInteger(value)
                ? { intValue: String(value) }
                : { doubleValue: value },
      }));
    const times = { startTimeUnixNano: String(start * 1e6), timeUnixNano: String(end * 1e6) };
    const byName = new Map<string, Aggregate[]>();
    for (const aggregate of aggregates) {
      byName.set(aggregate.name, [...(byName.get(aggregate.name) ?? []), aggregate]);
    }
    return {
      resourceMetrics: [
        {
          resource: { attributes: attributes({ "service.name": this.#options.serviceName }) },
          scopeMetrics: [
            {
              scope: { name: "kiwi" },
              metrics: [...byName].map(([name, points]) =>
                points[0]?.kind === "histogram"
                  ? {
                      name,
                      histogram: {
                        aggregationTemporality: 1,
                        dataPoints: points.map((point) => ({
                          ...times,
                          attributes: attributes(point.attributes),
                          count: String(point.count),
                          sum: point.sum,
                          min: point.min,
                          max: point.max,
                          bucketCounts: [String(point.count)],
                          explicitBounds: [],
                        })),
                      },
                    }
                  : {
                      name,
                      sum: {
                        aggregationTemporality: 1,
                        isMonotonic: true,
                        dataPoints: points.map((point) => ({
                          ...times,
                          attributes: attributes(point.attributes),
                          asDouble: point.sum,
                        })),
                      },
                    },
              ),
            },
          ],
        },
      ],
    };
  }
}
