import { z } from "zod";

/**
 * The tools' input schemas. Shapes follow Kiwi 0.2's tools, so agents and skills written
 * for them keep working; every bound is enforced here, before any orchestration runs.
 */
export const LIMITS = Object.freeze({
  minBudget: 50,
  maxBudget: 32_000,
  mapBudget: 4_000,
  searchBudget: 1_000,
  searchLimit: 10,
  maxSearchLimit: 50,
  readBudget: 12_000,
  maxQueries: 8,
  maxReadIds: 20,
  maxTraceDepth: 6,
  maxProposeChanges: 20,
  /** The longest query or literal, in characters: the engine's `MAX_QUERY_CHARS`. */
  maxQueryChars: 512,
  /** A sealed cursor's length. */
  maxCursor: 2_048,
});

const budget = z
  .number()
  .int()
  .min(LIMITS.minBudget)
  .max(LIMITS.maxBudget)
  .optional()
  .describe(`Token budget of the answer (${LIMITS.minBudget} to ${LIMITS.maxBudget}).`);

const nonEmpty = (max: number) => z.string().min(1).max(max);

/** A query's text, counted in characters (code points) as the engine counts it. */
const queryText = z
  .string()
  .min(1)
  .refine((text) => [...text].length <= LIMITS.maxQueryChars, {
    message: `at most ${LIMITS.maxQueryChars} characters`,
  });

export const filtersSchema = z
  .object({
    type: z.array(nonEmpty(64)).max(16).optional().describe("Document types; any of them."),
    status: z.array(nonEmpty(64)).max(16).optional().describe("Statuses; any of them."),
    owner: z.array(nonEmpty(256)).max(16).optional().describe("Owners; any of them."),
    tags: z.array(nonEmpty(64)).max(32).optional().describe("Tags; any of them."),
    path: nonEmpty(512).optional().describe("Keep atoms whose document path starts with this."),
    namespace: z
      .array(nonEmpty(63))
      .max(16)
      .optional()
      .describe("Corpora to search, by namespace (default: every corpus)."),
  })
  .strict();

export const mapSchema = z
  .object({
    scope: z
      .string()
      .max(512)
      .optional()
      .describe("An atom id or a path prefix (`adr/`); empty for the whole corpus."),
    depth: z.number().int().min(1).max(4).optional().describe("Tree depth below the scope."),
    budget,
  })
  .strict();

export const searchSchema = z
  .object({
    queries: z
      .array(queryText)
      .min(1)
      .max(LIMITS.maxQueries)
      .optional()
      .describe(
        `Queries you write: keywords, synonyms, ids or a one-line hypothetical answer; each at most ${LIMITS.maxQueryChars} characters.`,
      ),
    filters: filtersSchema.optional(),
    budget,
    limit: z.number().int().min(1).max(LIMITS.maxSearchLimit).optional(),
    literal: queryText
      .optional()
      .describe(
        `Instead of \`queries\`: an exact string (at most ${LIMITS.maxQueryChars} characters); the answer lists every line with it.`,
      ),
    ignore_case: z.boolean().optional().describe("With `literal`: match regardless of case."),
    after: nonEmpty(LIMITS.maxCursor)
      .optional()
      .describe("With `literal`: where the previous page stopped; copy `next.after`."),
  })
  .strict()
  .refine((args) => (args.queries === undefined) !== (args.literal === undefined), {
    message: "give either `queries` or `literal`",
  })
  .refine(
    (args) =>
      args.literal !== undefined || (args.ignore_case === undefined && args.after === undefined),
    {
      message: "`ignore_case` and `after` go with `literal`",
    },
  );

export const readSchema = z
  .object({
    ids: z
      .array(nonEmpty(512))
      .min(1)
      .max(LIMITS.maxReadIds)
      .describe("Atom ids (`path#anchor`), document paths or document ids (`ADR-005`)."),
    level: z.enum(["L0", "L1", "L2"]).optional().describe("Zoom level (default L2, the text)."),
    context: z.enum(["none", "parent", "siblings", "children"]).optional(),
    budget,
    after: nonEmpty(LIMITS.maxCursor)
      .optional()
      .describe("Continue the first id's text: copy `more.next.after`."),
  })
  .strict();

export const traceSchema = z
  .object({
    id: nonEmpty(512).describe("Start atom id, document path or document id."),
    relation: nonEmpty(64)
      .optional()
      .describe("Edge kind; `typed` (default) follows every kind but `mentions`; `any` all."),
    direction: z.enum(["out", "in", "both"]).optional(),
    depth: z.number().int().min(1).max(LIMITS.maxTraceDepth).optional(),
  })
  .strict();

export const proposeChangeSchema = z
  .object({
    path: nonEmpty(512).optional().describe("Corpus-relative Markdown path."),
    section: nonEmpty(512).optional().describe("An atom id whose body to replace."),
    content: z.string().max(200_000).optional(),
    set: z.record(z.string().min(1).max(64), z.json()).optional(),
  })
  .strict()
  .refine(
    (change) =>
      (change.section !== undefined &&
        change.path === undefined &&
        change.content !== undefined &&
        change.set === undefined) ||
      (change.path !== undefined &&
        change.section === undefined &&
        !(change.content !== undefined && change.set !== undefined)),
    { message: "a change is {section, content}, {path, set}, {path, content} or {path}" },
  );

export const proposeSchema = z
  .object({
    changes: z.array(proposeChangeSchema).min(1).max(LIMITS.maxProposeChanges),
    rationale: nonEmpty(10_000).describe("Why the change is needed, for reviewers."),
    title: nonEmpty(256).optional(),
  })
  .strict();

export const feedbackSchema = z
  .object({
    query: nonEmpty(2_000).describe("The query or question the feedback is about."),
    ids: z.array(nonEmpty(512)).max(LIMITS.maxReadIds).optional(),
    verdict: z.enum(["useful", "wrong", "missing"]),
    note: z.string().max(2_000).optional(),
  })
  .strict();

const scopeList = z.array(nonEmpty(128)).min(1).max(32);

export const tokenSchema = z
  .object({
    action: z.enum(["issue", "list", "revoke", "rotate"]),
    scopes: scopeList
      .optional()
      .describe(
        "issue: the token's scopes, each within your own (`kiwi:read`, `kiwi:label:<l>`, …).",
      ),
    expires_in_days: z
      .number()
      .int()
      .min(1)
      .max(90)
      .optional()
      .describe("issue: days until it expires (1 to 90; required)."),
    client: nonEmpty(512)
      .optional()
      .describe("issue: the client you call from; a token always keeps it."),
    id: z
      .string()
      .regex(/^[0-9a-f]{24}$/)
      .optional()
      .describe("revoke: the token's id."),
  })
  .strict();

export const adminSchema = z
  .object({
    action: z.enum([
      "status",
      "issue_token",
      "list_tokens",
      "revoke_token",
      "deny",
      "allow",
      "telemetry",
      "register_client",
      "connect_audit",
      "rotate_cursor_key",
      "gaps",
    ]),
    agent: nonEmpty(128).optional().describe("issue_token: the agent principal it is for."),
    owner: nonEmpty(128).optional().describe("list_tokens: only this owner's tokens."),
    scopes: scopeList.optional().describe("issue_token: the token's scopes."),
    expires_in_days: z.number().int().min(1).max(365).optional(),
    client: nonEmpty(512).optional().describe("issue_token: the client the agent uses."),
    id: z
      .string()
      .regex(/^[0-9a-f]{24}$/)
      .optional()
      .describe("revoke_token: the token's id."),
    subject: z
      .string()
      .regex(/^(principal|client|token|credential):[^\s]{1,256}$/)
      .optional()
      .describe(
        "deny/allow: `principal:<id>`, `client:<id>`, `token:<id>` or `credential:<grant id>`.",
      ),
    minutes: z.number().int().min(1).max(525_600).optional().describe("deny: how long."),
    reason: z.string().min(1).max(1_000).optional(),
    telemetry: z.enum(["pause", "resume", "replay"]).optional(),
    destination: nonEmpty(64).optional().describe("telemetry: the destination's name."),
    from_seq: z.number().int().min(1).optional().describe("telemetry replay: the first seq."),
    client_name: nonEmpty(256).optional().describe("register_client: the client's name."),
    redirect_uris: z.array(z.url().max(2_048)).min(1).max(10).optional(),
    after: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("connect_audit, gaps: entries after this one (a page's `next`)."),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export type MapArgs = z.infer<typeof mapSchema>;
export type SearchArgs = z.infer<typeof searchSchema>;
export type ReadArgs = z.infer<typeof readSchema>;
export type TraceArgs = z.infer<typeof traceSchema>;
export type ProposeArgs = z.infer<typeof proposeSchema>;
export type FeedbackArgs = z.infer<typeof feedbackSchema>;
export type TokenArgs = z.infer<typeof tokenSchema>;
export type AdminArgs = z.infer<typeof adminSchema>;
