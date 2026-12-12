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
import { shardLayout } from "../layout.js";
import { BLOB_LAYOUT } from "../snapshots.js";
import { AuditLog, type EventRecord } from "../telemetry/audit.js";
import { ForgeClient, parseRepository } from "./forge.js";
import type { RepositorySource } from "./source.js";

/** The job kinds the build orchestration runs. */
export const JOB_KINDS = Object.freeze({
  build: "build",
  merge: "merge",
  backfill: "backfill",
  check: "check",
  flush: "flush",
  gc: "gc",
  rewrite: "rewrite",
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
  /**
   * The local repository builds read when the deployment serves one (`KIWI_SOURCE`); the
   * adapter that can read a local repository provides it.
   */
  readonly source?: RepositorySource;
  /** GitHub's REST base (tests point it at a fake). */
  readonly githubApi?: string;
  /** How long a writer holds the corpus lease without renewing it (default 15 minutes). */
  readonly leaseTtlMs?: number;
  /** Waits (GitHub's rate limits); real time by default. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Documents a build compiles before it reads the commit's archive instead of each blob. */
  readonly archiveThreshold?: number;
  /** Records one step of a record corpus's rewrite compiles (tests make it small). */
  readonly rewriteBatch?: number;
}

/** How long a writer holds the corpus lease between steps. */
export const LEASE_TTL_MS = 15 * 60_000;

/** The corpus is being written by another job: the step is retried later. */
export class LeaseHeldError extends Error {
  override readonly name = "LeaseHeldError";
}

/** The job lost the corpus lease while it worked: the step is retried, and takes it again. */
export class LeaseLostError extends Error {
  override readonly name = "LeaseLostError";
}

/**
 * A lease held through a long step: renewed on a timer, and checked between units of work
 * and when the step ends, so a step that lost it never writes on as if it held it.
 */
export class Heartbeat {
  #lease: Lease;
  #lost = false;

  constructor(lease: Lease) {
    this.#lease = lease;
  }

  get lease(): Lease {
    return this.#lease;
  }

  renewed(lease: Lease | null): void {
    if (lease === null) {
      this.#lost = true;
    } else {
      this.#lease = lease;
    }
  }

  /** Throws once the lease was lost. */
  check(): void {
    if (this.#lost) {
      throw new LeaseLostError("the corpus lease was lost while the job worked");
    }
  }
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
        ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
      });
    })();
    return this.#forge;
  }

  /**
   * Where builds read the knowledge repository: the local repository the deployment serves,
   * or GitHub through the forge. Fails the job when there is neither.
   */
  async source(): Promise<RepositorySource> {
    if (this.deps.config.source === null) {
      return this.forge();
    }
    if (this.deps.source === undefined) {
      throw new NonRetryableError(
        "KIWI_SOURCE names a local repository, which only the Node server reads",
      );
    }
    return this.deps.source;
  }

  /** Whether the deployment has a repository to build: a local one, or one on its forge. */
  get buildable(): boolean {
    const { config } = this.deps;
    return config.source !== null || (config.forge.kind !== "none" && config.repository !== null);
  }

  /** Takes (or takes again) the corpus lease for `holder`; throws while another holds it. */
  get leaseTtl(): number {
    return this.deps.leaseTtlMs ?? LEASE_TTL_MS;
  }

  async lease(corpus: string, holder: string): Promise<Lease> {
    const lease = await this.coordinatorOf(corpus).acquireLease(holder, this.leaseTtl);
    if (lease === null) {
      throw new LeaseHeldError(`another job is writing ${corpus}`);
    }
    return lease;
  }

  /**
   * Runs `work` holding the corpus lease for `holder`: taken (or taken again) first,
   * renewed every third of its lifetime, and renewed once more when `work` ends, which
   * fails the step (to be retried) when the lease was lost meanwhile. `release` gives the
   * lease up afterwards; a build keeps it from step to step until it publishes.
   */
  async holding<T>(
    corpus: string,
    holder: string,
    work: (beat: Heartbeat) => Promise<T>,
    options: { readonly release?: boolean | ((result: T) => boolean) } = {},
  ): Promise<T> {
    const coordinator = this.coordinatorOf(corpus);
    const beat = new Heartbeat(await this.lease(corpus, holder));
    let renewing: Promise<void> = Promise.resolve();
    const timer = setInterval(
      () => {
        renewing = renewing
          .then(async () => {
            beat.renewed(await coordinator.renewLease(beat.lease, this.leaseTtl));
          })
          .catch(() => beat.renewed(null));
      },
      Math.max(50, Math.floor(this.leaseTtl / 3)),
    );
    try {
      const result = await work(beat);
      await renewing;
      beat.renewed(await coordinator.renewLease(beat.lease, this.leaseTtl));
      beat.check();
      const release =
        typeof options.release === "function" ? options.release(result) : options.release === true;
      if (release) {
        await coordinator.releaseLease(beat.lease);
      }
      return result;
    } finally {
      clearInterval(timer);
    }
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

  /**
   * Whether a snapshot whose vectors came from `built` (`null`: it holds none) is a snapshot
   * of the deployment's embedder now: the same plugin, model, dimensions and channel, as the
   * engine compares them. A served snapshot that is not is backfilled to it.
   */
  embedderMatches(built: EmbedderSpec | null): boolean {
    const now = this.embedderSpec();
    if (built === null || now === null) {
      return built === now;
    }
    return (
      built.name === now.name &&
      built.model === now.model &&
      built.dims === now.dims &&
      built.network === now.network
    );
  }

  /** A short key of the deployment's embedder (`none` without one), for job ids. */
  embedderKey(): string {
    const spec = this.embedderSpec();
    return spec === null
      ? "none"
      : sha256Hex(JSON.stringify([spec.name, spec.model, spec.dims, spec.network])).slice(0, 16);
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

  /** Where a running job lists the keys garbage collection must keep for it. */
  pin(job: string): string {
    return BLOB_LAYOUT.pin(sha256Hex(job));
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
    return shardLayout(segments, this.deps.config.shards);
  }
}
