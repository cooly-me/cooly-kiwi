import type { View } from "@kiwi/engine";
import {
  METRICS,
  errorMessage,
  fromHex,
  hmacSha256,
  randomId,
  toHex,
  utf8,
  type JsonValue,
  type Telemetry,
} from "@kiwi/ports";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Caller } from "../identity/caller.js";
import { readLabels } from "../identity/scopes.js";
import type { CallScope, ToolAnswer } from "../orchestration.js";
import type { Runtime } from "../runtime.js";
import type { ServedSnapshot } from "../snapshots.js";
import type { CallRecord, CallStatus } from "../telemetry/audit.js";

/** A refusal the caller can act on: answered as a tool error and audited as `refused`. */
export class ToolRefusal extends Error {
  override readonly name = "ToolRefusal";

  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A failure whose cause may concern content the caller cannot see: the caller gets a
 * reference, the log the bare fact, and the cause goes to the coordinator as the call's
 * audit note.
 */
export class NotedFailure extends Error {
  override readonly name = "NotedFailure";

  constructor(readonly note: string) {
    super("the call failed; its audit note has the cause");
  }
}

/**
 * Keeps a call's audit note in the coordinator and answers the MAC its record carries:
 * HMAC-SHA-256 of the note under a random nonce kept beside it, so the record can be
 * checked against the note and says nothing of it.
 */
export async function keepNote(runtime: Runtime, call: string, note: string): Promise<string> {
  const nonce = randomId(runtime.deps.random, 32);
  await runtime.coordinator.putNote(call, note, nonce);
  return toHex(hmacSha256(fromHex(nonce), utf8(note)));
}

/** Everything one MCP request's tools run with. */
export interface CallContext {
  readonly runtime: Runtime;
  readonly caller: Caller;
  /** The primary corpus's served snapshot; `null` before its first publish. */
  readonly snapshot: ServedSnapshot | null;
  readonly telemetry: Telemetry;
  /** Keeps background work (audit flushes) alive past the response. */
  readonly waitUntil: (promise: Promise<unknown>) => void;
  /** The OAuth library's helpers (registering clients); `null` over stdio. */
  readonly oauth: OAuthHelpers | null;
}

/** What a tool answers: its JSON, and what the audit records of it. */
export interface CallOutcome {
  readonly answer: JsonValue;
  readonly facts?: ToolAnswer["facts"];
  /** The request's queries, recorded only with `[telemetry] record_requests`. */
  readonly queries?: readonly string[];
  /** See {@link ToolAnswer.note}. */
  readonly note?: string;
}

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

function text(value: JsonValue | string, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** The served snapshot, or a refusal when nothing has been published yet. */
export function requireSnapshot(context: CallContext): ServedSnapshot {
  if (context.snapshot === null) {
    throw new ToolRefusal("no_snapshot", "The knowledge base has not been built yet.");
  }
  return context.snapshot;
}

/** The caller's view of the served snapshot. */
export function viewOf(context: CallContext, snapshot: ServedSnapshot): View {
  return context.runtime.deps.components.engine.view(snapshot.governance, {
    principal: context.caller.principal.id,
    client: context.caller.client,
    channel: context.caller.channel,
    labels: readLabels(context.caller.scopes),
  });
}

/** The scope an orchestrated call runs in. */
export function callScope(
  context: CallContext,
  call: string,
  telemetry: CallScope["telemetry"],
): CallScope {
  const snapshot = requireSnapshot(context);
  return { call, snapshot, view: viewOf(context, snapshot), telemetry };
}

/**
 * Runs one tool call: a span with `kiwi.*` attributes, metrics, and one audit record
 * appended (and anchored) before the answer is returned. A refusal becomes a tool error the
 * caller reads; any other failure becomes a reference, its details only in the logs.
 */
export async function runCall(
  context: CallContext,
  tool: string,
  fn: (call: string, telemetry: CallScope["telemetry"]) => Promise<CallOutcome>,
): Promise<ToolResult> {
  const { runtime, caller } = context;
  const call = runtime.newId();
  const started = runtime.deps.clock.now();
  const corpus = runtime.config.corpus;
  let status: CallStatus = "ok";
  let outcome: CallOutcome | null = null;
  let reason: string | undefined;
  let note: string | undefined;
  let result: ToolResult;
  const attributes = {
    "kiwi.tool": tool,
    "kiwi.call": call,
    "kiwi.corpus": corpus,
    "kiwi.principal": caller.principal.id,
    "kiwi.client": caller.client,
    "kiwi.channel": caller.channel,
  };
  try {
    outcome = await context.telemetry.span(`kiwi.tool ${tool}`, attributes, (span) =>
      fn(call, span),
    );
    result = text(outcome.answer);
    note = outcome.note;
  } catch (error) {
    if (error instanceof NotedFailure) {
      status = "failed";
      note = error.note;
      context.telemetry.log("error", "tool call failed", {
        ...attributes,
        "exception.type": error.name,
      });
      result = text(`Kiwi could not answer (reference ${call}).`, true);
    } else if (error instanceof ToolRefusal) {
      status = "refused";
      reason = error.reason;
      result = text(error.message, true);
    } else {
      status = "failed";
      context.telemetry.log("error", "tool call failed", {
        ...attributes,
        "exception.message": errorMessage(error),
      });
      result = text(`Kiwi could not answer (reference ${call}).`, true);
    }
  }
  const latency = runtime.deps.clock.now() - started;
  const facts = outcome?.facts;
  context.telemetry.count(METRICS.toolCalls, 1, { "kiwi.tool": tool, "kiwi.status": status });
  context.telemetry.record(METRICS.toolLatency, latency, { "kiwi.tool": tool });
  if (facts !== undefined && facts.results === 0) {
    context.telemetry.count(METRICS.emptyResults, 1, { "kiwi.tool": tool });
  }
  if (facts?.degraded === true) {
    context.telemetry.count(METRICS.degraded, 1, { "kiwi.tool": tool });
  }
  const settings = context.snapshot?.settings;
  const record: CallRecord = {
    v: 1,
    kind: "call",
    ts: new Date(runtime.deps.clock.now()).toISOString(),
    call,
    corpus,
    snapshot: context.snapshot?.pointer.commit ?? "",
    principal: caller.principal.id,
    client: caller.client,
    credential: caller.credential,
    channel: caller.channel,
    tool,
    status,
    latency_ms: latency,
    ...(facts === undefined
      ? {}
      : {
          ids: facts.ids,
          docs: facts.docs,
          results: facts.results,
          blocked: facts.blocked,
          tokens: facts.tokens,
          ...(facts.budget === null ? {} : { budget: facts.budget }),
          ...(facts.degraded ? { degraded: true } : {}),
        }),
    ...(settings?.telemetry.recordRequests === true && outcome?.queries !== undefined
      ? { queries: outcome.queries }
      : {}),
    ...(status === "failed" ? { reference: call } : {}),
    ...(reason === undefined ? {} : { reason }),
    ...(note === undefined ? {} : { note_mac: await keepNote(runtime, call, note) }),
  };
  await runtime.audit.append(corpus, [record]);
  context.waitUntil(runtime.audit.flush(corpus, settings?.telemetry.archive ?? true));
  return result;
}
