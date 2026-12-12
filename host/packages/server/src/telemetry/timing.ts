import type { Attributes, Clock, LogLevel, Span, Telemetry } from "@kiwi/ports";

/**
 * Server timing: what each phase of one request took, as a `Server-Timing` header, so a
 * deployment's latency can be read from the client (`curl -D -`). It is off unless the
 * deployment sets `KIWI_SERVER_TIMING=on`; it names phases and their durations only, never
 * a principal, a query or anything an answer holds.
 *
 * Phases are the request's telemetry spans (every span the request opens, by name, its
 * durations summed and counted) plus the phases the server times itself. On Workers the
 * clock moves only at I/O, so a phase that only computes reads as the time to the next
 * I/O; {@link ServerTimings.settle} gives the runtime a turn of the event loop so the clock
 * is read afresh at each phase's edges.
 */
export class ServerTimings {
  readonly #clock: Clock;
  readonly #phases = new Map<string, { total: number; count: number }>();
  readonly #notes = new Map<string, string>();
  readonly #settle: () => Promise<void>;

  constructor(clock: Clock, settle: () => Promise<void> = settleTurn) {
    this.#clock = clock;
    this.#settle = settle;
  }

  /** Adds one observation of `name`. */
  add(name: string, ms: number): void {
    const phase = this.#phases.get(name) ?? { total: 0, count: 0 };
    phase.total += ms;
    phase.count += 1;
    this.#phases.set(name, phase);
  }

  /** A fact without a duration (`<name>;desc="<text>"`), such as a cache's counts. */
  note(name: string, text: string): void {
    this.#notes.set(name, text);
  }

  /** Times `fn` as one observation of `name`. */
  async time<T>(name: string, fn: () => Promise<T>): Promise<T> {
    await this.#settle();
    const start = this.#clock.now();
    try {
      return await fn();
    } finally {
      await this.#settle();
      this.add(name, this.#clock.now() - start);
    }
  }

  /** The phases so far, by name: total milliseconds and observations. */
  get phases(): ReadonlyMap<string, { readonly total: number; readonly count: number }> {
    return this.#phases;
  }

  /**
   * The `Server-Timing` header's value: `<name>;dur=<ms>;desc="x<count>"` per phase, then
   * `<name>;desc="<text>"` per note.
   */
  header(): string {
    const token = (name: string): string => name.replace(/[^A-Za-z0-9_.-]+/g, "-");
    return [
      ...[...this.#phases.entries()].map(([name, { total, count }]) => {
        const desc = count > 1 ? `;desc="x${count}"` : "";
        return `${token(name)};dur=${Math.round(total * 10) / 10}${desc}`;
      }),
      ...[...this.#notes.entries()].map(
        ([name, text]) => `${token(name)};desc="${text.replace(/["\\]/g, "")}"`,
      ),
    ].join(", ");
  }
}

function settleTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The request's telemetry with every span also timed into {@link ServerTimings}: spans keep
 * going to `inner`, unchanged.
 */
export class TimingTelemetry implements Telemetry {
  constructor(
    readonly inner: Telemetry,
    readonly timings: ServerTimings,
  ) {}

  span<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
    return this.timings.time(name, () =>
      this.inner.span(name, attributes, (span) => fn(this.#wrap(span))),
    );
  }

  #wrap(span: Span): Span {
    return {
      traceId: span.traceId,
      spanId: span.spanId,
      setAttributes: (attributes) => span.setAttributes(attributes),
      log: (level, body, attributes) => span.log(level, body, attributes),
      span: <T>(name: string, attributes: Attributes, fn: (child: Span) => Promise<T>) =>
        this.timings.time(name, () =>
          span.span(name, attributes, (child) => fn(this.#wrap(child))),
        ),
    };
  }

  log(level: LogLevel, body: string, attributes?: Attributes): void {
    this.inner.log(level, body, attributes);
  }

  count(name: string, value?: number, attributes?: Attributes): void {
    this.inner.count(name, value, attributes);
  }

  record(name: string, value: number, attributes?: Attributes): void {
    this.inner.record(name, value, attributes);
  }

  flush(): Promise<void> {
    return this.inner.flush();
  }
}
