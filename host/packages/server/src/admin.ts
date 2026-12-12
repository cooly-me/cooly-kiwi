import { ConnectForgeCredentials } from "@kiwi/connect-client";
import {
  isUnknownCoordinatorOperation,
  mintToken,
  type JsonValue,
  type TokenKind,
  type TokenRecord,
  type TokenReuse,
  type TokenRotation,
} from "@kiwi/ports";
import { ToolRefusal, type CallContext, type CallOutcome } from "./mcp/calls.js";
import type { AdminArgs, TokenArgs } from "./mcp/schemas.js";
import { clientStamp, isAdmin, type Caller } from "./identity/caller.js";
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
/**
 * Agent tokens' rotation: a rotated token keeps working for a day, so whatever still holds it
 * in flight finishes, and a token a rotation made rotates again a day after at the earliest,
 * so a family rotates at most once a day.
 */
export const ROTATION = Object.freeze({ overlapMs: DAY_MS, intervalMs: DAY_MS });

function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function tokenView(record: TokenRecord): JsonValue {
  return {
    id: record.id,
    owner: record.owner,
    kind: record.kind,
    scopes: [...record.scopes],
    issuer: record.issuer ?? null,
    issued_via: record.issuedVia ?? null,
    created_at: new Date(record.createdAt).toISOString(),
    expires_at: new Date(record.expiresAt).toISOString(),
    last_used_at: iso(record.lastUsedAt),
    revoked: record.revokedAt !== null,
    rotated_at: iso(record.rotatedAt),
    replaced_by: record.successor ?? null,
  };
}

/** The credential a caller issues through, as the audit names it; `null` when unknown. */
function issuingCredential(caller: Caller): string | null {
  return caller.credential === "grant:unknown" ? null : caller.credential;
}

/**
 * Mints a token stamped with `client` (a listed client's id, or `null` for none), living
 * `days` days but never past `until`. An agent's token records the caller as its issuer,
 * which is what lets it outlive the caller's credential; `unrecorded` is the bound it keeps
 * instead where the coordinator does not record issuers yet (an older object while a
 * deployment switches over), so nothing escapes both.
 */
async function issue(
  context: CallContext,
  owner: string,
  kind: TokenKind,
  scopes: readonly string[],
  days: number,
  client: string | null,
  until: number | null,
  unrecorded: number | null = null,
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
  const issuer = kind === "agent" ? context.caller.principal.id : null;
  await runtime.coordinator.putToken({
    id: minted.id,
    secretHash: minted.secretHash,
    owner,
    kind,
    scopes: all,
    expiresAt,
    ...(issuer === null ? {} : { issuer, issuedVia: issuingCredential(context.caller) }),
  });
  if (issuer !== null && unrecorded !== null && expiresAt > unrecorded + 60_000) {
    // An older coordinator answers a token without the `issuer` field at all.
    const stored = (await runtime.coordinator.listTokens(owner)).find((t) => t.id === minted.id);
    if (stored !== undefined && !("issuer" in stored)) {
      await runtime.coordinator.revokeToken(minted.id);
      return issue(context, owner, kind, scopes, days, client, unrecorded);
    }
  }
  return {
    answer: {
      id: minted.id,
      token: minted.token,
      owner,
      kind,
      client,
      scopes: all,
      ...(issuer === null ? {} : { issuer }),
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

/**
 * `kiwi_token rotate`: an agent's token replaced by a new one for the same agent, client and
 * scopes, living `[tokens] agent_max_days` from now, with no person involved. The issuer the
 * presented token answers to stays the new one's; a token issued before issuers were
 * recorded takes its agent's owner, while that person is an admin. The presented token keeps
 * working for {@link ROTATION}'s overlap, is refused as retired after it, and never rotates
 * again: rotated again once its successor is in use, it revokes its whole family as a
 * suspected theft.
 */
async function rotate(context: CallContext): Promise<CallOutcome> {
  const { caller, runtime } = context;
  if (caller.principal.kind !== "agent" || caller.token === null) {
    throw new ToolRefusal(
      "not_an_agent_token",
      "Only an agent's Kiwi token rotates; a person issues a new token instead.",
    );
  }
  const directory = context.snapshot?.governance.directory ?? null;
  const owner = caller.principal.owner;
  // The person answerable for the agent stands as the issuer of a token that records none.
  const adopted =
    caller.issuer === null && owner !== null && directory !== null && isAdmin(directory, owner)
      ? owner
      : null;
  const days = context.snapshot?.settings.tokens.agentMaxDays ?? LIFETIMES.agentTokenDays;
  const minted = mintToken(runtime.deps.random);
  let rotation: TokenRotation;
  try {
    rotation = await runtime.coordinator.rotateToken({
      id: caller.token,
      successor: {
        id: minted.id,
        secretHash: minted.secretHash,
        expiresAt: runtime.deps.clock.now() + days * DAY_MS,
      },
      issuer: adopted,
      ...ROTATION,
    });
  } catch (error) {
    if (isUnknownCoordinatorOperation(error)) {
      throw new ToolRefusal(
        "rotation_unavailable",
        "Rotation is not available while the deployment switches to a new release; try again later.",
      );
    }
    throw error;
  }
  switch (rotation.outcome) {
    case "rotated": {
      const { token, replaced } = rotation;
      await runtime.emit("kiwi.token.rotated", {
        id: token.id,
        replaces: replaced.id,
        superseded: rotation.superseded ?? null,
        owner: token.owner,
        issuer: token.issuer ?? null,
        adopted_issuer: caller.issuer === null,
        family: token.family ?? token.id,
        expires_at: new Date(token.expiresAt).toISOString(),
      });
      return {
        answer: {
          id: token.id,
          token: minted.token,
          owner: token.owner,
          kind: token.kind,
          client: caller.clientId,
          scopes: [...token.scopes],
          issuer: token.issuer ?? null,
          expires_at: new Date(token.expiresAt).toISOString(),
          replaces: replaced.id,
          replaced_works_until: new Date(replaced.expiresAt).toISOString(),
          notice:
            "The token is shown once; Kiwi keeps only its hash. Use it from now on: the token it replaces stops at replaced_works_until, and presenting that one to rotate again revokes both.",
        },
      };
    }
    case "reused":
      await auditReuse(context.runtime, "kiwi.token.reused", rotation.reuse);
      throw new ToolRefusal(
        "token_reused",
        "This token was rotated already and its successor is in use: it and every token rotated from it are revoked as a suspected theft. An admin issues a new one.",
      );
    case "too_soon":
      throw new ToolRefusal(
        "rotated_recently",
        `A token a rotation made rotates again a day later at the earliest: from ${new Date(rotation.rotatesAt).toISOString()}.`,
      );
    case "refused":
      throw rotation.reason === "no_issuer"
        ? new ToolRefusal(
            "no_issuer",
            "This token records no issuer, and its agent's owner is no admin to answer for it: an admin issues a new one.",
          )
        : new ToolRefusal("not_rotatable", "This token cannot rotate: it has stopped.");
  }
}

/**
 * Audits a suspected theft of an agent token: a rotated token rotated again once its chain
 * went on (`kiwi.token.reused`), or a superseded token presented
 * (`kiwi.token.superseded_presented`). Its family is revoked already.
 */
export async function auditReuse(
  runtime: CallContext["runtime"],
  type: "kiwi.token.reused" | "kiwi.token.superseded_presented",
  reuse: TokenReuse,
): Promise<void> {
  await runtime.emit(type, {
    token: reuse.token,
    owner: reuse.owner,
    family: reuse.family,
    revoked: [...reuse.revoked],
    suspected: "theft",
    severity: "error",
  });
}

/**
 * A retired token (rotated, its overlap over) presented to rotate: it no longer
 * authenticates, but a rotation is where a second holder shows, so it is still judged. Once
 * a later token of its chain has been used, the family is revoked and audited; resolves
 * whether it was.
 */
export async function rotateRetired(
  runtime: CallContext["runtime"],
  token: string,
): Promise<boolean> {
  const minted = mintToken(runtime.deps.random);
  const rotation = await runtime.coordinator.rotateToken({
    id: token,
    successor: {
      id: minted.id,
      secretHash: minted.secretHash,
      expiresAt: runtime.deps.clock.now() + DAY_MS,
    },
    issuer: null,
    ...ROTATION,
  });
  if (rotation.outcome !== "reused") {
    return false;
  }
  await auditReuse(runtime, "kiwi.token.reused", rotation.reuse);
  return true;
}

/** `kiwi_token`: a person's own Kiwi tokens, and an agent's token rotating itself. */
export async function tokenTool(context: CallContext, args: TokenArgs): Promise<CallOutcome> {
  const { caller } = context;
  if (args.action === "rotate") {
    return rotate(context);
  }
  if (caller.principal.kind !== "person") {
    throw new ToolRefusal(
      "not_a_person",
      "Only a person issues personal tokens; an agent rotates its own (rotate) and gets a new one from an admin.",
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
      // within the admin's scopes, from a listed client. It is not bounded by the admin's
      // own credential: it records the admin as its issuer and stops, on its next use, once
      // that person is no longer an admin, or the credential it was issued through is denied.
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
        null,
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
