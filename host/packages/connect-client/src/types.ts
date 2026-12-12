import { z } from "zod";

/** The repository permissions installation tokens carry at most; no token ever exceeds them. */
export const KIWI_TOKEN_PERMISSIONS = Object.freeze({
  contents: "write",
  pull_requests: "write",
  checks: "write",
  metadata: "read",
} as const satisfies Record<string, PermissionLevel>);

/**
 * Every permission the Kiwi GitHub App is created with: the token permissions, the
 * organisation permission `members: read` (Connect checks that a registrant owns the
 * installation's organisation with the person's own token, which GitHub allows only to
 * Apps holding it) and the account permission `email_addresses: read` (sign-in).
 */
export const KIWI_APP_PERMISSIONS = Object.freeze({
  ...KIWI_TOKEN_PERMISSIONS,
  members: "read",
  email_addresses: "read",
} as const satisfies Record<string, PermissionLevel>);

export type PermissionLevel = "read" | "write";
export type PermissionName = keyof typeof KIWI_TOKEN_PERMISSIONS;

export const permissionsSchema = z
  .object({
    contents: z.enum(["read", "write"]),
    pull_requests: z.enum(["read", "write"]),
    checks: z.enum(["read", "write"]),
    metadata: z.literal("read"),
  })
  .partial()
  .strict();

export type Permissions = z.infer<typeof permissionsSchema>;

/** A repository name as GitHub's token API takes it: the name without its owner. */
export const repositoryNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/);

export const tokenRequestSchema = z
  .object({
    repositories: z.array(repositoryNameSchema).min(1).max(500).optional(),
    permissions: permissionsSchema.optional(),
  })
  .strict();

/** What a deployment may ask of an installation token; omitted means everything allowed. */
export type TokenRequest = z.infer<typeof tokenRequestSchema>;

export interface RepositoryRef {
  id: number;
  /** `owner/name`. */
  name: string;
}

export interface InstallationToken {
  token: string;
  /** ISO 8601. */
  expiresAt: string;
  permissions: Record<string, string>;
  /** The repositories the token is limited to, or `all` for the installation's whole selection. */
  repositories: RepositoryRef[] | "all";
}

export const SIGNAL_KINDS = Object.freeze([
  "push",
  "pull_request",
  "installation",
  "installation_repositories",
] as const);
export type SignalKind = (typeof SIGNAL_KINDS)[number];

const repositoryRefSchema = z.object({ id: z.number().int(), name: z.string() }).strict();

export const forgeSignalSchema = z
  .object({
    delivery: z.string().min(1).max(100),
    kind: z.enum(SIGNAL_KINDS),
    action: z.string().nullable(),
    installationId: z.number().int().positive(),
    repository: repositoryRefSchema.nullable(),
    ref: z.string().nullable(),
    sha: z.string().nullable(),
    before: z.string().nullable(),
    forced: z.boolean().nullable(),
    pullRequest: z.number().int().nullable(),
    baseRef: z.string().nullable(),
    merged: z.boolean().nullable(),
    repositoriesAdded: z.array(repositoryRefSchema),
    repositoriesRemoved: z.array(repositoryRefSchema),
  })
  .strict();

/**
 * The minimal signal a deployment receives for a forge event: which repository moved and
 * where, never content, commit messages or authors.
 */
export type ForgeSignal = z.infer<typeof forgeSignalSchema>;

export interface VerifiedIdentity {
  /** GitHub's numeric user id: the stable key principals are matched by. */
  githubId: number;
  login: string;
  /** The account's verified primary email. */
  email: string;
}

/** What a deployment keeps between sending a person to sign in and their return. */
export interface SignInSession {
  state: string;
  verifier: string;
  redirectUri: string;
}

export interface SignInStart {
  url: string;
  session: SignInSession;
}

/**
 * What a caller may fix for a sign-in instead of letting `beginSignIn` draw it: a deployment
 * whose OAuth library already holds a random, browser-bound `state` passes that one, with a
 * PKCE verifier it keeps beside it. Both are base64url: `state` 16 to 128 characters,
 * `verifier` 43 to 128.
 */
export interface SignInOptions {
  state?: string;
  verifier?: string;
}

/**
 * Records single-use ids (signal deliveries, assertion ids) until they expire. `claim`
 * answers `true` the first time it sees an id and `false` after.
 */
export interface ReplayGuard {
  claim(id: string, expiresAtSeconds: number): Promise<boolean>;
}

/**
 * The `ForgeCredentials` port (docs/design.md, "Ports and adapters"): short-lived installation tokens,
 * verified forge signals and sign-in through GitHub. Kiwi Connect and a deployment's own
 * GitHub App both implement it.
 */
export interface ForgeCredentials {
  readonly kind: "connect" | "github-app";
  installationToken(request?: TokenRequest): Promise<InstallationToken>;
  /**
   * Verifies an incoming signal request; `null` for a verified event Kiwi does not use. The
   * delivery is marked received (later ones fail with `replay`) only after `start` resolves:
   * a delivery whose work could not be started is accepted again when it is redelivered, so
   * `start` must be idempotent per delivery.
   */
  verifySignal(request: Request, start?: SignalStart): Promise<ForgeSignal | null>;
  beginSignIn(redirectUri: string, options?: SignInOptions): Promise<SignInStart>;
  completeSignIn(callbackUrl: string | URL, session: SignInSession): Promise<VerifiedIdentity>;
}

/** Durably starts the work a verified signal asks for (enqueues its jobs). */
export type SignalStart = (signal: ForgeSignal) => Promise<void>;

export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
}

export const systemClock: Clock = Object.freeze({ now: () => Date.now() });
