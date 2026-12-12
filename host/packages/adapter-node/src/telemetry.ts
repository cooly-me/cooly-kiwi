import type { Agent as HttpAgent } from "node:http";
import type { Agent as HttpsAgent } from "node:https";
import {
  ROOT_CONTEXT,
  SeverityNumber,
  SpanStatusCode,
  trace,
  type Context,
  type Counter,
  type Histogram,
  type Logger,
  type Meter,
  type Span as OtelSpan,
  type Tracer,
} from "@opentelemetry/api";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
  type LogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { Attributes, LogLevel, Span, Telemetry } from "@kiwi/ports";

const SEVERITY: Readonly<Record<LogLevel, SeverityNumber>> = Object.freeze({
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
});

export interface OtelTelemetryOptions {
  readonly serviceName: string;
  readonly serviceVersion?: string;
  /** Span processors; {@link otlpExporters} builds batch processors over OTLP/HTTP. */
  readonly spanProcessors: readonly SpanProcessor[];
  readonly logProcessors: readonly LogRecordProcessor[];
  readonly metricExporter: PushMetricExporter | null;
  /** Metrics are aggregated and exported once per interval (default one minute). */
  readonly metricIntervalMs?: number;
}

/** Telemetry through the OpenTelemetry SDK. */
export class OtelTelemetry implements Telemetry {
  readonly #tracerProvider: TracerProvider;
  readonly #loggerProvider: LoggerProvider;
  readonly #meterProvider: MeterProvider;
  readonly #tracer: Tracer;
  readonly #logger: Logger;
  readonly #meter: Meter;
  readonly #counters = new Map<string, Counter>();
  readonly #histograms = new Map<string, Histogram>();

  constructor(options: OtelTelemetryOptions) {
    const resource = resourceFromAttributes({
      "service.name": options.serviceName,
      ...(options.serviceVersion === undefined
        ? {}
        : { "service.version": options.serviceVersion }),
    });
    this.#tracerProvider = new TracerProvider({
      resource,
      spanProcessors: [...options.spanProcessors],
    });
    this.#loggerProvider = new LoggerProvider({ resource, processors: [...options.logProcessors] });
    this.#meterProvider = new MeterProvider({
      resource,
      readers:
        options.metricExporter === null
          ? []
          : [
              new PeriodicExportingMetricReader({
                exporter: options.metricExporter,
                exportIntervalMillis: options.metricIntervalMs ?? 60_000,
              }),
            ],
    });
    this.#tracer = this.#tracerProvider.getTracer("kiwi");
    this.#logger = this.#loggerProvider.getLogger("kiwi");
    this.#meter = this.#meterProvider.getMeter("kiwi");
  }

  span<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
    return this.#run(ROOT_CONTEXT, name, attributes, fn);
  }

  log(level: LogLevel, body: string, attributes?: Attributes): void {
    this.#emit(ROOT_CONTEXT, level, body, attributes);
  }

  count(name: string, value = 1, attributes?: Attributes): void {
    let counter = this.#counters.get(name);
    if (counter === undefined) {
      counter = this.#meter.createCounter(name);
      this.#counters.set(name, counter);
    }
    counter.add(value, attributes);
  }

  record(name: string, value: number, attributes?: Attributes): void {
    let histogram = this.#histograms.get(name);
    if (histogram === undefined) {
      histogram = this.#meter.createHistogram(name);
      this.#histograms.set(name, histogram);
    }
    histogram.record(value, attributes);
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.#tracerProvider.forceFlush(),
      this.#loggerProvider.forceFlush(),
      this.#meterProvider.forceFlush(),
    ]);
  }

  async shutdown(): Promise<void> {
    await Promise.all([
      this.#tracerProvider.shutdown(),
      this.#loggerProvider.shutdown(),
      this.#meterProvider.shutdown(),
    ]);
  }

  async #run<T>(
    parent: Context,
    name: string,
    attributes: Attributes,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> {
    const otelSpan = this.#tracer.startSpan(name, { attributes }, parent);
    const context = trace.setSpan(parent, otelSpan);
    try {
      return await fn(this.#handle(otelSpan, context));
    } catch (error) {
      otelSpan.recordException(error instanceof Error ? error : String(error));
      otelSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      otelSpan.end();
    }
  }

  #handle(otelSpan: OtelSpan, context: Context): Span {
    const { traceId, spanId } = otelSpan.spanContext();
    return {
      traceId,
      spanId,
      setAttributes: (attributes) => {
        otelSpan.setAttributes(attributes);
      },
      log: (level, body, attributes) => this.#emit(context, level, body, attributes),
      span: (name, attributes, fn) => this.#run(context, name, attributes, fn),
    };
  }

  #emit(context: Context, level: LogLevel, body: string, attributes?: Attributes): void {
    this.#logger.emit({
      severityNumber: SEVERITY[level],
      severityText: level.toUpperCase(),
      body,
      ...(attributes === undefined ? {} : { attributes }),
      context,
    });
  }
}

export interface OtlpOptions {
  /** The collector's base URL, e.g. `https://otel.example.com`; signals go to `/v1/<signal>`. */
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** The HTTP agents connections go through (`publicHttpAgents` for governance's endpoints). */
  readonly agents?: (protocol: string) => HttpAgent | HttpsAgent;
}

/** Batch processors and a metric exporter that push OTLP/HTTP (JSON) to one collector. */
export function otlpExporters(options: OtlpOptions): {
  spanProcessors: SpanProcessor[];
  logProcessors: LogRecordProcessor[];
  metricExporter: PushMetricExporter;
} {
  const base = options.endpoint.replace(/\/+$/, "");
  const headers = { ...options.headers };
  const transport = options.agents === undefined ? {} : { httpAgentOptions: options.agents };
  const spans: SpanExporter = new OTLPTraceExporter({
    url: `${base}/v1/traces`,
    headers,
    ...transport,
  });
  const logs: LogRecordExporter = new OTLPLogExporter({
    url: `${base}/v1/logs`,
    headers,
    ...transport,
  });
  return {
    spanProcessors: [new BatchSpanProcessor({ exporter: spans })],
    logProcessors: [new BatchLogRecordProcessor({ exporter: logs })],
    metricExporter: new OTLPMetricExporter({ url: `${base}/v1/metrics`, headers, ...transport }),
  };
}
