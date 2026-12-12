import type { ForgeCredentials } from "@kiwi/connect-client";
import type { KiwiEngine } from "@kiwi/engine";
import {
  ImmutableCache,
  PortError,
  GOVERNANCE_SECRET_PREFIX,
  randomId,
  type BlobStore,
  type Clock,
  type CorpusCoordinator,
  type EventBus,
  type JobRunner,
  type JsonValue,
  type OAuthKV,
  type Random,
  type Secrets,
  type ShardHost,
  type Telemetry,
} from "@kiwi/ports";
import type { DeploymentConfig } from "./config.js";
import {
  CoordinatorReplayGuard,
  ForgeSignIn,
  OidcSignIn,
  forgeCredentials,
  type SignInProvider,
} from "./identity/signin.js";
import type {
  IngestService,
  JobCatalog,
  ProposalService,
  QueryOrchestrator,
  SignalRouter,
} from "./orchestration.js";
import { CursorSeal } from "./query/cursors.js";
import type { OtlpDestination, ServerSettings } from "./settings.js";
import { Snapshots } from "./snapshots.js";
import { AuditLog, type EventRecord } from "./telemetry/audit.js";

/** What the components a deployment composes provide beside the ports. */
export interface KiwiComponents {
  readonly engine: KiwiEngine;
  readonly query: QueryOrchestrator;
  /** `kiwi_propose`; absent on a deployment that does not propose (no forge). */
  readonly proposals: ProposalService | null;
  /** Record ingest; absent when no record corpus is served. */
  readonly ingest: IngestService | null;
  /** Which jobs a forge signal starts; absent without builds. */
  readonly signals: SignalRouter | null;
  /** The job kinds the job runner registers (builds and the like). */
  readonly jobs: JobCatalog;
  /**
   * The isolate's (or process's) cache of content-addressed values: parsed governance,
   * manifests, views. A runtime without one keeps its own, for its lifetime.
   */
  readonly cache?: ImmutableCache;
}

/**
 * The secrets governance may name: only those with {@link GOVERNANCE_SECRET_PREFIX}. Any
 * other name is refused, whatever the platform holds under it.
 */
export class GovernanceSecrets implements Secrets {
  constructor(readonly secrets: Secrets) {}

  #check(name: string): void {
    if (!name.startsWith(GOVERNANCE_SECRET_PREFIX)) {
      throw new PortError("invalid_argument", `governance may not name the secret ${name}`);
    }
  }

  async get(name: string): Promise<string | null> {
    this.#check(name);
    return this.secrets.get(name);
  }

  async require(name: string): Promise<string> {
    this.#check(name);
    return this.secrets.require(name);
  }
}

/** Telemetry configured with an OTLP metrics destination from `kiwi.toml`. */
export interface OtlpTarget {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Everything the server runs on: the ports, the deployment's configuration, the components. */
export interface ServerDeps {
  readonly config: DeploymentConfig;
  readonly components: KiwiComponents;
  readonly clock: Clock;
  readonly random: Random;
  readonly secrets: Secrets;
  readonly blobs: BlobStore;
  readonly shards: ShardHost;
  readonly coordinator: CorpusCoordinator;
  readonly jobs: JobRunner;
  readonly events: EventBus;
  readonly oauthKV: OAuthKV;
  /** The adapter's telemetry, without a destination from `kiwi.toml`. */
  readonly telemetry: Telemetry;
  /** The adapter's telemetry with an OTLP metrics destination (`[telemetry.otlp]`). */
  readonly telemetryWith?: (target: OtlpTarget) => Telemetry | Promise<Telemetry>;
  /** Outbound HTTP for webhooks, OIDC and the forge. On Cloudflare, public addresses only. */
  readonly fetch: typeof globalThis.fetch;
  /**
   * Admits one request counted under `key` (a client address for unauthenticated routes, a
   * principal for MCP calls); `false` once the key is over its limit. None: no limit.
   */
  readonly admit?: (key: string) => Promise<boolean>;
}

/**
 * The per-instance helpers every part of the server shares: on Cloudflare one instance
 * serves one request (or one batch, one tick), on Node the process. Nothing here outlives
 * its instance but the components' {@link ImmutableCache} of content-addressed values,
 * which the isolate (or process) shares.
 */
export class Runtime {
  readonly deps: ServerDeps;
  readonly snapshots: Snapshots;
  readonly audit: AuditLog;
  /** Content-addressed values, kept beyond this instance when the components share them. */
  readonly cache: ImmutableCache;
  /** The secrets `kiwi.toml` may name. */
  readonly governanceSecrets: GovernanceSecrets;
  /** Seals the cursors answers carry. */
  readonly cursors: CursorSeal;
  #forge: Promise<ForgeCredentials | null> | null = null;
  readonly #telemetry = new Map<string, Telemetry>();

  constructor(deps: ServerDeps) {
    this.deps = deps;
    this.governanceSecrets = new GovernanceSecrets(deps.secrets);
    this.cursors = new CursorSeal(
      deps.secrets,
      deps.config,
      deps.coordinator.corpus(deps.config.corpus),
      () => deps.clock.now(),
    );
    this.cache = deps.components.cache ?? new ImmutableCache();
    this.snapshots = new Snapshots(
      deps.coordinator,
      deps.blobs,
      deps.components.engine,
      this.cache,
    );
    this.audit = new AuditLog({
      shards: deps.shards,
      coordinator: deps.coordinator,
      blobs: deps.blobs,
      events: deps.events,
      clock: deps.clock,
    });
  }

  get config(): DeploymentConfig {
    return this.deps.config;
  }

  /** The primary corpus's coordinator: tokens, the deny-list, claims and audit anchors. */
  get coordinator(): ReturnType<CorpusCoordinator["corpus"]> {
    return this.deps.coordinator.corpus(this.deps.config.corpus);
  }

  newId(): string {
    return randomId(this.deps.random, 16);
  }

  /**
   * The forge credentials, built once per instance from the configuration and secrets. A
   * build that fails (a secret not set yet, a malformed key) is not kept: the next call
   * tries again, so setting the secret takes effect without a restart.
   */
  forge(): Promise<ForgeCredentials | null> {
    if (this.#forge === null) {
      const building = forgeCredentials(
        this.deps.config,
        this.deps.secrets,
        new CoordinatorReplayGuard(this.coordinator),
        this.deps.fetch,
        this.deps.clock,
      );
      this.#forge = building;
      building.catch(() => {
        if (this.#forge === building) {
          this.#forge = null;
        }
      });
    }
    return this.#forge;
  }

  /** The sign-in provider `[signin]` names, or `null` when it cannot be used. */
  async signIn(settings: ServerSettings): Promise<SignInProvider | null> {
    if (settings.signin.provider === "oidc") {
      const oidc = settings.signin.oidc;
      if (oidc === null) {
        return null;
      }
      const secret =
        oidc.clientSecret === null ? null : await this.governanceSecrets.get(oidc.clientSecret);
      return new OidcSignIn(oidc, secret, this.deps.fetch, this.deps.clock);
    }
    const forge = await this.forge();
    return forge === null ? null : new ForgeSignIn(forge);
  }

  /** The telemetry of a request under `settings`: with its OTLP destination when it has one. */
  async telemetryFor(settings: ServerSettings | null): Promise<Telemetry> {
    const otlp = settings?.telemetry.otlp ?? null;
    if (otlp === null || this.deps.telemetryWith === undefined) {
      return this.deps.telemetry;
    }
    const target = await this.#otlpTarget(otlp);
    const key = JSON.stringify(target);
    let telemetry = this.#telemetry.get(key);
    if (telemetry === undefined) {
      telemetry = await this.deps.telemetryWith(target);
      this.#telemetry.set(key, telemetry);
    }
    return telemetry;
  }

  async #otlpTarget(otlp: OtlpDestination): Promise<OtlpTarget> {
    const raw =
      otlp.headersSecret === null ? null : await this.governanceSecrets.get(otlp.headersSecret);
    const headers: Record<string, string> = {};
    for (const pair of (raw ?? "").split(",")) {
      const index = pair.indexOf("=");
      if (index > 0) {
        headers[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
      }
    }
    return { endpoint: otlp.endpoint, headers };
  }

  /**
   * Emits a product event (`kiwi.token.revoked`, `kiwi.build.published`, …) into the primary
   * corpus's audit and event stream, where it is chained, archived and delivered like audit.
   */
  async emit(type: string, data: JsonValue): Promise<void> {
    const record: EventRecord = {
      v: 1,
      kind: "event",
      ts: new Date(this.deps.clock.now()).toISOString(),
      corpus: this.config.corpus,
      type,
      data,
    };
    await this.audit.append(this.config.corpus, [record]);
  }

  /** Flushes every telemetry this instance used. */
  async flushTelemetry(): Promise<void> {
    await Promise.all([this.deps.telemetry, ...this.#telemetry.values()].map((t) => t.flush()));
  }
}

/**
 * An event bus built on first use. Telemetry destinations come from the served governance,
 * which a request reads anyway; a bus whose consumers are fixed when it is built (Cloudflare
 * Queues fan out to them) is built from them only when something is published.
 */
export class DeferredEventBus implements EventBus {
  readonly #make: () => Promise<EventBus>;
  #bus: Promise<EventBus> | null = null;

  constructor(make: () => Promise<EventBus>) {
    this.#make = make;
  }

  async publish(topic: string, events: Parameters<EventBus["publish"]>[1]): Promise<void> {
    this.#bus ??= this.#make();
    await (await this.#bus).publish(topic, events);
  }
}
