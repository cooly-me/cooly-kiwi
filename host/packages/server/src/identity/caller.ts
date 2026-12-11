import {
  DYNAMIC_CLIENT,
  UNIDENTIFIED_CLIENT,
  type Channel,
  type Directory,
  type DirectoryPrincipal,
} from "@kiwi/engine";
import type { CorpusClient } from "@kiwi/ports";
import { z } from "zod";
import { tokenClient } from "./scopes.js";

/**
 * The props an OAuth grant carries (set at sign-in, encrypted by the OAuth library): the
 * upstream identity, never a role. Rights are decided again from the current governance on
 * every request.
 */
export const grantPropsSchema = z.object({
  v: z.literal(1),
  kind: z.literal("person"),
  provider: z.enum(["github", "oidc"]),
  /** GitHub's numeric user id, or the OIDC subject. */
  subject: z.string().min(1),
  /** A verified e-mail address, lower case, or `null`. */
  email: z.string().nullable(),
  /** The principal matched at sign-in, for the audit trail. */
  principal: z.string(),
});

export type GrantProps = z.infer<typeof grantPropsSchema>;

/** The props a Kiwi token resolves to (never stored: built on each request). */
export const tokenPropsSchema = z.object({
  v: z.literal(1),
  kind: z.literal("token"),
  token: z.string().regex(/^[0-9a-f]{24}$/),
  tokenKind: z.enum(["personal", "agent"]),
  principal: z.string(),
  scopes: z.array(z.string()),
});

export type TokenProps = z.infer<typeof tokenPropsSchema>;

/** Who signed in upstream, as a sign-in provider verified it. */
export interface UpstreamIdentity {
  readonly provider: "github" | "oidc";
  readonly subject: string;
  /** Verified e-mail addresses only; `null` when the provider vouched for none. */
  readonly email: string | null;
}

/** The caller of one request: a principal of the current governance, and its credential. */
export interface Caller {
  readonly principal: DirectoryPrincipal;
  /** The credential's id in the audit: `oauth:<client>` or `token:<id>`. */
  readonly credential: string;
  /** The client as the engine governs it. */
  readonly client: string;
  /** The OAuth client id, when the credential has one. */
  readonly clientId: string | null;
  readonly channel: Channel;
  readonly scopes: readonly string[];
  /** Listed in `admins` (and a person). */
  readonly admin: boolean;
  /** A Kiwi token's id, when the credential is one. */
  readonly token: string | null;
}

export type CallerRefusal =
  "unknown_principal" | "not_allowed_to_sign_in" | "orphaned_agent" | "denied" | "bad_credential";

export class CallerRefused extends Error {
  override readonly name = "CallerRefused";

  constructor(readonly reason: CallerRefusal) {
    super(`the caller is refused (${reason})`);
  }
}

/**
 * The person an upstream identity is: matched by GitHub's numeric id, or by a verified
 * e-mail address; only a person with `sso: true` signs in. `null` for anyone else.
 */
export function personOf(
  directory: Directory,
  identity: UpstreamIdentity,
): DirectoryPrincipal | null {
  const people = directory.principals.filter((entry) => entry.kind === "person" && entry.sso);
  if (identity.provider === "github") {
    const id = Number(identity.subject);
    const byId = people.find((entry) => entry.github !== null && entry.github === id);
    if (byId !== undefined) {
      return byId;
    }
  }
  const email = identity.email?.toLowerCase() ?? null;
  return email === null ? null : (people.find((entry) => entry.emails.includes(email)) ?? null);
}

/** Whether a client id is a Client ID Metadata Document URL. */
function isCimd(clientId: string): boolean {
  return /^https:\/\/[^/]+\/./.test(clientId);
}

/**
 * The client as governance names it: a listed id or CIMD URL as itself (the engine applies
 * its grant, or `default_client` to a CIMD URL not listed); any other OAuth client was
 * registered dynamically (or pre-registered without being listed) and gets the explicit
 * `dynamic` grant. `client_name` is never an identity.
 */
export function governedClient(directory: Directory, clientId: string): string {
  if (directory.clients.some((client) => client.id === clientId) || isCimd(clientId)) {
    return clientId;
  }
  return DYNAMIC_CLIENT;
}

function deniedSubjects(caller: Omit<Caller, "admin">): string[] {
  return [
    `principal:${caller.principal.id}`,
    `client:${caller.client}`,
    ...(caller.clientId === null ? [] : [`client:${caller.clientId}`]),
    ...(caller.token === null ? [] : [`token:${caller.token}`]),
  ];
}

/**
 * Resolves the caller of a request from its credential's props, against the current
 * directory and the deny-list. Throws {@link CallerRefused}.
 */
export async function resolveCaller(
  props: unknown,
  auth: { readonly scopes: readonly string[]; readonly clientId: string | null },
  directory: Directory,
  coordinator: CorpusClient,
): Promise<Caller> {
  const grant = grantPropsSchema.safeParse(props);
  const token = tokenPropsSchema.safeParse(props);
  let resolved: Omit<Caller, "admin">;
  if (grant.success) {
    const person = personOf(directory, grant.data);
    if (person === null) {
      throw new CallerRefused("not_allowed_to_sign_in");
    }
    const clientId = auth.clientId ?? UNIDENTIFIED_CLIENT;
    resolved = {
      principal: person,
      credential: `oauth:${clientId}`,
      client: governedClient(directory, clientId),
      clientId: auth.clientId,
      channel: "oauth",
      scopes: auth.scopes,
      token: null,
    };
  } else if (token.success) {
    const principal = directory.principals.find((entry) => entry.id === token.data.principal);
    if (principal === undefined) {
      throw new CallerRefused("unknown_principal");
    }
    if (principal.kind === "agent") {
      const owner = directory.principals.find((entry) => entry.id === principal.owner);
      if (owner?.kind !== "person" || token.data.tokenKind !== "agent") {
        throw new CallerRefused("orphaned_agent");
      }
    } else if (token.data.tokenKind !== "personal") {
      throw new CallerRefused("bad_credential");
    }
    const client = tokenClient(token.data.scopes);
    resolved = {
      principal,
      credential: `token:${token.data.token}`,
      client: client === null ? UNIDENTIFIED_CLIENT : client,
      clientId: client,
      channel: "token",
      scopes: token.data.scopes,
      token: token.data.token,
    };
  } else {
    throw new CallerRefused("bad_credential");
  }
  if ((await coordinator.denied(deniedSubjects(resolved))).length > 0) {
    throw new CallerRefused("denied");
  }
  return {
    ...resolved,
    admin: resolved.principal.kind === "person" && directory.admins.includes(resolved.principal.id),
  };
}

/** The caller of a local stdio server: a principal the operator names, with every scope. */
export function stdioCaller(directory: Directory, principalId: string, client: string): Caller {
  const principal = directory.principals.find((entry) => entry.id === principalId);
  if (principal === undefined) {
    throw new CallerRefused("unknown_principal");
  }
  const admin = principal.kind === "person" && directory.admins.includes(principal.id);
  return {
    principal,
    credential: "stdio",
    client: directory.clients.some((entry) => entry.id === client) ? client : UNIDENTIFIED_CLIENT,
    clientId: client,
    channel: "stdio",
    scopes: ["kiwi:read", "kiwi:propose", ...(admin ? ["kiwi:admin"] : [])],
    admin,
    token: null,
  };
}
