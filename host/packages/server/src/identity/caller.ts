import {
  UNIDENTIFIED_CLIENT,
  type Channel,
  type ClientGrant,
  type Directory,
  type DirectoryPrincipal,
} from "@kiwi/engine";
import { sha256Hex, type CorpusClient } from "@kiwi/ports";
import { z } from "zod";
import { SCOPES, tokenClient } from "./scopes.js";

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
  /**
   * When the person signed in (ms since the epoch). The grant ends `[signin] grant_days`
   * after it however often it is refreshed, and nothing it issues outlives that end.
   */
  signedInAt: z.number().int().nonnegative(),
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
  /** When the token expires (ms since the epoch). */
  expiresAt: z.number(),
  /** An agent token's issuer, an admin it answers to on every use; `null` when none is recorded. */
  issuer: z.string().nullable(),
  /** The credential the issuer issued it through, as the audit names it, or `null`. */
  issuedVia: z.string().nullable(),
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
  /** The admin an agent's token answers to, when it records one. */
  readonly issuer: string | null;
  /**
   * The latest a credential this caller issues may live to (ms): the issuing token's
   * expiry, or the end of the OAuth grant's policy; `null` sets no limit beyond the
   * token kind's own.
   */
  readonly issuableUntil: number | null;
}

export type CallerRefusal =
  | "unknown_principal"
  | "not_allowed_to_sign_in"
  | "orphaned_agent"
  | "issuer_not_admin"
  | "denied"
  | "unlisted_client"
  | "bad_credential";

export class CallerRefused extends Error {
  override readonly name = "CallerRefused";

  constructor(readonly reason: CallerRefusal) {
    super(`the caller is refused (${reason})`);
  }
}

/**
 * The person an upstream identity is: matched by GitHub's numeric id, or by a verified
 * e-mail address; only a person with `sso: true` signs in. A GitHub identity falls back to
 * the e-mail only for entries without a `github` id, so another GitHub account holding the
 * same verified address never signs in as someone whose id is known. `null` for anyone else.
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
  const candidates =
    identity.provider === "github" ? people.filter((entry) => entry.github === null) : people;
  return email === null ? null : (candidates.find((entry) => entry.emails.includes(email)) ?? null);
}

/**
 * The listed client of an OAuth client id (a pre-registered id or a CIMD URL), or `null`.
 * Only listed clients authorize: there is no dynamic registration, and consent is never
 * asked, so the list in principals.yaml is what stands between a person and a client
 * that would act for them. `client_name` is never an identity.
 */
export function listedClient(directory: Directory, clientId: string): ClientGrant | null {
  return directory.clients.find((client) => client.id === clientId) ?? null;
}

/** Whether a redirect URI is a loopback one (RFC 8252): http to 127.0.0.0/8, `::1` or `localhost`. */
export function isLoopbackRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return (
    url.protocol === "http:" &&
    (host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host))
  );
}

/**
 * Whether an authorization would hand `kiwi:admin` to a redirect that leaves the admin's own
 * machine. An admin-capable client is listed by a metadata document someone else serves, and
 * that someone could add a redirect of their own to it; the admin scope therefore travels only
 * to a loopback redirect (a native client such as Claude Code or the Kiwi CLI). The same
 * client still signs in elsewhere without it.
 */
export function adminRedirectRefused(
  client: ClientGrant,
  scopes: readonly string[],
  redirectUri: string,
): boolean {
  return client.admin === true && scopes.includes(SCOPES.admin) && !isLoopbackRedirect(redirectUri);
}

/** The short, scope-safe name of a client a Kiwi token is stamped with (`kiwi:client:<it>`). */
export function clientStamp(clientId: string): string {
  return sha256Hex(clientId).slice(0, 32);
}

/** Whether a principal may administer through a client: an admin person, an `admin` client. */
export function mayAdminister(
  directory: Directory,
  principal: DirectoryPrincipal,
  client: string,
): boolean {
  return (
    principal.kind === "person" &&
    directory.admins.includes(principal.id) &&
    listedClient(directory, client)?.admin === true
  );
}

/**
 * The deny-list subjects an agent token answers to beside its own: its issuer
 * (`principal:<issuer>`) and the credential it was issued through, a grant
 * (`credential:<id>`) or a token (`token:<id>` and `credential:<id>`, so revoking the
 * admin's token that issued it stops it too). Denying any of them stops the agent token.
 */
export function issuingSubjects(issuer: string | null, issuedVia: string | null): string[] {
  const match = /^(grant|token):(.+)$/.exec(issuedVia ?? "");
  const kind = match?.[1];
  const id = match?.[2];
  return [
    ...(issuer === null ? [] : [`principal:${issuer}`]),
    ...(id === undefined ? [] : [`credential:${id}`]),
    ...(kind === "token" && id !== undefined ? [`token:${id}`] : []),
  ];
}

function deniedSubjects(
  caller: Omit<Caller, "admin">,
  grant: string | null,
  issuedVia: string | null,
): string[] {
  return [
    ...new Set([
      `principal:${caller.principal.id}`,
      `client:${caller.client}`,
      ...(grant === null ? [] : [`credential:${grant}`]),
      ...(caller.token === null ? [] : [`token:${caller.token}`, `credential:${caller.token}`]),
      ...issuingSubjects(caller.issuer, issuedVia),
    ]),
  ];
}

/**
 * Whether `id` is an admin of the directory: a person it lists, named in `admins`. An agent
 * token answers to its issuer on every use, so it stops once that person no longer is one.
 */
export function isAdmin(directory: Directory, id: string): boolean {
  return (
    directory.admins.includes(id) &&
    directory.principals.some((entry) => entry.id === id && entry.kind === "person")
  );
}

/** The deny-list subjects of an OAuth grant: its person, its client and the grant itself. */
export function grantSubjects(principal: string, clientId: string, grantId: string): string[] {
  return [`principal:${principal}`, `client:${clientId}`, `credential:${grantId}`];
}

/**
 * Resolves the caller of a request from its credential's props, against the current
 * directory and the deny-list. Throws {@link CallerRefused}.
 */
export async function resolveCaller(
  props: unknown,
  auth: {
    readonly scopes: readonly string[];
    readonly clientId: string | null;
    /** The OAuth grant's id, when the credential is an OAuth token. */
    readonly grantId: string | null;
    /** When the OAuth grant's lifetime ends at the latest (ms), for what it may issue. */
    readonly grantEndsAt: number | null;
  },
  directory: Directory,
  coordinator: Pick<CorpusClient, "denied">,
): Promise<Caller> {
  const grant = grantPropsSchema.safeParse(props);
  const token = tokenPropsSchema.safeParse(props);
  let resolved: Omit<Caller, "admin">;
  let issuedVia: string | null = null;
  if (grant.success) {
    const person = personOf(directory, grant.data);
    if (person === null) {
      throw new CallerRefused("not_allowed_to_sign_in");
    }
    const client = auth.clientId === null ? null : listedClient(directory, auth.clientId);
    if (client === null) {
      throw new CallerRefused("unlisted_client");
    }
    resolved = {
      principal: person,
      credential: `grant:${auth.grantId ?? "unknown"}`,
      client: client.id,
      clientId: client.id,
      channel: "oauth",
      scopes: auth.scopes,
      token: null,
      issuer: null,
      issuableUntil: auth.grantEndsAt,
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
      // An agent's token answers to the admin who issued it. One that records no issuer was
      // issued under the earlier rule, which made it independent of its issuer: it keeps
      // that rule until it expires, and its rotation records an issuer.
      if (token.data.issuer !== null && !isAdmin(directory, token.data.issuer)) {
        throw new CallerRefused("issuer_not_admin");
      }
      issuedVia = token.data.issuedVia;
    } else if (token.data.tokenKind !== "personal") {
      throw new CallerRefused("bad_credential");
    } else if (!principal.sso) {
      // A person's token stands for their sign-in: it stops when they may no longer sign in.
      throw new CallerRefused("not_allowed_to_sign_in");
    }
    const stamp = tokenClient(token.data.scopes);
    const client =
      stamp === null
        ? null
        : (directory.clients.find((entry) => clientStamp(entry.id) === stamp) ?? undefined);
    if (client === undefined) {
      throw new CallerRefused("unlisted_client");
    }
    resolved = {
      principal,
      credential: `token:${token.data.token}`,
      client: client === null ? UNIDENTIFIED_CLIENT : client.id,
      clientId: client === null ? null : client.id,
      channel: "token",
      scopes: token.data.scopes,
      token: token.data.token,
      issuer: token.data.tokenKind === "agent" ? token.data.issuer : null,
      issuableUntil: token.data.expiresAt,
    };
  } else {
    throw new CallerRefused("bad_credential");
  }
  if ((await coordinator.denied(deniedSubjects(resolved, auth.grantId, issuedVia))).length > 0) {
    throw new CallerRefused("denied");
  }
  return { ...resolved, admin: mayAdminister(directory, resolved.principal, resolved.client) };
}

/**
 * The caller of a local stdio server: a principal the operator names, through a client
 * the operator names (governed as unidentified unless it is listed).
 */
export function stdioCaller(directory: Directory, principalId: string, client: string): Caller {
  const principal = directory.principals.find((entry) => entry.id === principalId);
  if (principal === undefined) {
    throw new CallerRefused("unknown_principal");
  }
  const listed = listedClient(directory, client);
  const governed = listed === null ? UNIDENTIFIED_CLIENT : listed.id;
  const admin = mayAdminister(directory, principal, governed);
  return {
    principal,
    credential: "stdio",
    client: governed,
    clientId: listed === null ? null : listed.id,
    channel: "stdio",
    scopes: ["kiwi:read", "kiwi:propose", ...(admin ? ["kiwi:admin"] : [])],
    admin,
    token: null,
    issuer: null,
    issuableUntil: null,
  };
}
