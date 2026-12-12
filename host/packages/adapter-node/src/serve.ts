import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { IntervalScheduler, type NodeHost, type NodeHostConfig, createNodeHost } from "./index.js";
import {
  KiwiServer,
  RECONCILE_TASK,
  TELEMETRY_DELIVERY,
  readConfig,
  type DeploymentConfig,
  type KiwiComponents,
  type SessionServer,
  type OtlpTarget,
} from "@kiwi/server";
import {
  NoopTelemetry,
  errorMessage,
  type Clock,
  type Random,
  type ShardEngineFactory,
  type ShardPlugins,
  type Telemetry,
} from "@kiwi/ports";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { GitRepository } from "./git-source.js";
import { assertPublicEndpoint, publicHttpAgents } from "./public-fetch.js";
import { OtelTelemetry, otlpExporters } from "./telemetry.js";

/** The directory under the data directory that holds secrets, one file per name. */
export const SECRETS_DIR = "secrets";

/** How often the checked-out commit of a served local repository is looked at. */
export const SOURCE_POLL_MS = 1_000;

/**
 * How often open stdio sessions resolve their principal again, so a new snapshot (the
 * first, or one that changes who administers) reaches their tool list without a call.
 */
export const SESSION_REFRESH_MS = 1_000;

/**
 * The components of a deployment on Node, with the engine its shards open. `attach` hands
 * them the deployment once its ports exist (the job runner registers their job kinds first).
 */
export type NodeComponents = KiwiComponents & {
  readonly shardEngines: ShardEngineFactory;
  /** What a read run on a shard reaches beyond it; none: every read is round by round. */
  readonly shardPlugins?: ShardPlugins;
  readonly attach?: (node: KiwiNode) => void;
};

export interface KiwiNodeOptions {
  /** The deployment's variables and secrets (`KIWI_ORIGIN`, `KIWI_CONNECT_KEY`, …). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly dataDir: string;
  /** The filesystem under `dataDir` (default) or an S3-compatible bucket. */
  readonly blobs?: NodeHostConfig["blobs"];
  /** An OpenAI-compatible embedding endpoint; none answers lexically. */
  readonly embedder?: NodeHostConfig["embedder"];
  /** An OpenAI-compatible rerank endpoint. */
  readonly reranker?: NodeHostConfig["reranker"];
  readonly components: NodeComponents;
  /** Prefix of the environment variables that hold secrets. */
  readonly secretPrefix?: string;
  /** Where secrets the environment lacks are read from (default `<dataDir>/secrets`). */
  readonly secretsDir?: string;
  /** The deployment's own telemetry (OTLP from `OTEL_EXPORTER_OTLP_ENDPOINT` by default). */
  readonly telemetry?: Telemetry;
  readonly clock?: Clock;
  readonly random?: Random;
  /** Outbound HTTP (webhooks, OIDC, Kiwi Connect); the process's strictly public fetch by default. */
  readonly fetch?: typeof globalThis.fetch;
}

/** `OTEL_EXPORTER_OTLP_HEADERS`: `name=value` pairs, comma-separated, values URL-encoded. */
export function otlpHeaders(value: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (value ?? "").split(",")) {
    const equals = pair.indexOf("=");
    if (equals <= 0) continue;
    headers[decodeURIComponent(pair.slice(0, equals).trim())] = decodeURIComponent(
      pair.slice(equals + 1).trim(),
    );
  }
  return headers;
}

/** The deployment's telemetry from the standard OpenTelemetry variables, or none. */
function defaultTelemetry(env: KiwiNodeOptions["env"]): Telemetry {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  return endpoint === undefined || endpoint === ""
    ? new NoopTelemetry()
    : new OtelTelemetry({
        serviceName: "kiwi",
        ...otlpExporters({ endpoint, headers: otlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS) }),
      });
}

/**
 * A self-hosted Kiwi deployment: the platform-neutral server over the Node ports (SQLite
 * actors and job table, the outbox, the filesystem or S3), served over HTTP and stdio from
 * one process.
 */
export class KiwiNode {
  readonly config: DeploymentConfig;
  readonly host: NodeHost;
  readonly server: KiwiServer;
  readonly #sessions = new Set<SessionServer>();
  #refreshing: NodeJS.Timeout | null = null;
  #refreshRun: Promise<void> | null = null;
  /** The local repository served (`KIWI_SOURCE`), which builds read instead of GitHub. */
  readonly source: GitRepository | null;
  readonly #scheduler: IntervalScheduler;
  readonly #pending = new Set<Promise<unknown>>();
  #governance: string | null = null;
  #watching: NodeJS.Timeout | null = null;
  #looking: Promise<void> | null = null;
  #watched = false;

  private constructor(options: KiwiNodeOptions, source: GitRepository | null) {
    this.config = readConfig(options.env);
    this.source = source;
    const telemetry = options.telemetry ?? defaultTelemetry(options.env);
    this.host = createNodeHost({
      dataDir: options.dataDir,
      blobs: options.blobs ?? { kind: "fs" },
      ...(options.embedder === undefined ? {} : { embedder: options.embedder }),
      ...(options.reranker === undefined ? {} : { reranker: options.reranker }),
      engines: options.components.shardEngines,
      plugins: options.components.shardPlugins ?? null,
      jobs: options.components.jobs.definitions,
      consumers: [],
      tasks: [],
      delivery: TELEMETRY_DELIVERY,
      env: options.env,
      telemetry,
      ...(options.secretPrefix === undefined ? {} : { secretPrefix: options.secretPrefix }),
      secretsDir: options.secretsDir ?? join(options.dataDir, SECRETS_DIR),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.random === undefined ? {} : { random: options.random }),
    });
    const host = this.host;
    this.server = new KiwiServer({
      config: this.config,
      components: options.components,
      clock: host.clock,
      random: host.random,
      secrets: host.secrets,
      blobs: host.blobs,
      shards: host.shards,
      coordinator: host.coordinator,
      jobs: host.jobs,
      events: host.events,
      oauthKV: host.oauthKV,
      telemetry,
      // A destination named in governance is checked like any outbound request: public
      // addresses only, at setup and on every connection.
      telemetryWith: async (target: OtlpTarget) => {
        try {
          await assertPublicEndpoint(target.endpoint);
        } catch (error) {
          telemetry.log("warn", "OTLP destination refused", {
            "exception.message": errorMessage(error),
          });
          return telemetry;
        }
        return new OtelTelemetry({
          serviceName: "kiwi",
          ...otlpExporters({ ...target, agents: publicHttpAgents() }),
        });
      },
      fetch: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    });
    this.#scheduler = new IntervalScheduler(
      [
        ...this.server.tasks(),
        { name: "kiwi.telemetry.consumers", periodMinutes: 1, run: () => this.refreshConsumers() },
        { name: "kiwi.oauth.sweep", periodMinutes: 60, run: async () => void host.oauthKV.sweep() },
      ],
      host.clock,
      telemetry,
    );
  }

  /**
   * Builds the deployment and applies its telemetry destinations; call `run` to start its
   * loops. A local repository it serves must be a Git repository's top directory.
   */
  static async create(options: KiwiNodeOptions): Promise<KiwiNode> {
    const path = readConfig(options.env).source;
    const node = new KiwiNode(options, path === null ? null : await GitRepository.open(path));
    options.components.attach?.(node);
    await node.refreshConsumers();
    return node;
  }

  /**
   * Starts the job, delivery and scheduler loops, and with a local repository, builds its
   * checked-out commit now and again whenever it changes.
   */
  run(): void {
    this.host.run();
    this.#scheduler.run();
    if (this.source !== null) {
      this.#watched = true;
      this.#watch(this.source, null);
    }
  }

  /**
   * Looks at the local repository's checked-out commit every {@link SOURCE_POLL_MS}, and runs
   * the reconcile task (which builds a head not yet served) when it differs from the last
   * one built; a reconcile that failed is run again on the next look.
   */
  #watch(source: GitRepository, built: string | null): void {
    const reconcile = this.server.tasks().find((task) => task.name === RECONCILE_TASK);
    const look = async (): Promise<string | null> => {
      const head = await source.head();
      if (head === null || head === built || reconcile === undefined) {
        return built;
      }
      await reconcile.run({ task: RECONCILE_TASK, scheduledTime: this.host.clock.now() });
      return head;
    };
    // `stop` waits for the look in flight, and the reconcile it runs.
    this.#looking = look()
      .catch((error: unknown) => {
        this.host.telemetry.log("error", "the local repository could not be built", {
          "exception.message": errorMessage(error),
        });
        return built;
      })
      .then((next) => {
        this.#looking = null;
        if (!this.#watched) {
          return;
        }
        this.#watching = setTimeout(() => this.#watch(source, next), SOURCE_POLL_MS);
        this.#watching.unref();
      });
  }

  /**
   * Applies the telemetry destinations of the served governance to the event bus, when the
   * governance changed since the last call.
   */
  async refreshConsumers(): Promise<void> {
    const snapshot = await this.server.runtime.snapshots.current(this.config.corpus);
    const id = snapshot?.governance.id ?? null;
    if (id === this.#governance) {
      return;
    }
    this.host.events.reconfigure(await this.server.consumers());
    this.#governance = id;
  }

  /** Serves one request; background work is tracked until {@link idle}. */
  fetch(request: Request): Promise<Response> {
    return this.server.fetch(request, {
      waitUntil: (promise) => this.#track(promise),
    });
  }

  #track(promise: Promise<unknown>): void {
    const tracked = promise.catch((error: unknown) =>
      this.host.telemetry.log("error", "background work failed", {
        "exception.message": errorMessage(error),
      }),
    );
    this.#pending.add(tracked);
    void tracked.finally(() => this.#pending.delete(tracked));
  }

  /** Resolves once the background work of every request so far has settled. */
  async idle(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.all([...this.#pending]);
    }
  }

  /** Serves HTTP on `port` (0 for any free port); requests are addressed as `KIWI_ORIGIN`. */
  listen(port: number, hostname = "127.0.0.1"): Promise<{ port: number; close(): Promise<void> }> {
    const server = createServer((incoming, outgoing) => {
      void this.#serve(incoming, outgoing);
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, hostname, () => {
        const address = server.address();
        resolve({
          port: typeof address === "object" && address !== null ? address.port : port,
          close: () => new Promise<void>((done) => server.close(() => done())),
        });
      });
    });
  }

  async #serve(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    try {
      const response = await this.fetch(toRequest(this.config.origin, incoming));
      const headers: Record<string, string | string[]> = {};
      response.headers.forEach((value, name) => {
        if (name !== "set-cookie") {
          headers[name] = value;
        }
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) {
        headers["set-cookie"] = cookies;
      }
      outgoing.writeHead(response.status, headers);
      if (response.body === null) {
        outgoing.end();
      } else {
        Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>).pipe(outgoing);
      }
    } catch (error) {
      this.host.telemetry.log("error", "HTTP bridge failed", {
        "exception.message": errorMessage(error),
      });
      if (!outgoing.headersSent) {
        outgoing.writeHead(500);
      }
      outgoing.end();
    }
  }

  /**
   * Serves MCP over stdio for one principal of the directory (a person or an agent), as the
   * named client. Calls are audited like HTTP ones.
   */
  serveStdio(
    principal: string,
    client: string,
    streams: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream } = {
      input: process.stdin,
      output: process.stdout,
    },
  ): { close(): Promise<void> } {
    const transport = new StdioServerTransport(streams.input as never, streams.output as never);
    const opened: SessionServer[] = [];
    const handle = serveStdio(
      async () => {
        const session = await this.server.stdio(principal, client, (promise) =>
          this.#track(promise),
        );
        opened.push(session);
        this.#sessions.add(session);
        this.#refreshSessions();
        return session.server;
      },
      {
        transport,
        onerror: (error) =>
          this.host.telemetry.log("warn", "stdio error", { "exception.message": error.message }),
      },
    );
    return {
      close: async () => {
        for (const session of opened) this.#sessions.delete(session);
        await handle.close();
      },
    };
  }

  /**
   * Refreshes every open stdio session each {@link SESSION_REFRESH_MS} while there is one,
   * so their tool lists follow the snapshot served.
   */
  #refreshSessions(): void {
    if (this.#refreshing !== null || this.#sessions.size === 0) {
      return;
    }
    this.#refreshing = setTimeout(() => {
      this.#refreshRun = Promise.all([...this.#sessions].map((session) => session.refresh()))
        .catch((error: unknown) =>
          this.host.telemetry.log("warn", "a stdio session was not refreshed", {
            "exception.message": errorMessage(error),
          }),
        )
        .then(() => {
          this.#refreshRun = null;
          this.#refreshing = null;
          this.#refreshSessions();
        });
    }, SESSION_REFRESH_MS);
    this.#refreshing.unref();
  }

  async stop(): Promise<void> {
    this.#sessions.clear();
    if (this.#refreshing !== null) {
      clearTimeout(this.#refreshing);
      this.#refreshing = null;
    }
    this.#watched = false;
    if (this.#watching !== null) {
      clearTimeout(this.#watching);
      this.#watching = null;
    }
    await Promise.all([this.#looking, this.#refreshRun]);
    this.#scheduler.stop();
    await this.idle();
    await this.server.runtime.flushTelemetry();
    await this.host.stop();
  }
}

/** A web `Request` for an incoming message, addressed under the deployment's origin. */
function toRequest(origin: string, incoming: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const method = incoming.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(new URL(incoming.url ?? "/", origin), {
    method,
    headers,
    ...(hasBody
      ? { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>, duplex: "half" }
      : {}),
  } as RequestInit);
}
