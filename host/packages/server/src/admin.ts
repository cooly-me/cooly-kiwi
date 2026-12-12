import { ConnectForgeCredentials } from "@kiwi/connect-client";
import { mintToken, type JsonValue, type TokenKind, type TokenRecord } from "@kiwi/ports";
import { ToolRefusal, type CallContext, type CallOutcome } from "./mcp/calls.js";
import type { AdminArgs, TokenArgs } from "./mcp/schemas.js";
import { clientStamp } from "./identity/caller.js";
import { SCOPES, isScope, within } from "./identity/scopes.js";
import { resourceOf } from "./config.js";
import { CURSOR_SECRET } from "./query/cursors.js";
import { LIFETIMES } from "./settings.js";
import { pauseSubject } from "./telemetry/webhooks.js";
import { GAPS_PAGE, gapsPage } from "./gaps.js";
import type { CallScope } from "./orchestration.js";

const DAY_MS = 86_400_000;
/**
 * The longest a personal token lives. An agent's lives at most `[tokens] agent_max_days`
 * (`LIFETIMES.agentTokenDays` by default).
 */
export const PERSONAL_TOKEN_MAX_DAYS = 90;
/** A telemetry pause expires on its own. */
export const PAUSE_MS = DAY_MS;

function tokenView(record: TokenRecord): JsonValue {
  return {
    id: record.id,
    owner: record.owner,
    kind: record.kind,
    scopes: [...record.scopes],
    created_at: new Date(record.createdAt).toISOString(),
    expires_at: new Date(record.expiresAt).toISOString(),
    last_used_at: record.lastUsedAt === null ? null : new Date(record.lastUsedAt).toISOString(),
    revoked: record.revokedAt !== null,
  };
}

/**
 * Mints a token stamped with `client` (a listed client's id, or `null` for none), living
 * `days` days but never past `until`.
 */
async function issue(
  context: CallContext,
  owner: string,
  kind: TokenKind,
  scopes: readonly string[],
  days: number,
  client: string | null,
  until: number | null,
): Promise<CallOutcome> {
  const { runtime } = context;
  const now = runtime.deps.clock.now();
  const expiresAt = now + days * DAY_MS;
  // A minute's slack: the limit was read when the request was resolved, a moment earlier.
  if (until !== null && expiresAt > until + 60_000) {
    const most = Math.floor((until - now) / DAY_MS);
    throw new ToolRefusal(
      "expiry_too_long",
      most < 1
        ? "The credential you call with expires within a day; it cannot issue a token."
        : `A token cannot outlive the credential that issues it: at most ${most} days.`,
    );
  }
  const all = [
    ...new Set([...scopes, ...(client === null ? [] : [SCOPES.client(clientStamp(client))])]),
  ].sort();
  const minted = mintToken(runtime.deps.random);
  await runtime.coordinator.putToken({
    id: minted.id,
    secretHash: minted.secretHash,
    owner,
    kind,
    scopes: all,
    expiresAt,
  });
  return {
    answer: {
      id: minted.id,
      token: minted.token,
      owner,
      kind,
      client,
      scopes: all,
      expires_at: new Date(expiresAt).toISOString(),
      notice: "The token is shown once; Kiwi keeps only its hash.",
    },
  };
}

function checkScopes(
  scopes: readonly string[] | undefined,
  allowed: (scope: string) => boolean,
): string[] {
  if (scopes === undefined) {
    throw new ToolRefusal("missing_scopes", "Name the token's scopes.");
  }
  for (const scope of scopes) {
    if (!isScope(scope) || scope.startsWith("kiwi:client:")) {
      throw new ToolRefusal("invalid_scope", `${scope} is not a scope a token can hold.`);
    }
    if (!allowed(scope)) {
      throw new ToolRefusal("scope_too_broad", `${scope} is beyond what you may hand on.`);
    }
  }
  return [...scopes];
}

async function revoke(
  context: CallContext,
  id: string,
  owner: string | null,
): Promise<CallOutcome> {
  const coordinator = context.runtime.coordinator;
  if (owner !== null && !(await coordinator.listTokens(owner)).some((token) => token.id === id)) {
    throw new ToolRefusal("unknown_token", "You hold no token with that id.");
  }
  if (!(await coordinator.revokeToken(id))) {
    throw new ToolRefusal("unknown_token", "No token has that id.");
  }
  await context.runtime.emit("kiwi.token.revoked", { id, by: context.caller.principal.id });
  return { answer: { revoked: id } };
}

/** `kiwi_token`: a person's own Kiwi tokens. */
export async function tokenTool(context: CallContext, args: TokenArgs): Promise<CallOutcome> {
  const { caller } = context;
  if (caller.principal.kind !== "person") {
    throw new ToolRefusal(
      "not_a_person",
      "Only a person issues personal tokens; agents get theirs from an admin.",
    );
  }
  switch (args.action) {
    case "issue": {
      if (args.expires_in_days === undefined) {
        throw new ToolRefusal(
          "missing_expiry",
          "A token must expire: give expires_in_days (1 to 90).",
        );
      }
      // A token is used from the client that issued it, so it never reads beyond that
      // client's grant; a credential that names no listed client issues nothing.
      if (caller.clientId === null) {
        throw new ToolRefusal(
          "unlisted_client",
          "Tokens are issued from a client listed in principals.yaml, which they keep.",
        );
      }
      if (args.client !== undefined && args.client !== caller.clientId) {
        throw new ToolRefusal(
          "other_client",
          "A token keeps the client that issues it; issue it from that client.",
        );
      }
      const scopes = checkScopes(args.scopes, (scope) =>
        within(scope, caller.scopes, caller.admin),
      );
      return issue(
        context,
        caller.principal.id,
        "personal",
        scopes,
        args.expires_in_days,
        caller.clientId,
        caller.issuableUntil,
      );
    }
    case "list":
      return {
        answer: {
          tokens: (await context.runtime.coordinator.listTokens(caller.principal.id)).map(
            tokenView,
          ),
        },
      };
    case "revoke":
      if (args.id === undefined) {
        throw new ToolRefusal("missing_id", "Give the id of the token to revoke.");
      }
      return revoke(context, args.id, caller.principal.id);
  }
}

/** `kiwi_admin status`: what the deployment runs and serves. */
async function status(context: CallContext): Promise<CallOutcome> {
  const { runtime, snapshot } = context;
  const settings = snapshot?.settings ?? null;
  const paused =
    settings === null || settings.telemetry.webhooks.length === 0
      ? []
      : await runtime.coordinator.denied(
          settings.telemetry.webhooks.map((hook) => pauseSubject(hook.name)),
        );
  const forge = runtime.config.forge;
  return {
    answer: {
      origin: runtime.config.origin,
      resource: resourceOf(runtime.config),
      engine: runtime.deps.components.engine.revision,
      corpus: {
        name: runtime.config.corpus,
        snapshot:
          snapshot === null
            ? null
            : {
                commit: snapshot.pointer.commit,
                manifest: snapshot.pointer.manifest,
                generation: snapshot.pointer.generation,
                published_at: new Date(snapshot.pointer.publishedAt).toISOString(),
                governance: snapshot.governance.id,
              },
      },
      forge:
        forge.kind === "none"
          ? { kind: "none" }
          : { kind: forge.kind, installation: forge.installationId },
      source:
        runtime.config.source === null
          ? { kind: "forge", repository: runtime.config.repository, branch: runtime.config.branch }
          : { kind: "local", path: runtime.config.source },
      signin: settings?.signin.provider ?? null,
      features: {
        proposals: runtime.deps.components.proposals !== null && forge.kind !== "none",
        ingest: runtime.deps.components.ingest !== null,
        builds: runtime.deps.components.signals !== null,
      },
      jobs: runtime.deps.components.jobs.definitions.map((definition) => definition.kind),
      telemetry:
        settings === null
          ? null
          : {
              archive: settings.telemetry.archive,
              record_requests: settings.telemetry.recordRequests,
              otlp:
                settings.telemetry.otlp === null
                  ? null
                  : new URL(settings.telemetry.otlp.endpoint).host,
              webhooks: settings.telemetry.webhooks.map((hook) => ({
                name: hook.name,
                host: new URL(hook.url).host,
                events: [...hook.events],
                paused: paused.includes(pauseSubject(hook.name)),
              })),
            },
    },
  };
}

async function telemetry(context: CallContext, args: AdminArgs): Promise<CallOutcome> {
  const { runtime, snapshot } = context;
  const hook = snapshot?.settings.telemetry.webhooks.find(
    (candidate) => candidate.name === args.destination,
  );
  if (hook === undefined) {
    throw new ToolRefusal(
      "unknown_destination",
      "No telemetry destination has that name in kiwi.toml.",
    );
  }
  const subject = pauseSubject(hook.name);
  switch (args.telemetry) {
    case "pause": {
      const until = runtime.deps.clock.now() + PAUSE_MS;
      await runtime.coordinator.deny(
        subject,
        until,
        args.reason ?? `paused by ${context.caller.principal.id}`,
      );
      return { answer: { paused: hook.name, until: new Date(until).toISOString() } };
    }
    case "resume":
      await runtime.coordinator.allow(subject);
      return { answer: { resumed: hook.name } };
    case "replay": {
      if (args.from_seq === undefined) {
        throw new ToolRefusal(
          "missing_seq",
          "Give from_seq, the first audit sequence number to replay.",
        );
      }
      const result = await runtime.audit.replay(
        runtime.config.corpus,
        hook.name,
        args.from_seq,
        500,
        runtime.newId(),
      );
      return {
        answer: { destination: hook.name, records: result.replayed, next_seq: result.next },
      };
    }
    case undefined:
      throw new ToolRefusal("missing_action", "Give telemetry: pause, resume or replay.");
  }
}

/** `kiwi_admin`: the deployment's administration, for admins holding `kiwi:admin`. */
export async function adminTool(
  context: CallContext,
  args: AdminArgs,
  scope: () => CallScope,
): Promise<CallOutcome> {
  const { caller, runtime } = context;
  if (!caller.admin || !caller.scopes.includes(SCOPES.admin)) {
    throw new ToolRefusal(
      "not_admin",
      "kiwi_admin needs an admin of principals.yaml with the kiwi:admin scope.",
    );
  }
  switch (args.action) {
    case "status":
      return status(context);
    case "issue_token": {
      const agent = context.snapshot?.governance.directory.principals.find(
        (entry) => entry.id === args.agent,
      );
      if (agent?.kind !== "agent") {
        throw new ToolRefusal("unknown_agent", "Name an agent (kind: agent) of principals.yaml.");
      }
      // An agent's token is bounded by the admin who issues it: at most `agent_max_days`,
      // never past the admin's own credential, within the admin's scopes, from a listed client.
      const maxDays = context.snapshot?.settings.tokens.agentMaxDays ?? LIFETIMES.agentTokenDays;
      if (args.expires_in_days === undefined) {
        throw new ToolRefusal(
          "missing_expiry",
          `A token must expire: give expires_in_days (1 to ${maxDays}).`,
        );
      }
      if (args.expires_in_days > maxDays) {
        throw new ToolRefusal(
          "expiry_too_long",
          `An agent's token lives at most ${maxDays} days ([tokens] agent_max_days).`,
        );
      }
      // The client defaults to the admin's own; either way it is one principals.yaml lists.
      const named = args.client ?? caller.clientId;
      const client =
        named === null
          ? null
          : (context.snapshot?.governance.directory.clients.find((c) => c.id === named) ?? null);
      if (client === null) {
        throw new ToolRefusal(
          "unknown_client",
          "Name the client the agent uses (client), one listed in principals.yaml.",
        );
      }
      // An agent never administers (admins are people), so its tokens never carry kiwi:admin.
      const scopes = checkScopes(
        args.scopes,
        (scope) => scope !== SCOPES.admin && within(scope, caller.scopes, caller.admin),
      );
      return issue(
        context,
        agent.id,
        "agent",
        scopes,
        args.expires_in_days,
        client.id,
        caller.issuableUntil,
      );
    }
    case "list_tokens":
      return {
        answer: {
          tokens: (await runtime.coordinator.listTokens(args.owner ?? null)).map(tokenView),
        },
      };
    case "revoke_token":
      if (args.id === undefined) {
        throw new ToolRefusal("missing_id", "Give the id of the token to revoke.");
      }
      return revoke(context, args.id, null);
    case "deny": {
      if (args.subject === undefined || args.minutes === undefined) {
        throw new ToolRefusal("missing_subject", "Give subject and minutes.");
      }
      const until = runtime.deps.clock.now() + args.minutes * 60_000;
      await runtime.coordinator.deny(
        args.subject,
        until,
        args.reason ?? `denied by ${caller.principal.id}`,
      );
      return { answer: { denied: args.subject, until: new Date(until).toISOString() } };
    }
    case "allow":
      if (args.subject === undefined) {
        throw new ToolRefusal("missing_subject", "Give subject.");
      }
      return {
        answer: {
          allowed: args.subject,
          was_denied: await runtime.coordinator.allow(args.subject),
        },
      };
    case "telemetry":
      return telemetry(context, args);
    case "register_client": {
      if (context.oauth === null) {
        throw new ToolRefusal("no_oauth", "Clients are registered over HTTP, not stdio.");
      }
      if (args.redirect_uris === undefined) {
        throw new ToolRefusal("missing_redirect_uris", "Give the client's redirect_uris.");
      }
      const client = await context.oauth.createClient({
        redirectUris: args.redirect_uris,
        tokenEndpointAuthMethod: "none",
        ...(args.client_name === undefined ? {} : { clientName: args.client_name }),
      });
      return {
        answer: {
          client_id: client.clientId,
          redirect_uris: client.redirectUris,
          next: "List the client_id under clients in principals.yaml to grant it.",
        },
      };
    }
    case "connect_audit": {
      const forge = await runtime.forge();
      if (!(forge instanceof ConnectForgeCredentials)) {
        throw new ToolRefusal("no_connect", "This deployment does not use Kiwi Connect.");
      }
      const page = await forge.audit({
        ...(args.after === undefined ? {} : { after: args.after }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      });
      return { answer: page as unknown as JsonValue };
    }
    case "gaps":
      return gapsPage(context, scope(), args.after ?? 0, args.limit ?? GAPS_PAGE);
    case "rotate_cursor_key": {
      // A deployment that sets its own cursor secret seals with it alone: rotating the
      // generated key would change nothing, so the operator replaces the secret instead.
      if ((await runtime.deps.secrets.get(CURSOR_SECRET)) !== null) {
        throw new ToolRefusal(
          "cursor_secret_set",
          `This deployment seals cursors with its own ${CURSOR_SECRET} secret, which rotate_cursor_key cannot change: the operator rotates it by giving the secret a new value.`,
        );
      }
      // The previous key still opens the cursors it sealed for a day, then they stop.
      await runtime.coordinator.rotateSecret("cursor", CURSOR_KEY_KEPT_MS);
      runtime.cursors.forget();
      await runtime.emit("kiwi.cursor_key.rotated", { by: context.caller.principal.id });
      return {
        answer: {
          rotated: true,
          previous_opens_until: new Date(
            runtime.deps.clock.now() + CURSOR_KEY_KEPT_MS,
          ).toISOString(),
        },
      };
    }
  }
}

/** How long a rotated cursor key still opens the cursors it sealed. */
export const CURSOR_KEY_KEPT_MS = 86_400_000;
