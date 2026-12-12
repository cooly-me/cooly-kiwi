import type { EngineIdentity } from "@kiwi/engine";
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
import type { DeploymentConfig } from "../config.js";
import type { Caller } from "../identity/caller.js";
import { readLabels } from "../identity/scopes.js";
import { MEMTABLE_SHARD } from "../builds/ingest.js";
import { compileStamp, recordCorpora } from "../builds/records.js";
import type { CallScope, ScopeCorpus, ToolAnswer } from "../orchestration.js";
import type { Runtime } from "../runtime.js";
import type { ServedSnapshot } from "../snapshots.js";
import type { CallRecord, CallStatus, EventRecord } from "../telemetry/audit.js";

/** The tool that records feedback on an answer. */
export const FEEDBACK_TOOL = "kiwi_feedback";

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
  /**
   * The record corpora the coordinator knows to have published (`Session.published`), whose
   * pointers alone a call reads; `null` or absent: every declared record corpus's.
   */
  readonly published?: readonly string[] | null;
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

/**
 * A refusal as the caller reads it: its message as text, and `{error, message}` as
 * structured content, so a client can tell one refusal from another by its `error`.
 */
export function refusalResult(refusal: ToolRefusal): ToolResult {
  return {
    ...text(refusal.message, true),
    structuredContent: { error: refusal.reason, message: refusal.message },
  };
}

/**
 * The refusal of a call made before the deployment serves any snapshot, saying where the
 * first one comes from.
 */
export function noSnapshot(config: DeploymentConfig): ToolRefusal {
  let how: string;
  if (config.source !== null) {
    how =
      "Kiwi builds the commit checked out in the local repository it serves when it starts " +
      "and whenever that commit changes; the first build is not published yet, so try again " +
      "in a moment. Only committed files are served: a repository without a commit has " +
      "nothing to build.";
  } else if (config.forge.kind === "none" || config.repository === null) {
    how =
      "This deployment has no repository to build from: register it with `kiwi connect` " +
      "(or configure your own GitHub App), or serve a local Git repository with " +
      "`kiwi serve --corpus <dir>`.";
  } else {
    how =
      `Kiwi builds ${config.repository} at the head of ${config.branch} once the ` +
      "deployment reaches GitHub, and checks for a new head every five minutes.";
  }
  return new ToolRefusal("no_snapshot", `The knowledge base has not been built yet. ${how}`);
}

/** The served snapshot, or a refusal when nothing has been published yet. */
export function requireSnapshot(context: CallContext): ServedSnapshot {
  if (context.snapshot === null) {
    throw noSnapshot(context.runtime.config);
  }
  return context.snapshot;
}

/** The caller as the policy sees them. */
export function identityOf(context: CallContext): EngineIdentity {
  return {
    principal: context.caller.principal.id,
    client: context.caller.client,
    channel: context.caller.channel,
    labels: readLabels(context.caller.scopes),
  };
}

/**
 * Every corpus a call may read: the primary corpus, then each record corpus its governance
 * declares that has published a snapshot, named by its corpus. A record corpus is governed
 * by the primary's current policy (it is judged by corpus 0, whatever governance its last
 * flush pinned) and takes the primary's `[retrieval]`. Its records took their access from
 * `KIWIOWNERS` (and their atoms from `kiwi.toml`) when they were compiled, so a record
 * corpus whose snapshot was built under another compile stamp than the one served now is
 * not read until the rewrite job has compiled it again.
 */
async function corporaOf(
  runtime: Runtime,
  primary: ServedSnapshot,
  published: readonly string[] | null,
): Promise<ScopeCorpus[]> {
  const out: ScopeCorpus[] = [
    {
      name: primary.corpus,
      snapshot: primary,
      namespace: null,
      memtable: null,
      retrieval: primary.settings.retrieval,
      judgedBy: null,
    },
  ];
  const stamp = compileStamp(primary.governanceFiles);
  const records = recordCorpora(primary.settings.records, primary.corpus);
  // Each record corpus has its own coordinator: their pointers are read together.
  // A record corpus that has never published is not served; its pointer is not read.
  const names = [...records.keys()]
    .filter((name) => published === null || published.includes(name))
    .sort();
  const served = await Promise.all(names.map((name) => runtime.snapshots.current(name)));
  for (const [index, name] of names.entries()) {
    const snapshot = served[index] ?? null;
    if (snapshot !== null && compileStamp(snapshot.governanceFiles) === stamp) {
      out.push({
        name,
        snapshot,
        namespace: name,
        memtable: MEMTABLE_SHARD,
        retrieval: primary.settings.retrieval,
        judgedBy: 0,
      });
    }
  }
  return out;
}

/** The scope an orchestrated call runs in. */
export function callScope(
  context: CallContext,
  call: string,
  telemetry: CallScope["telemetry"],
): CallScope {
  const snapshot = requireSnapshot(context);
  const runtime = context.runtime;
  let resolved = false;
  return {
    call,
    snapshot,
    identity: identityOf(context),
    telemetry,
    ports: {
      shards: runtime.deps.shards,
      shardCount: runtime.config.shards,
      blobs: runtime.deps.blobs,
      coordinator: runtime.deps.coordinator,
    },
    cursors: runtime.cursors,
    async corpora(): Promise<readonly ScopeCorpus[]> {
      // The request resolved the primary snapshot already; a call run again reads it anew.
      return telemetry.span("kiwi.corpora", {}, async () => {
        const primary = resolved
          ? ((await runtime.snapshots.current(snapshot.corpus)) ?? snapshot)
          : snapshot;
        resolved = true;
        return corporaOf(runtime, primary, context.published ?? null);
      });
    },
  };
}

/**
 * Runs one tool call: a span with `kiwi.*` attributes, metrics, and one audit record kept
 * durably in the audit shard before the answer is returned (its batch anchored by the
 * coordinator in the background, `AuditLog.record`). A refusal becomes a tool error the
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
      result = refusalResult(error);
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
  // Feedback is about an earlier answer: its ids are no results, so it is never an empty one.
  if (facts !== undefined && facts.results === 0 && tool !== FEEDBACK_TOOL) {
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
          ...(facts.corpora === undefined || facts.corpora.length < 2
            ? {}
            : {
                corpora: facts.corpora.map((part) => ({
                  namespace: part.namespace,
                  sections: part.sections,
                  blocked: part.blocked,
                  ...(part.degraded ? { degraded: true } : {}),
                })),
              }),
        }),
    ...(settings?.telemetry.recordRequests === true && outcome?.queries !== undefined
      ? { queries: outcome.queries }
      : {}),
    ...(status === "failed" ? { reference: call } : {}),
    ...(reason === undefined ? {} : { reason }),
    ...(note === undefined ? {} : { note_mac: await keepNote(runtime, call, note) }),
  };
  // A degraded answer is a product event too, in the same batch as its call.
  const degraded: EventRecord[] =
    facts?.degraded === true
      ? [
          {
            v: 1,
            kind: "event",
            ts: record.ts,
            corpus,
            type: "kiwi.ai.degraded",
            data: {
              call,
              tool,
              namespaces: (facts.corpora ?? [])
                .filter((part) => part.degraded)
                .map((part) => part.namespace),
            },
          },
        ]
      : [];
  // The record is kept before the answer leaves; its batch is anchored in the background.
  await context.telemetry.span("kiwi.audit.append", {}, () =>
    runtime.audit.record(corpus, [record, ...degraded], context.waitUntil),
  );
  context.waitUntil(runtime.audit.flush(corpus, settings?.telemetry.archive ?? true));
  // Each record corpus the call read keeps the call in its own chain too: what it returned
  // of that corpus, under the same call id.
  for (const part of facts?.corpora ?? []) {
    if (part.corpus === corpus) {
      continue;
    }
    // Fields of the whole call give way to this corpus's own.
    const shared: CallRecord = Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== "corpora" && key !== "degraded"),
    ) as unknown as CallRecord;
    const own: CallRecord = {
      ...shared,
      corpus: part.corpus,
      ids: part.sections,
      docs: [...new Set(part.sections.map((section) => section.split("#")[0] ?? section))],
      results: part.sections.length,
      blocked: part.blocked,
      ...(part.degraded ? { degraded: true } : {}),
    };
    await runtime.audit.record(part.corpus, [own], context.waitUntil);
    context.waitUntil(runtime.audit.flush(part.corpus, settings?.telemetry.archive ?? true));
  }
  return result;
}
