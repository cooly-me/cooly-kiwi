import { DurableObject } from "cloudflare:workers";
import {
  LaneGate,
  LaneGateState,
  PortError,
  RPC_VERSION,
  SystemClock,
  asNumber,
  assertRpcVersion,
  migrate,
  rpcResult,
  unwrapRpc,
  type Admission,
  type AiLane,
  type Clock,
  type Degraded,
  type DegradedReason,
  type LaneAdmission,
  type LaneGateOptions,
  type Migration,
  type RpcRequest,
  type RpcResult,
  type SqlStore,
} from "@kiwi/ports";
import type { KiwiEnv } from "./env.js";
import { DurableSqlStore } from "./sql.js";

export type AiGateRequest = RpcRequest &
  (
    | { readonly op: "admitBackfill" }
    | { readonly op: "release"; readonly slot: string }
    | {
        readonly op: "signal";
        readonly reason: DegradedReason;
        readonly retryAfterMs: number | null;
      }
  );

const SCHEMA: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    statements: Object.freeze([
      "CREATE TABLE pauses (id INTEGER PRIMARY KEY CHECK (id = 1), query_until INTEGER NOT NULL, backfill_until INTEGER NOT NULL)",
    ]),
  }),
]);

/**
 * The account's AI lanes in one place. Workers AI's quota is per account, so the backfill
 * budget (pauses after a quota or rate signal, slots in flight) lives in one Durable Object
 * every isolate asks before a backfill call. Pauses survive an eviction; slots are leased
 * and expire on their own.
 */
export class AiGateCore {
  readonly #sql: SqlStore;
  readonly #clock: Clock;
  readonly #state: LaneGateState;

  constructor(sql: SqlStore, clock: Clock, options: LaneGateOptions = {}) {
    this.#sql = sql;
    this.#clock = clock;
    this.#state = new LaneGateState(options);
    migrate(sql, "kiwi_ai_gate", SCHEMA);
    const row = sql.exec("SELECT query_until, backfill_until FROM pauses")[0];
    if (row !== undefined) {
      this.#state.queryPausedUntil = asNumber(row.query_until);
      this.#state.backfillPausedUntil = asNumber(row.backfill_until);
    }
  }

  dispatch(request: AiGateRequest): Promise<RpcResult<unknown>> {
    return rpcResult<unknown>(() => {
      assertRpcVersion(request);
      const now = this.#clock.now();
      switch (request.op) {
        case "admitBackfill":
          return this.#state.admit("backfill", now);
        case "release":
          this.#state.release(request.slot);
          return null;
        case "signal":
          this.#state.signal(request.reason, request.retryAfterMs, now);
          this.#sql.exec(
            "INSERT INTO pauses (id, query_until, backfill_until) VALUES (1, ?, ?) " +
              "ON CONFLICT (id) DO UPDATE SET query_until = excluded.query_until, backfill_until = excluded.backfill_until",
            this.#state.queryPausedUntil,
            this.#state.backfillPausedUntil,
          );
          return null;
        default:
          throw new PortError("invalid_argument", "unknown AI gate operation");
      }
    });
  }
}

/** The `AiGateDO` class: one object per deployment, named {@link AI_GATE_NAME}. */
export class AiGateDO extends DurableObject<KiwiEnv> {
  readonly #core: AiGateCore;

  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    this.#core = new AiGateCore(new DurableSqlStore(ctx.storage), new SystemClock());
  }

  call(request: AiGateRequest): Promise<RpcResult<unknown>> {
    return this.#core.dispatch(request);
  }
}

export const AI_GATE_NAME = "kiwi-ai-gate";

/**
 * Lane admission across isolates. A backfill call takes a slot from the account-wide gate
 * and every quota or rate signal reaches it, so backfills everywhere pause before queries
 * do. The query lane is decided in the isolate (no round trip on a person's query), from the
 * signals this isolate saw.
 */
export class DurableLaneGate implements LaneAdmission {
  readonly #stub: { call(request: AiGateRequest): Promise<RpcResult<unknown>> };
  readonly #local: LaneGate;

  constructor(namespace: DurableObjectNamespace, clock: Clock, name = AI_GATE_NAME) {
    this.#stub = namespace.get(namespace.idFromName(name)) as unknown as {
      call(request: AiGateRequest): Promise<RpcResult<unknown>>;
    };
    this.#local = new LaneGate(clock);
  }

  async admit(lane: AiLane): Promise<Admission> {
    if (lane === "query") {
      return this.#local.admit("query");
    }
    const result = unwrapRpc(await this.#stub.call({ v: RPC_VERSION, op: "admitBackfill" })) as
      { slot: string } | Degraded;
    if ("status" in result) {
      return { admitted: false, degraded: result };
    }
    return {
      admitted: true,
      release: async () => {
        unwrapRpc(await this.#stub.call({ v: RPC_VERSION, op: "release", slot: result.slot }));
      },
    };
  }

  async signal(reason: DegradedReason, retryAfterMs: number | null): Promise<void> {
    await this.#local.signal(reason, retryAfterMs);
    unwrapRpc(await this.#stub.call({ v: RPC_VERSION, op: "signal", reason, retryAfterMs }));
  }
}
