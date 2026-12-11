import type { ForgeCredentials } from "@kiwi/connect-client";
import type { EmbedderSpec, KiwiEngine } from "@kiwi/engine";
import {
  NonRetryableError,
  sha256Hex,
  type BlobStore,
  type Clock,
  type CorpusClient,
  type CorpusCoordinator,
  type Embedder,
  type EventBus,
  type JobRunner,
  type JsonValue,
  type Lease,
  type Random,
  type ShardHost,
  type Telemetry,
} from "@kiwi/ports";
import type { DeploymentConfig } from "../config.js";
import { BLOB_LAYOUT } from "../snapshots.js";
import { AuditLog, type EventRecord } from "../telemetry/audit.js";
import { ForgeClient, parseRepository } from "./forge.js";

/** The job kinds the build orchestration runs. */
export const JOB_KINDS = Object.freeze({
  build: "build",
  merge: "merge",
  backfill: "backfill",
  check: "check",
  flush: "flush",
  gc: "gc",
});

/** The embedder builds embed passages with, and the plugin name the policy governs it by. */
export interface BuildEmbedder {
  readonly port: Embedder;
  /** The policy sees it as the principal `plugin:<name>`. */
  readonly name: string;
  /** Whether it sends text off the machine (Workers AI, a remote endpoint). */
  readonly network: boolean;
}

/** What the build orchestration runs on: the ports, the deployment, the engine. */
export interface BuildDeps {
  readonly config: DeploymentConfig;
  readonly engine: KiwiEngine;
  readonly clock: Clock;
  readonly random: Random;
  readonly blobs: BlobStore;
  readonly coordinator: CorpusCoordinator;
  readonly shards: ShardHost;
  readonly jobs: JobRunner;
  readonly events: EventBus;
  readonly telemetry: Telemetry;
  /** The forge credentials (Kiwi Connect or the deployment's own App); `null` without a forge. */
  forge(): Promise<ForgeCredentials | null>;
  readonly fetch: typeof globalThis.fetch;
  readonly embedder: BuildEmbedder | null;
  /** GitHub's REST base (tests point it at a fake). */
  readonly githubApi?: string;
  /** Shards a corpus spreads its segments over (default 1). */
  readonly shardCount?: number;
}

/** How long a writer holds the corpus lease between steps. */
export const LEASE_TTL_MS = 15 * 60_000;

/** The corpus is being written by another job: the step is retried later. */
export class LeaseHeldError extends Error {
  override readonly name = "LeaseHeldError";
}

/** Helpers every job shares. */
export class BuildContext {
  readonly #deps: BuildDeps | (() => BuildDeps);
  #resolved: BuildDeps | null = null;
  #forge: Promise<ForgeClient> | null = null;

  /**
   * `deps` may be given late, as a function called on first use: a deployment whose ports
   * are made from the job definitions (the job runner registers them) binds them after.
   */
  constructor(deps: BuildDeps | (() => BuildDeps)) {
    this.#deps = deps;
  }

  get deps(): BuildDeps {
    this.#resolved ??= typeof this.#deps === "function" ? this.#deps() : this.#deps;
    return this.#resolved;
  }

  get corpus(): string {
    return this.deps.config.corpus;
  }

  get branch(): string {
    return this.deps.config.branch;
  }

  coordinatorOf(corpus: string): CorpusClient {
    return this.deps.coordinator.corpus(corpus);
  }

  /** The knowledge repository's client; fails the job when the deployment has no forge. */
  forge(): Promise<ForgeClient> {
    this.#forge ??= (async () => {
      const credentials = await this.deps.forge();
      const repository =
        this.deps.config.repository === null ? null : parseRepository(this.deps.config.repository);
      if (credentials === null || repository === null) {
        throw new NonRetryableError(
          "builds need a forge and the knowledge repository (KIWI_FORGE, KIWI_REPOSITORY)",
        );
      }
      return new ForgeClient({
        credentials,
        repository,
        fetch: this.deps.fetch,
        clock: this.deps.clock,
        ...(this.deps.githubApi === undefined ? {} : { api: this.deps.githubApi }),
      });
    })();
    return this.#forge;
  }

  /** Takes (or takes again) the corpus lease for `holder`; throws while another holds it. */
  async lease(corpus: string, holder: string): Promise<Lease> {
    const lease = await this.coordinatorOf(corpus).acquireLease(holder, LEASE_TTL_MS);
    if (lease === null) {
      throw new LeaseHeldError(`another job is writing ${corpus}`);
    }
    return lease;
  }

  embedderSpec(): EmbedderSpec | null {
    const embedder = this.deps.embedder;
    return embedder === null
      ? null
      : {
          name: embedder.name,
          model: embedder.port.model,
          dims: embedder.port.dimensions,
          network: embedder.network,
        };
  }

  /** Today as `YYYY-MM-DD` (UTC): the snapshot date review deadlines are checked against. */
  today(): string {
    return new Date(this.deps.clock.now()).toISOString().slice(0, 10);
  }

  /** An hour bucket (`YYYYMMDDHH`), so a job keyed by it runs at most once an hour. */
  hour(): string {
    return new Date(this.deps.clock.now()).toISOString().slice(0, 13).replace(/[-T]/g, "");
  }

  /** The scratch prefix of a job. */
  scratch(job: string): string {
    return BLOB_LAYOUT.scratch(sha256Hex(job));
  }

  /**
   * Emits a product event into the primary corpus's audit stream, where it is chained,
   * archived and delivered to the telemetry destinations like audit.
   */
  async emit(type: string, data: JsonValue): Promise<void> {
    const record: EventRecord = {
      v: 1,
      kind: "event",
      ts: new Date(this.deps.clock.now()).toISOString(),
      corpus: this.corpus,
      type,
      data,
    };
    await new AuditLog({
      shards: this.deps.shards,
      coordinator: this.deps.coordinator,
      blobs: this.deps.blobs,
      events: this.deps.events,
      clock: this.deps.clock,
    }).append(this.corpus, [record]);
  }

  /** The segments each shard serves: the manifest's order, dealt round-robin. */
  layout(segments: readonly string[]): readonly (readonly string[])[] {
    const count = Math.max(1, this.deps.shardCount ?? 1);
    const out: string[][] = Array.from({ length: count }, () => []);
    segments.forEach((segment, index) => out[index % count]?.push(segment));
    return out;
  }
}
