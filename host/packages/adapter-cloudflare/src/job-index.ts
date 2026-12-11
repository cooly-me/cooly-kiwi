import { DurableObject } from "cloudflare:workers";
import {
  PortError,
  RPC_VERSION,
  asOptionalString,
  asString,
  assertJobId,
  assertRpcVersion,
  check,
  migrate,
  parseJson,
  rpcResult,
  unwrapRpc,
  type JobState,
  type JobStatus,
  type JsonValue,
  type Migration,
  type RpcRequest,
  type RpcResult,
  type SqlStore,
} from "@kiwi/ports";
import type { KiwiEnv } from "./env.js";
import { DurableSqlStore } from "./sql.js";

/**
 * The durable record of one job, in a Durable Object named by the job id. Workflows keeps
 * an instance only for its retention period; the record keeps the job's first input and its
 * outcome for good, so "the first input wins" holds without a time limit.
 */
export interface JobRecord {
  readonly id: string;
  readonly kind: string;
  readonly input: JsonValue;
  readonly state: JobState;
  readonly output: string | null;
  readonly error: string | null;
}

export type JobIndexRequest = RpcRequest &
  (
    | {
        readonly op: "register";
        readonly id: string;
        readonly kind: string;
        readonly input: JsonValue;
      }
    | {
        readonly op: "finish";
        readonly id: string;
        readonly outcome: { readonly output: string } | { readonly error: string };
      }
    | { readonly op: "get"; readonly id: string }
  );

const SCHEMA: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    statements: Object.freeze([
      "CREATE TABLE job (id TEXT PRIMARY KEY, kind TEXT NOT NULL, input TEXT NOT NULL, state TEXT NOT NULL, output TEXT, error TEXT) WITHOUT ROWID",
    ]),
  }),
]);

/** The record's logic over SQLite. */
export class JobIndexCore {
  readonly #sql: SqlStore;

  constructor(sql: SqlStore) {
    this.#sql = sql;
    migrate(sql, "kiwi_job_index", SCHEMA);
  }

  dispatch(request: JobIndexRequest): Promise<RpcResult<unknown>> {
    return rpcResult<unknown>(() => {
      assertRpcVersion(request);
      assertJobId(request.id);
      const bound = this.#get();
      if (bound !== null && bound.id !== request.id) {
        throw new PortError("misrouted", `this record is job ${bound.id}`);
      }
      switch (request.op) {
        case "register":
          return this.register(request.id, request.kind, request.input);
        case "finish":
          return this.finish(request.outcome);
        case "get":
          return this.#get();
        default:
          throw new PortError("invalid_argument", "unknown job index operation");
      }
    });
  }

  /** Records the job unless it exists; answers the record and whether this call made it. */
  register(id: string, kind: string, input: JsonValue): { created: boolean; record: JobRecord } {
    const text = JSON.stringify(input);
    check(text.length <= 64 * 1024, "job input is at most 64 KiB of JSON");
    const created =
      this.#sql.exec(
        "INSERT INTO job (id, kind, input, state) VALUES (?, ?, ?, 'queued') ON CONFLICT (id) DO NOTHING RETURNING id",
        id,
        kind,
        text,
      ).length > 0;
    const record = this.#get();
    if (record === null) {
      throw new Error("job record vanished after insert");
    }
    return { created, record };
  }

  /** Records the outcome once; a second outcome is ignored. */
  finish(outcome: { output: string } | { error: string }): JobRecord | null {
    const succeeded = "output" in outcome;
    this.#sql.exec(
      "UPDATE job SET state = ?, output = ?, error = ? WHERE state NOT IN ('succeeded', 'failed')",
      succeeded ? "succeeded" : "failed",
      succeeded ? outcome.output : null,
      succeeded ? null : outcome.error,
    );
    return this.#get();
  }

  #get(): JobRecord | null {
    const row = this.#sql.exec("SELECT id, kind, input, state, output, error FROM job")[0];
    if (row === undefined) {
      return null;
    }
    const state = asString(row.state);
    return {
      id: asString(row.id),
      kind: asString(row.kind),
      input: parseJson(asString(row.input)),
      state: state === "succeeded" || state === "failed" || state === "running" ? state : "queued",
      output: asOptionalString(row.output),
      error: asOptionalString(row.error),
    };
  }
}

/** The `JobIndexDO` class: one object per job id. */
export class JobIndexDO extends DurableObject<KiwiEnv> {
  readonly #core: JobIndexCore;

  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    this.#core = new JobIndexCore(new DurableSqlStore(ctx.storage));
  }

  call(request: JobIndexRequest): Promise<RpcResult<unknown>> {
    return this.#core.dispatch(request);
  }
}

/** A client for the job records, through the `KIWI_JOB_INDEX` binding. */
export class JobIndex {
  constructor(readonly namespace: DurableObjectNamespace) {}

  async #call<T>(request: JobIndexRequest): Promise<T> {
    const stub = this.namespace.get(this.namespace.idFromName(request.id)) as unknown as {
      call(request: JobIndexRequest): Promise<RpcResult<unknown>>;
    };
    return unwrapRpc(await stub.call(request)) as T;
  }

  register(
    id: string,
    kind: string,
    input: JsonValue,
  ): Promise<{ created: boolean; record: JobRecord }> {
    return this.#call({ v: RPC_VERSION, op: "register", id, kind, input });
  }

  finish(id: string, outcome: { output: string } | { error: string }): Promise<JobRecord | null> {
    return this.#call({ v: RPC_VERSION, op: "finish", id, outcome });
  }

  get(id: string): Promise<JobRecord | null> {
    return this.#call({ v: RPC_VERSION, op: "get", id });
  }
}

export function statusOf(record: JobRecord): JobStatus {
  return { id: record.id, state: record.state, output: record.output, error: record.error };
}
