import { parseDeploymentOrigin } from "@kiwi/connect-client";
import { z } from "zod";
import { AdminError, callAdmin, callTool } from "./admin.js";
import { parse, positiveInteger } from "./args.js";
import { UsageError, resolveTarget } from "./deployment.js";
import type { Io } from "./io.js";
import { CLI_CLIENT_ID, signIn } from "./oauth.js";

export const TOKEN_HELP = `kiwi token: agents' Kiwi tokens, through the deployment's kiwi_admin tool

  kiwi token create --agent <id>[,<id>…] --scopes <a,b> --days <n> [--client <id>]
      issues a token for each agent of principals.yaml (kind: agent) named (--agent a,b or
      --agent repeated), in one sign-in, within your own scopes, for at most the
      deployment's [tokens] agent_max_days (90 by default), used from --client (a client
      principals.yaml lists; by default the one you sign in with). Each token answers to you
      as its issuer: it stops once you are no longer an admin. For one agent the token alone
      is printed on standard output; for several, one "<agent> <token>" line each. Details,
      never a token, go to standard error.
  kiwi token rotate
      replaces an agent's token by a new one for the same agent, client and scopes, living
      agent_max_days from now, with no sign-in: the token is read from standard input or
      KIWI_TOKEN, sent only to the deployment you name (--origin or KIWI_ORIGIN), and the
      new one printed alone on standard output. The old one keeps working for a day; never
      rotate it again (that revokes both as a suspected theft).
  kiwi token list [--owner <id>] [--json]
  kiwi token revoke <id>     revokes it, with every token rotated from the same one

The admin credential is KIWI_ADMIN_TOKEN when it is set (an admin's access token with
kiwi:admin); otherwise you sign in in your browser through the CLI's OAuth client
${CLI_CLIENT_ID}, which principals.yaml lists with admin: true.

Options:
  --origin <url>      the deployment (default: KIWI_ORIGIN, or the one wrangler.jsonc or
                      --env-file names)
  --client-id <url>   another OAuth client to sign in with
  --platform, --config, --env-file   where to read the deployment's origin`;

const tokenSchema = z.object({
  id: z.string(),
  owner: z.string(),
  kind: z.string(),
  scopes: z.array(z.string()),
  expires_at: z.string(),
  last_used_at: z.string().nullable(),
  revoked: z.boolean(),
  rotated_at: z.string().nullable().optional(),
});
const listSchema = z.object({ tokens: z.array(tokenSchema) });
const issuedSchema = z.object({
  id: z.string(),
  token: z.string(),
  owner: z.string(),
  scopes: z.array(z.string()),
  expires_at: z.string(),
});
const rotatedSchema = z.object({
  id: z.string(),
  token: z.string(),
  owner: z.string(),
  scopes: z.array(z.string()),
  expires_at: z.string(),
  replaces: z.string(),
});

/** Whether `value` has a Kiwi token's shape: `kiwi_<24 hex>_<43 base64url>`. */
function isKiwiToken(value: string): boolean {
  return /^kiwi_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/.test(value);
}

function localOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return url.protocol === "http:" && loopback && url.pathname === "/" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The deployment to call. A standing credential (`KIWI_ADMIN_TOKEN`, an agent's token) goes
 * only to an origin the person named (`--origin` or `KIWI_ORIGIN`), never to one read from a
 * configuration file, which anyone with write access to the repository could point elsewhere.
 */
async function originOf(
  io: Io,
  values: { origin?: string; platform?: string; config?: string; "env-file"?: string },
  standingCredential: boolean,
  credential = "KIWI_ADMIN_TOKEN",
): Promise<string> {
  let named = values.origin ?? io.env.KIWI_ORIGIN;
  if (named === undefined && standingCredential) {
    throw new UsageError(
      `${credential} goes only to a deployment you name: pass --origin or set KIWI_ORIGIN`,
    );
  }
  if (named === undefined) {
    try {
      const target = await resolveTarget(io, {
        platform: values.platform,
        config: values.config,
        envFile: values["env-file"],
      });
      named = target.vars.KIWI_ORIGIN;
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
    }
  }
  const origin = named === undefined ? null : (parseDeploymentOrigin(named) ?? localOrigin(named));
  if (origin === null) {
    throw new UsageError("name the deployment: --origin https://kiwi.example.org");
  }
  return origin;
}

function scopesOf(value: string | undefined): string[] {
  const scopes = (value ?? "")
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
  if (scopes.length === 0) {
    throw new UsageError("name the token's scopes: --scopes kiwi:read,kiwi:propose");
  }
  return scopes;
}

/** The agents `--agent` names, comma-separated or repeated, each once, in order. */
function agentsOf(values: readonly string[] | undefined): string[] {
  const agents = [
    ...new Set(
      (values ?? []).flatMap((value) =>
        value
          .split(",")
          .map((agent) => agent.trim())
          .filter(Boolean),
      ),
    ),
  ];
  if (agents.length === 0) {
    throw new UsageError("name the agents: --agent <id>[,<id>…]");
  }
  return agents;
}

function parsed<T>(schema: z.ZodType<T>, answer: unknown): T {
  const result = schema.safeParse(answer);
  if (!result.success) {
    throw new Error("kiwi_admin answered with an unexpected shape");
  }
  return result.data;
}

/**
 * `kiwi token rotate`: the agent's own token, from standard input or `KIWI_TOKEN`, rotated
 * through `kiwi_token`; the new token alone on standard output. No person and no browser.
 */
async function rotate(
  io: Io,
  values: { origin?: string; platform?: string; config?: string; "env-file"?: string },
): Promise<number> {
  const named = io.env.KIWI_TOKEN;
  const presented = (
    named !== undefined && named !== "" ? named : io.interactive ? "" : await io.readStdin()
  ).trim();
  if (!isKiwiToken(presented)) {
    throw new UsageError(
      "give the agent's token on standard input or in KIWI_TOKEN: kiwi token rotate --origin <url> < token",
    );
  }
  const origin = await originOf(io, values, true, "the token");
  const rotated = parsed(
    rotatedSchema,
    await callTool(
      io,
      origin,
      presented,
      "kiwi_token",
      { action: "rotate" },
      "it has expired, been revoked, or was rotated already",
    ),
  );
  io.out(rotated.token);
  io.err(
    `Rotated token ${rotated.replaces} into ${rotated.id} for ${rotated.owner}, expiring ${rotated.expires_at}. It is shown once; the old one keeps working for a day.`,
  );
  return 0;
}

export async function token(io: Io, args: readonly string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    origin: { type: "string" },
    "client-id": { type: "string" },
    platform: { type: "string" },
    config: { type: "string" },
    "env-file": { type: "string" },
    agent: { type: "string", multiple: true },
    scopes: { type: "string" },
    days: { type: "string" },
    client: { type: "string" },
    owner: { type: "string" },
    json: { type: "boolean", default: false },
  });
  const [action, ...rest] = positionals;
  let requests: Record<string, unknown>[];
  // The scopes a new token holds: an admin hands on only what its own sign-in holds.
  let handOn: readonly string[] = [];
  switch (action) {
    case "create": {
      if (values.agent === undefined || values.days === undefined || rest.length > 0) {
        throw new UsageError(
          "usage: kiwi token create --agent <id>[,<id>…] --scopes <a,b> --days <n>",
        );
      }
      const agents = agentsOf(values.agent);
      const days = positiveInteger(values.days, "--days", 0);
      if (days > 365) throw new UsageError("--days is at most 365");
      handOn = scopesOf(values.scopes);
      requests = agents.map((agent) => ({
        action: "issue_token",
        agent,
        scopes: handOn,
        expires_in_days: days,
        ...(values.client === undefined ? {} : { client: values.client }),
      }));
      break;
    }
    case "rotate":
      if (rest.length > 0) throw new UsageError("usage: kiwi token rotate --origin <url> < token");
      return rotate(io, values);
    case "list":
      if (rest.length > 0) throw new UsageError("usage: kiwi token list [--owner <id>]");
      requests = [
        {
          action: "list_tokens",
          ...(values.owner === undefined ? {} : { owner: values.owner }),
        },
      ];
      break;
    case "revoke": {
      const [id, ...extra] = rest;
      if (id === undefined || extra.length > 0 || !/^[0-9a-f]{24}$/.test(id)) {
        throw new UsageError("usage: kiwi token revoke <id> (the id kiwi token list shows)");
      }
      requests = [{ action: "revoke_token", id }];
      break;
    }
    default:
      throw new UsageError("usage: kiwi token create|rotate|list|revoke");
  }
  const standing = io.env.KIWI_ADMIN_TOKEN;
  const hasStanding = standing !== undefined && standing !== "";
  const origin = await originOf(io, values, hasStanding);
  const credential = hasStanding
    ? standing
    : await signIn(
        io,
        origin,
        [...new Set(["kiwi:admin", ...handOn])].join(" "),
        values["client-id"] ?? CLI_CLIENT_ID,
      );

  if (action === "create") {
    return create(io, origin, credential, requests);
  }
  const [request] = requests;
  const answer = await callAdmin(io, origin, credential, request ?? {});
  if (action === "list") {
    const { tokens } = parsed(listSchema, answer);
    if (values.json) {
      io.out(JSON.stringify(tokens, null, 2));
    } else if (tokens.length === 0) {
      io.err("No tokens.");
    } else {
      io.out(["ID", "OWNER", "KIND", "EXPIRES", "LAST USED", "STATE", "SCOPES"].join("\t"));
      for (const entry of tokens) {
        io.out(
          [
            entry.id,
            entry.owner,
            entry.kind,
            entry.expires_at,
            entry.last_used_at ?? "never",
            entry.revoked ? "revoked" : (entry.rotated_at ?? null) !== null ? "rotated" : "active",
            entry.scopes.join(" "),
          ].join("\t"),
        );
      }
    }
  } else {
    io.out(`Revoked ${parsed(z.object({ revoked: z.string() }), answer).revoked}.`);
  }
  return 0;
}

/**
 * Issues each request's token in turn, all through the one credential. One agent's token is
 * printed alone, as a pipeline expects; several are `<agent> <token>` lines, each printed as
 * soon as it is issued, so a refusal of a later one loses none issued before it.
 */
async function create(
  io: Io,
  origin: string,
  credential: string,
  requests: readonly Record<string, unknown>[],
): Promise<number> {
  const several = requests.length > 1;
  let failed = 0;
  for (const request of requests) {
    let issued: z.infer<typeof issuedSchema>;
    try {
      issued = parsed(issuedSchema, await callAdmin(io, origin, credential, request));
    } catch (error) {
      if (!several || !(error instanceof AdminError)) throw error;
      io.err(`No token for ${String(request.agent)}: ${error.message}`);
      failed += 1;
      continue;
    }
    io.out(several ? `${issued.owner} ${issued.token}` : issued.token);
    io.err(
      `Issued token ${issued.id} for ${issued.owner} (${issued.scopes.join(" ")}), expiring ${issued.expires_at}. It is shown once.`,
    );
  }
  return failed === 0 ? 0 : 1;
}
