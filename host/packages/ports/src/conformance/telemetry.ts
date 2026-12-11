import { describe, expect, it } from "vitest";
import type { AttributeValue, LogLevel, Telemetry } from "../telemetry.js";

/** What an adapter's exporters produced, in a normalised shape the suite can check. */
export interface CollectedTelemetry {
  readonly spans: readonly CollectedSpan[];
  readonly logs: readonly CollectedLog[];
  readonly metrics: readonly CollectedMetric[];
}

export interface CollectedSpan {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  readonly error: boolean;
  /** The recorded exception's message, when the span failed. */
  readonly exception: string | null;
}

export interface CollectedLog {
  readonly level: LogLevel;
  readonly body: string;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  readonly traceId: string | null;
  readonly spanId: string | null;
}

export interface CollectedMetric {
  readonly name: string;
  readonly kind: "counter" | "histogram";
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  /** The counter's sum, or the histogram's sum of observations. */
  readonly sum: number;
  /** Observations of a histogram; increments of a counter. */
  readonly count: number;
}

export interface TelemetryHarness {
  readonly telemetry: Telemetry;
  /** Flushes and returns everything exported since the harness was made. */
  collect(): Promise<CollectedTelemetry>;
}

/** The Telemetry contract. */
export function describeTelemetry(
  name: string,
  make: () => Promise<TelemetryHarness> | TelemetryHarness,
): void {
  describe(`Telemetry conformance: ${name}`, () => {
    it("nests spans in one trace with attributes", async () => {
      const { telemetry, collect } = await make();
      const result = await telemetry.span(
        "kiwi.query",
        { "kiwi.tool": "kiwi_search" },
        async (outer) => {
          outer.setAttributes({ "kiwi.shards": 4 });
          return outer.span("kiwi.scatter", { "kiwi.phase": 1 }, async (inner) => {
            inner.log("info", "phase one done", { "kiwi.candidates": 12 });
            return inner.traceId === outer.traceId ? "same-trace" : "different";
          });
        },
      );
      expect(result).toBe("same-trace");
      const { spans, logs } = await collect();
      const outer = spans.find((s) => s.name === "kiwi.query");
      const inner = spans.find((s) => s.name === "kiwi.scatter");
      expect(outer).toMatchObject({
        parentSpanId: null,
        error: false,
        attributes: { "kiwi.tool": "kiwi_search", "kiwi.shards": 4 },
      });
      expect(inner).toMatchObject({
        traceId: outer?.traceId,
        parentSpanId: outer?.spanId,
        attributes: { "kiwi.phase": 1 },
      });
      expect(outer?.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(inner?.spanId).toMatch(/^[0-9a-f]{16}$/);
      const log = logs.find((l) => l.body === "phase one done");
      expect(log).toMatchObject({
        level: "info",
        traceId: outer?.traceId,
        spanId: inner?.spanId,
        attributes: { "kiwi.candidates": 12 },
      });
    });

    it("marks a failing span, records the exception and rethrows", async () => {
      const { telemetry, collect } = await make();
      await expect(
        telemetry.span("kiwi.build.step", {}, async () => {
          throw new Error("compile failed");
        }),
      ).rejects.toThrow("compile failed");
      const span = (await collect()).spans.find((s) => s.name === "kiwi.build.step");
      expect(span?.error).toBe(true);
      expect(span?.exception).toContain("compile failed");
    });

    it("starts a new trace for each top-level span", async () => {
      const { telemetry, collect } = await make();
      await telemetry.span("a", {}, async () => undefined);
      await telemetry.span("b", {}, async () => undefined);
      const { spans } = await collect();
      const a = spans.find((s) => s.name === "a");
      const b = spans.find((s) => s.name === "b");
      expect(a?.traceId).not.toBe(b?.traceId);
    });

    it("logs outside spans", async () => {
      const { telemetry, collect } = await make();
      telemetry.log("warn", "connect unreachable", { "kiwi.retry": true });
      const log = (await collect()).logs.find((l) => l.body === "connect unreachable");
      expect(log).toMatchObject({
        level: "warn",
        traceId: null,
        spanId: null,
        attributes: { "kiwi.retry": true },
      });
    });

    it("aggregates counters and histograms by attributes", async () => {
      const { telemetry, collect } = await make();
      telemetry.count("kiwi.tool.calls", 1, { tool: "kiwi_search" });
      telemetry.count("kiwi.tool.calls", 2, { tool: "kiwi_search" });
      telemetry.count("kiwi.tool.calls", undefined, { tool: "kiwi_read" });
      telemetry.record("kiwi.tool.duration", 12, { tool: "kiwi_search" });
      telemetry.record("kiwi.tool.duration", 30, { tool: "kiwi_search" });
      const { metrics } = await collect();
      const calls = metrics.filter((m) => m.name === "kiwi.tool.calls");
      expect(calls.find((m) => m.attributes.tool === "kiwi_search")).toMatchObject({
        kind: "counter",
        sum: 3,
      });
      expect(calls.find((m) => m.attributes.tool === "kiwi_read")).toMatchObject({
        kind: "counter",
        sum: 1,
      });
      expect(metrics.find((m) => m.name === "kiwi.tool.duration")).toMatchObject({
        kind: "histogram",
        sum: 42,
        count: 2,
        attributes: { tool: "kiwi_search" },
      });
    });
  });
}
