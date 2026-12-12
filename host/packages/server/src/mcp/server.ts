import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { JsonValue } from "@kiwi/ports";
import { z } from "zod";
import { adminTool, tokenTool } from "../admin.js";
import { matchedNothing, recordGaps } from "../gaps.js";
import { canRead, readLabels, SCOPES } from "../identity/scopes.js";
import type { CallScope, QueryOrchestrator } from "../orchestration.js";
import {
  FEEDBACK_TOOL,
  ToolRefusal,
  callScope,
  requireSnapshot,
  runCall,
  type CallContext,
  type CallOutcome,
  type ToolResult,
} from "./calls.js";
import {
  LIMITS,
  adminSchema,
  feedbackSchema,
  mapSchema,
  proposeSchema,
  readSchema,
  searchSchema,
  tokenSchema,
  traceSchema,
} from "./schemas.js";

export const SERVER_NAME = "kiwi";
export const SERVER_VERSION = "0.3.0";

export const INSTRUCTIONS =
  "Kiwi serves a governed knowledge base compiled from Markdown in Git; take its facts from " +
  "Kiwi, not from a copy of the files, so every one is cited. Orient with kiwi_map, find with " +
  "kiwi_search (several short queries in one call: keywords, synonyms, ids; each query gets its " +
  "own results), then read whole documents with kiwi_read. Budgets are parameters: raise " +
  "`budget` when an answer is too small. A read the budget cut has `more`: call kiwi_read with " +
  "`more.next` to read on. Follow why-chains with kiwi_trace. Every answer is pinned to a " +
  "snapshot; cite kiwi://atom/{id}@{snapshot}, the id percent-encoded (a read's `cite`). " +
  "Report gaps with " +
  "kiwi_feedback; change knowledge only through kiwi_propose (it opens a branch and a pull " +
  "request). kiwi_token issues your own tokens for clients without OAuth.";

/** The tools every caller sees, in a fixed order; `kiwi_admin` is listed for admins only. */
export const TOOL_NAMES = Object.freeze([
  "kiwi_map",
  "kiwi_search",
  "kiwi_read",
  "kiwi_trace",
  "kiwi_propose",
  "kiwi_feedback",
  "kiwi_token",
]);

const READ_ONLY = Object.freeze({ readOnlyHint: true, openWorldHint: false });
const WRITE = Object.freeze({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });

function requireRead(context: CallContext): void {
  if (!canRead(context.caller.scopes)) {
    throw new ToolRefusal(
      "insufficient_scope",
      `Reading needs the ${SCOPES.read} scope or a ${SCOPES.label("<label>")} scope.`,
    );
  }
}

/**
 * The atoms of `ids` the caller may read: each id is read at L0 as `kiwi_read` would read
 * it, and the atom it names is kept (by its own id) only when the caller can see it. An id
 * that names nothing, or hidden content, leaves nothing.
 */
async function visibleIds(
  query: QueryOrchestrator,
  scope: CallScope,
  ids: readonly string[],
): Promise<string[]> {
  const asked = [...new Set(ids)];
  if (asked.length === 0) {
    return [];
  }
  const { answer } = await query.read(scope, {
    ids: asked,
    level: "L0",
    budget: LIMITS.maxBudget,
  });
  const read = z.object({ atoms: z.array(z.object({ id: z.string() })) }).parse(answer);
  return [...new Set(read.atoms.map((atom) => atom.id))];
}

/** Builds the MCP server of one request: every tool bound to the request's caller. */
export function buildMcpServer(context: CallContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS, capabilities: { tools: {}, resources: {} } },
  );
  const query = context.runtime.deps.components.query;
  const read = (
    tool: string,
    fn: (call: string, telemetry: Parameters<typeof callScope>[2]) => Promise<CallOutcome>,
  ): Promise<ToolResult> =>
    runCall(context, tool, (call, telemetry) => {
      requireRead(context);
      return fn(call, telemetry);
    });

  server.registerTool(
    "kiwi_map",
    {
      title: "Map",
      description:
        "Table of contents (L0 titles, L1 abstracts) of a scope: an atom id, a path prefix such " +
        "as `adr/`, or nothing for the whole corpus. Use it to orient before searching. `budget` " +
        `is the answer's tokens (default ${LIMITS.mapBudget}, at most ${LIMITS.maxBudget}).`,
      inputSchema: mapSchema,
      annotations: READ_ONLY,
    },
    (args) =>
      read("kiwi_map", (call, telemetry) => query.map(callScope(context, call, telemetry), args)),
  );

  server.registerTool(
    "kiwi_search",
    {
      title: "Search",
      description:
        `Ranked atoms (sections) for 1-${LIMITS.maxQueries} queries you write, best in one call. ` +
        `Each query gets \`limit\` results (default ${LIMITS.searchLimit}, at most ` +
        `${LIMITS.maxSearchLimit}) and \`budget\` tokens (default ${LIMITS.searchBudget}). Filters: ` +
        "type, status, owner, tags, path, namespace. To list every place an exact string appears, " +
        "pass `literal` instead of `queries` (and `ignore_case: true` to match any case): the " +
        "answer is every matching line in corpus order, a page at a time; `next` reads on.",
      inputSchema: searchSchema,
      annotations: READ_ONLY,
    },
    (args) =>
      read("kiwi_search", async (call, telemetry) => {
        const scope = callScope(context, call, telemetry);
        const answer = await query.search(scope, args);
        if (args.literal === undefined && matchedNothing(answer.answer)) {
          // A search whose words matched nothing is a knowledge gap; recording it never fails
          // the call.
          await recordGaps(context, scope, "no_results", args.queries ?? []).catch(
            (error: unknown) => {
              telemetry.log("warn", "a search with no result was not recorded as a gap", {
                "error.message": error instanceof Error ? error.message : String(error),
              });
            },
          );
        }
        return {
          ...answer,
          queries: args.literal === undefined ? (args.queries ?? []) : [args.literal],
        };
      }),
  );

  server.registerTool(
    "kiwi_read",
    {
      title: "Read",
      description:
        `Full text of up to ${LIMITS.maxReadIds} atoms by id (\`path#anchor\`, a document path, or a ` +
        "document id such as ADR-005), within `budget` tokens (default " +
        `${LIMITS.readBudget}, at most ${LIMITS.maxBudget}). When the budget cuts the answer it ` +
        "has `more`, with `next`, the arguments of the kiwi_read that reads on. Cite an atom by its `cite`.",
      inputSchema: readSchema,
      annotations: READ_ONLY,
    },
    (args) =>
      read("kiwi_read", (call, telemetry) => query.read(callScope(context, call, telemetry), args)),
  );

  server.registerTool(
    "kiwi_trace",
    {
      title: "Trace",
      description:
        "Walk the typed graph from an atom to answer why: implements, supersedes, decided_by, " +
        "depends_on, amends, amended_by and code by default (PRD -> RFC -> ADR -> code); relation " +
        "`mentions` or `any` adds text mentions.",
      inputSchema: traceSchema,
      annotations: READ_ONLY,
    },
    (args) =>
      read("kiwi_trace", (call, telemetry) =>
        query.trace(callScope(context, call, telemetry), args),
      ),
  );

  server.registerTool(
    "kiwi_propose",
    {
      title: "Propose",
      description:
        "Propose a knowledge change through Git (a branch and a pull request; nothing is written " +
        "to the main branch). Each change is one of: {section, content} to rewrite one section; " +
        "{path, set} for frontmatter keys; {path, content} for a new or whole file; {path} to " +
        "delete. Returns the link, whether review is needed, and lint findings.",
      inputSchema: proposeSchema,
      annotations: WRITE,
    },
    (args) =>
      runCall(context, "kiwi_propose", (call, telemetry) => {
        if (!context.caller.scopes.includes(SCOPES.propose)) {
          throw new ToolRefusal(
            "insufficient_scope",
            `Proposing needs the ${SCOPES.propose} scope.`,
          );
        }
        const proposals = context.runtime.deps.components.proposals;
        if (proposals === null) {
          throw new ToolRefusal("not_enabled", "This deployment does not take proposals.");
        }
        const { principal } = context.caller;
        return proposals.propose(
          callScope(context, call, telemetry),
          {
            principal: principal.id,
            name: principal.name,
            identity: {
              principal: principal.id,
              client: context.caller.client,
              channel: context.caller.channel,
              labels: readLabels(context.caller.scopes),
            },
          },
          args,
        );
      }),
  );

  server.registerTool(
    FEEDBACK_TOOL,
    {
      title: "Feedback",
      description:
        "Record whether atoms answered a query: useful, wrong, or missing (knowledge that should " +
        "exist). Missing and wrong answers, like searches that found nothing, join the knowledge " +
        "gaps the deployment's admins read.",
      inputSchema: feedbackSchema,
      annotations: WRITE,
    },
    (args) =>
      runCall(context, FEEDBACK_TOOL, async (call, telemetry) => {
        requireRead(context);
        const snapshot = requireSnapshot(context);
        const scope = callScope(context, call, telemetry);
        if (args.verdict !== "useful") {
          await recordGaps(context, scope, args.verdict, [args.query]);
        }
        // Only atoms the caller may see are kept: the feedback and the audit never carry an
        // id of hidden content, nor one that names nothing.
        const ids = await visibleIds(query, scope, args.ids ?? []);
        const data: JsonValue = {
          query: args.query,
          ids,
          verdict: args.verdict,
          snapshot: snapshot.pointer.commit,
          ...(args.note === undefined ? {} : { note: args.note }),
        };
        await context.runtime.coordinator.addFeedback({
          id: call,
          principal: context.caller.principal.id,
          data,
        });
        return {
          answer: { recorded: true, verdict: args.verdict },
          queries: [args.query],
          facts: {
            ids,
            docs: [],
            results: 0,
            blocked: 0,
            degraded: false,
            budget: null,
            tokens: 0,
          },
        };
      }),
  );

  server.registerTool(
    "kiwi_token",
    {
      title: "Personal tokens",
      description:
        "Your own Kiwi tokens, for a client without OAuth: `issue` (scopes within your own, " +
        "expires_in_days 1 to 90 and never beyond your own credential; it keeps your client; the token is " +
        "shown once), `list`, `revoke` (by id).",
      inputSchema: tokenSchema,
      annotations: WRITE,
    },
    (args) => runCall(context, "kiwi_token", () => tokenTool(context, args)),
  );

  if (context.caller.admin && context.caller.scopes.includes(SCOPES.admin)) {
    server.registerTool(
      "kiwi_admin",
      {
        title: "Administration",
        description:
          "Administer this deployment: `status`; agent tokens (`issue_token` with agent, scopes " +
          "within your own, expires_in_days up to the deployment's limit and never beyond your own " +
          "credential, and client, by default yours; `list_tokens`; `revoke_token`); the deny-list (`deny` subject for " +
          "minutes, `allow`); telemetry destinations (`telemetry` pause|resume|replay with " +
          "destination, from_seq; a pause expires after 24 hours); `register_client` (a " +
          "pre-registered OAuth client, to list in principals.yaml); `connect_audit` (Kiwi Connect's token mints); " +
          "`rotate_cursor_key` (cursors sealed before still open for a day); `gaps` (queries " +
          "nothing or a wrong answer met, one per query with its counts, only those whose askers' " +
          "views you may read; page with after = next).",
        inputSchema: adminSchema,
        annotations: WRITE,
      },
      (args) =>
        runCall(context, "kiwi_admin", (call, telemetry) =>
          adminTool(context, args, () => callScope(context, call, telemetry)),
        ),
    );
  }

  server.registerResource(
    "atom",
    new ResourceTemplate("kiwi://atom/{id}@{rev}", { list: undefined }),
    {
      title: "Atom at a snapshot",
      description: "The full text of one atom at a pinned snapshot, for stable citations.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const id = typeof variables.id === "string" ? decodeURIComponent(variables.id) : "";
      const rev = typeof variables.rev === "string" ? variables.rev : "";
      let text = "";
      const result = await read("resource", async (call, telemetry) => {
        try {
          return await query.resource(callScope(context, call, telemetry), { id, rev });
        } catch (error) {
          // Whatever the engine says of a missing atom, the caller learns only that it is
          // not there for them.
          if (error instanceof ToolRefusal && error.reason === "invalid_request") {
            throw new ToolRefusal("not_found", `No visible atom ${id} at ${rev}.`);
          }
          throw error;
        }
      });
      text = result.content[0]?.text ?? "";
      if (result.isError === true) {
        throw new ResourceNotFound(text);
      }
      return { contents: [{ uri: uri.href, mimeType: "application/json", text }] };
    },
  );

  return server;
}

export class ResourceNotFound extends Error {
  override readonly name = "ResourceNotFound";
}
