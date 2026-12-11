/**
 * Conformance suites, one per port. An adapter is complete when it runs every suite green.
 * Each `describe*` registers a vitest `describe` block; call it from a test file.
 */
export * from "./ai.js";
export * from "./blob-store.js";
export * from "./coordinator.js";
export * from "./event-bus.js";
export * from "./job-runner.js";
export * from "./platform.js";
export * from "./scheduler.js";
export * from "./shard-host.js";
export * from "./telemetry.js";
