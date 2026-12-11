/**
 * Logs, traces and metrics, following OpenTelemetry's semantic conventions with `kiwi.*`
 * attributes. Audit is not telemetry: it never goes through this port and is never sampled.
 *
 * Spans nest explicitly (`span.span(...)`), not through ambient context, so nesting works
 * the same on every runtime. Metrics are aggregated by name and attribute set and exported
 * at `flush` (Cloudflare) or on the SDK's interval (Node).
 */
export type AttributeValue = string | number | boolean;

export type Attributes = Readonly<Record<string, AttributeValue>>;

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface TelemetryScope {
  /**
   * Runs `fn` inside a span named `name`, a child of this scope. The span ends when `fn`
   * settles; a rejection marks it as an error, records the exception and is rethrown.
   */
  span<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T>;
  /** A log record, correlated with this scope's span when it has one. */
  log(level: LogLevel, body: string, attributes?: Attributes): void;
}

export interface Span extends TelemetryScope {
  readonly traceId: string;
  readonly spanId: string;
  setAttributes(attributes: Attributes): void;
}

export interface Telemetry extends TelemetryScope {
  /** Adds `value` (default 1) to a monotonic counter. */
  count(name: string, value?: number, attributes?: Attributes): void;
  /** Records one observation of a histogram (durations in milliseconds, sizes in bytes). */
  record(name: string, value: number, attributes?: Attributes): void;
  /** Exports everything buffered. Hosts call it before a request or tick ends. */
  flush(): Promise<void>;
}

/** Telemetry that records nothing, for tools and tests that do not observe it. */
export class NoopTelemetry implements Telemetry {
  async span<T>(
    _name: string,
    _attributes: Attributes,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> {
    return fn(NOOP_SPAN);
  }
  log(): void {}
  count(): void {}
  record(): void {}
  async flush(): Promise<void> {}
}

const NOOP_SPAN: Span = Object.freeze({
  traceId: "00000000000000000000000000000000",
  spanId: "0000000000000000",
  setAttributes(): void {},
  log(): void {},
  span<T>(_name: string, _attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
    return fn(NOOP_SPAN);
  },
});

/** Metric names Kiwi records; adapters export them under these names. */
export const METRICS = Object.freeze({
  toolCalls: "kiwi.tool.calls",
  toolLatency: "kiwi.tool.duration",
  emptyResults: "kiwi.tool.empty_results",
  degraded: "kiwi.ai.degraded",
  buildDuration: "kiwi.build.duration",
  segments: "kiwi.index.segments",
  aiQuota: "kiwi.ai.quota_signals",
});
