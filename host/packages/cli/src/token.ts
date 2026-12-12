import { parseDeploymentOrigin } from "@kiwi/connect-client";
import { z } from "zod";
import { callAdmin } from "./admin.js";
import { parse, positiveInteger } from "./args.js";
import { UsageError, resolveTarget } from "./deployment.js";
import type { Io } from "./io.js";
import { CLI_CLIENT_ID, signIn } from "./oauth.js";

export const TOKEN_HELP = `kiwi token: agents' Kiwi tokens, through the deployment's kiwi_admin tool

  kiwi token create --agent <id> --scopes <a,b> --days <n> [--client <id>]
      issues a token for an agent of principals.yaml (kind: agent) within your own scopes,
      for at most the deployment's [tokens] agent_max_days (90 by default) and never past
      your own sign-in, used from --client (a client principals.yaml lists; by default the
      one you sign in with); prints the token once on standard output and its details on
      standard error
  kiwi token list [--owner <id>] [--json]
  kiwi token revoke <id>

The credential is KIWI_ADMIN_TOKEN when it is set (an admin's access token with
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
});
const listSchema = z.object({ tokens: z.array(tokenSchema) });
const issuedSchema = z.object({
  id: z.string(),
  token: z.string(),
  owner: z.string(),
  scopes: z.array(z.string()),
  expires_at: z.string(),
});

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
 * The deployment to call. A standing credential (`KIWI_ADMIN_TOKEN`) goes only to an origin
 * the person named (`--origin` or `KIWI_ORIGIN`), never to one read from a configuration
 * file, which anyone with write access to the repository could point elsewhere.
 */
async function originOf(
  io: Io,
  values: { origin?: string; platform?: string; config?: string; "env-file"?: string },
  standingCredential: boolean,
): Promise<string> {
  let named = values.origin ?? io.env.KIWI_ORIGIN;
  if (named === undefined && standingCredential) {
    throw new UsageError(
      "KIWI_ADMIN_TOKEN goes only to a deployment you name: pass --origin or set KIWI_ORIGIN",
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

function parsed<T>(schema: z.ZodType<T>, answer: unknown): T {
  const result = schema.safeParse(answer);
  if (!result.success) {
    throw new Error("kiwi_admin answered with an unexpected shape");
  }
  return result.data;
}

export async function token(io: Io, args: readonly string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    origin: { type: "string" },
    "client-id": { type: "string" },
    platform: { type: "string" },
    config: { type: "string" },
    "env-file": { type: "string" },
    agent: { type: "string" },
    scopes: { type: "string" },
    days: { type: "string" },
    client: { type: "string" },
    owner: { type: "string" },
    json: { type: "boolean", default: false },
  });
  const [action, ...rest] = positionals;
  let request: Record<string, unknown>;
  // The scopes a new token holds: an admin hands on only what its own sign-in holds.
  let handOn: readonly string[] = [];
  switch (action) {
    case "create": {
      if (values.agent === undefined || values.days === undefined || rest.length > 0) {
        throw new UsageError("usage: kiwi token create --agent <id> --scopes <a,b> --days <n>");
      }
      const days = positiveInteger(values.days, "--days", 0);
      if (days > 365) throw new UsageError("--days is at most 365");
      handOn = scopesOf(values.scopes);
      request = {
        action: "issue_token",
        agent: values.agent,
        scopes: handOn,
        expires_in_days: days,
        ...(values.client === undefined ? {} : { client: values.client }),
      };
      break;
    }
    case "list":
      if (rest.length > 0) throw new UsageError("usage: kiwi token list [--owner <id>]");
      request = {
        action: "list_tokens",
        ...(values.owner === undefined ? {} : { owner: values.owner }),
      };
      break;
    case "revoke": {
      const [id, ...extra] = rest;
      if (id === undefined || extra.length > 0 || !/^[0-9a-f]{24}$/.test(id)) {
        throw new UsageError("usage: kiwi token revoke <id> (the id kiwi token list shows)");
      }
      request = { action: "revoke_token", id };
      break;
    }
    default:
      throw new UsageError("usage: kiwi token create|list|revoke");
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
  const answer = await callAdmin(io, origin, credential, request);

  if (action === "create") {
    const issued = parsed(issuedSchema, answer);
    io.out(issued.token);
    io.err(
      `Issued token ${issued.id} for ${issued.owner} (${issued.scopes.join(" ")}), expiring ${issued.expires_at}. It is shown once.`,
    );
  } else if (action === "list") {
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
            entry.revoked ? "revoked" : "active",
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
