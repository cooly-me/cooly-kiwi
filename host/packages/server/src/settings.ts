import { GOVERNANCE_SECRET_PATTERN, GOVERNANCE_SECRET_PREFIX, SECRET_NAME_MAX } from "@kiwi/ports";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

/**
 * The server's tables of `.kiwi/kiwi.toml`. They are reviewed like any governance change and
 * applied with the snapshot that carries them, without a redeploy. Secrets are named, never
 * written: each `*secret*` key names a platform secret (the operator CLI's `kiwi secret set`) whose name
 * starts with {@link GOVERNANCE_SECRET_PREFIX}.
 *
 * ```toml
 * [signin]
 * provider = "github"            # or "oidc"
 * grant_days = 30                # a sign-in ends this many days after it was made
 *
 * [signin.oidc]
 * issuer = "https://accounts.google.com"
 * client_id = "1234.apps.googleusercontent.com"
 * client_secret = "KIWI_USER_OIDC_SECRET"
 *
 * [telemetry]
 * record_requests = false        # audit records carry the queries only when true
 * archive = true                 # NDJSON archive of audit and events in the blob store
 *
 * [telemetry.otlp]
 * endpoint = "https://otlp.example.com"
 * headers_secret = "KIWI_USER_OTLP_HEADERS" # "name=value,name=value"
 *
 * [telemetry.webhooks.siem]
 * url = "https://siem.example.com/kiwi"
 * secret = "KIWI_USER_SIEM"      # a Standard Webhooks secret (`whsec_…`)
 * events = ["kiwi.audit", "kiwi.build.*"]
 * batch = 50
 *
 * [tokens]
 * agent_max_days = 90            # the longest an agent's token lives
 * ```
 *
 * `[retrieval]` holds the query engine's answer settings, checked here and passed to the
 * engine as written; `[records]` declares the record corpora. Any other table is an error.
 * The engine checks these tables with the same rules (its `server_tables`), so `kiwi
 * check` and a pull request's check refuse what this would; the cases of
 * `fixtures/kiwi-toml/server-tables.toml` hold both to it.
 */

const secretName = z
  .string()
  .regex(
    GOVERNANCE_SECRET_PATTERN,
    `a secret's name: ${GOVERNANCE_SECRET_PREFIX} then A-Z, 0-9, _ (at most ${SECRET_NAME_MAX} characters in all)`,
  );
const httpsUrl = z.url({ protocol: /^https$/ }).max(2_048);
const destinationName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const eventPattern = z.string().regex(/^kiwi(\.[a-z_]+)*(\.\*)?$/, "an event type or `prefix.*`");

const oidcSchema = z
  .object({
    issuer: httpsUrl,
    client_id: z.string().min(1).max(512),
    client_secret: secretName.optional(),
    scopes: z.array(z.string().min(1).max(64)).max(16).optional(),
  })
  .strict();

/** Defaults and bounds of the lifetimes governance sets, in days. */
export const LIFETIMES = Object.freeze({
  /** How long a sign-in (an OAuth grant) lasts from when it was made, however it is used. */
  grantDays: 30,
  /** The longest an agent's Kiwi token lives. */
  agentTokenDays: 90,
  /** The most either may be set to. */
  maxDays: 365,
});

const days = z.number().int().min(1).max(LIFETIMES.maxDays);

const signinSchema = z
  .object({
    provider: z.enum(["github", "oidc"]).optional(),
    grant_days: days.optional(),
    oidc: oidcSchema.optional(),
  })
  .strict()
  .refine((signin) => signin.provider !== "oidc" || signin.oidc !== undefined, {
    message: 'provider = "oidc" needs [signin.oidc]',
  });

const webhookSchema = z
  .object({
    url: httpsUrl,
    secret: secretName,
    events: z.array(eventPattern).min(1).max(32).optional(),
    batch: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const telemetrySchema = z
  .object({
    record_requests: z.boolean().optional(),
    archive: z.boolean().optional(),
    otlp: z
      .object({ endpoint: httpsUrl, headers_secret: secretName.optional() })
      .strict()
      .optional(),
    webhooks: z.record(destinationName, webhookSchema).optional(),
  })
  .strict();

const tokensSchema = z.object({ agent_max_days: days.optional() }).strict();

const budget = z.number().int().min(50).max(32_000);
const weight = z.number().min(0).max(1_000);

/** `[retrieval]`: the engine's `QueryConfig`, key for key. */
const retrievalSchema = z
  .object({
    map_budget: budget.optional(),
    search_budget: budget.optional(),
    search_limit: z.number().int().min(1).max(50).optional(),
    read_budget: budget.optional(),
    rrf_k: z.number().min(0).max(10_000).optional(),
    approved_boost: weight.optional(),
    hidden: z.enum(["invisible", "stub"]).optional(),
    lexical_weight: z.number().min(0).max(1).optional(),
    rerank_top_k: z.number().int().min(0).max(200).optional(),
    rerank_margin: weight.optional(),
    exact_weight: weight.optional(),
    bigram_weight: weight.optional(),
  })
  .strict();

/** `[records.<corpus>]`: a record corpus fed through the ingest API. */
const recordCorpusSchema = z
  .object({
    prefixes: z
      .array(z.string().regex(/^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}\/$/, "a prefix ends with /"))
      .min(1)
      .max(64),
    max_rows: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();

/** A record corpus's name, as every corpus's (`assertCorpusName`). */
const corpusName = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/, "a corpus name");

const tomlSchema = z
  .object({
    corpus: z.unknown().optional(),
    atoms: z.unknown().optional(),
    retrieval: retrievalSchema.optional(),
    records: z.record(corpusName, recordCorpusSchema).optional(),
    signin: signinSchema.optional(),
    telemetry: telemetrySchema.optional(),
    tokens: tokensSchema.optional(),
  })
  .strict();

export interface OidcSettings {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string | null;
  readonly scopes: readonly string[];
}

export interface WebhookDestination {
  readonly name: string;
  readonly url: string;
  readonly secret: string;
  readonly events: readonly string[];
  readonly batch: number;
}

export interface OtlpDestination {
  readonly endpoint: string;
  readonly headersSecret: string | null;
}

export interface ServerSettings {
  readonly signin: {
    readonly provider: "github" | "oidc";
    readonly oidc: OidcSettings | null;
    /** How many days a sign-in lasts from when it was made. */
    readonly grantDays: number;
  };
  readonly tokens: {
    /** The longest an agent's token lives, in days. */
    readonly agentMaxDays: number;
  };
  readonly telemetry: {
    readonly recordRequests: boolean;
    readonly archive: boolean;
    readonly otlp: OtlpDestination | null;
    readonly webhooks: readonly WebhookDestination[];
  };
  /** `[retrieval]` as written (checked), for the query engine; `null` when absent. */
  readonly retrieval: Readonly<Record<string, number | string>> | null;
  /** `[records]`: each record corpus by name, checked. */
  readonly records: Readonly<Record<string, RecordCorpusSettings>>;
}

export interface RecordCorpusSettings {
  readonly prefixes: readonly string[];
  readonly max_rows?: number | undefined;
}

export class SettingsError extends Error {
  override readonly name = "SettingsError";
}

/** Reads the server's tables of `kiwi.toml`; throws a {@link SettingsError}. */
export function readSettings(kiwiToml: string): ServerSettings {
  let raw: unknown;
  try {
    raw = parseToml(kiwiToml);
  } catch (error) {
    throw new SettingsError(`kiwi.toml: ${error instanceof Error ? error.message : "not TOML"}`);
  }
  const parsed = tomlSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SettingsError(`kiwi.toml: ${z.prettifyError(parsed.error)}`);
  }
  const { signin, telemetry, tokens, records, retrieval } = parsed.data;
  const oidc = signin?.oidc;
  return {
    signin: {
      provider: signin?.provider ?? "github",
      grantDays: signin?.grant_days ?? LIFETIMES.grantDays,
      oidc:
        oidc === undefined
          ? null
          : {
              issuer: oidc.issuer.replace(/\/$/, ""),
              clientId: oidc.client_id,
              clientSecret: oidc.client_secret ?? null,
              scopes: oidc.scopes ?? ["openid", "email"],
            },
    },
    tokens: { agentMaxDays: tokens?.agent_max_days ?? LIFETIMES.agentTokenDays },
    telemetry: {
      recordRequests: telemetry?.record_requests ?? false,
      archive: telemetry?.archive ?? true,
      otlp:
        telemetry?.otlp === undefined
          ? null
          : {
              endpoint: telemetry.otlp.endpoint.replace(/\/$/, ""),
              headersSecret: telemetry.otlp.headers_secret ?? null,
            },
      webhooks: Object.entries(telemetry?.webhooks ?? {})
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, hook]) => ({
          name,
          url: hook.url,
          secret: hook.secret,
          events: hook.events ?? ["kiwi.*"],
          batch: hook.batch ?? 50,
        })),
    },
    retrieval:
      retrieval === undefined
        ? null
        : Object.fromEntries(
            Object.entries(retrieval).flatMap(([key, value]): [string, number | string][] =>
              value === undefined ? [] : [[key, value]],
            ),
          ),
    records: records ?? {},
  };
}

/** Whether an event type matches a destination's patterns (`kiwi.build.*`, `kiwi.audit`). */
export function eventMatches(patterns: readonly string[], type: string): boolean {
  return patterns.some((pattern) =>
    pattern.endsWith(".*")
      ? type === pattern.slice(0, -2) || type.startsWith(pattern.slice(0, -1))
      : type === pattern,
  );
}
