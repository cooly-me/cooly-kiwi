/**
 * Scopes of OAuth grants and Kiwi tokens. `kiwi:read` reads whatever the principal and the
 * client may; `kiwi:label:<l>` narrows reading to those labels; `kiwi:propose` opens
 * proposals; `kiwi:ingest:<corpus>` writes records; `kiwi:admin` administers (admins only).
 * `kiwi:client:<id>` names the client a Kiwi token is used from.
 */
export const SCOPES = Object.freeze({
  read: "kiwi:read",
  propose: "kiwi:propose",
  admin: "kiwi:admin",
  label: (label: string): string => `kiwi:label:${label}`,
  ingest: (corpus: string): string => `kiwi:ingest:${corpus}`,
  client: (client: string): string => `kiwi:client:${client}`,
});

const LABEL_PREFIX = "kiwi:label:";
const CLIENT_PREFIX = "kiwi:client:";
const INGEST_PREFIX = "kiwi:ingest:";
const SCOPE = /^kiwi:[a-z]+(:[A-Za-z0-9._-]+)?$/;

export function isScope(scope: string): boolean {
  return SCOPE.test(scope);
}

/** Everything the authorization server can grant: the fixed scopes and one per real label. */
export function scopesSupported(labels: readonly string[]): string[] {
  return [
    SCOPES.read,
    SCOPES.propose,
    SCOPES.admin,
    ...labels.filter((label) => isScope(SCOPES.label(label))).map(SCOPES.label),
  ];
}

/**
 * The labels a credential's scopes narrow reading to: `null` with `kiwi:read` (no narrowing
 * beyond the principal and client), the `kiwi:label:*` labels otherwise; `[]` reads nothing.
 */
export function readLabels(scopes: readonly string[]): readonly string[] | null {
  if (scopes.includes(SCOPES.read)) {
    return null;
  }
  return scopes
    .filter((scope) => scope.startsWith(LABEL_PREFIX))
    .map((scope) => scope.slice(LABEL_PREFIX.length));
}

export function canRead(scopes: readonly string[]): boolean {
  const labels = readLabels(scopes);
  return labels === null || labels.length > 0;
}

/** The client a Kiwi token names, or `null`. */
export function tokenClient(scopes: readonly string[]): string | null {
  const scope = scopes.find((candidate) => candidate.startsWith(CLIENT_PREFIX));
  return scope === undefined ? null : scope.slice(CLIENT_PREFIX.length);
}

export function ingestCorpora(scopes: readonly string[]): string[] {
  return scopes
    .filter((scope) => scope.startsWith(INGEST_PREFIX))
    .map((scope) => scope.slice(INGEST_PREFIX.length));
}

/**
 * Whether `scope` is within what a holder of `held` may hand on: a credential never mints
 * one broader than itself. `admin` is whether the holder administers the deployment.
 */
export function within(scope: string, held: readonly string[], admin: boolean): boolean {
  if (scope.startsWith(LABEL_PREFIX)) {
    return held.includes(SCOPES.read) || held.includes(scope);
  }
  if (scope.startsWith(INGEST_PREFIX) || scope === SCOPES.admin) {
    return admin && held.includes(SCOPES.admin);
  }
  if (scope.startsWith(CLIENT_PREFIX)) {
    return false;
  }
  return held.includes(scope);
}

/**
 * The scopes an OAuth grant gets: what was asked for, among what this deployment grants,
 * without `kiwi:admin` for a person who does not administer it; `kiwi:read` when nothing
 * usable was asked for.
 */
export function grantedScopes(
  requested: readonly string[],
  supported: readonly string[],
  admin: boolean,
): string[] {
  const granted = [...new Set(requested)].filter(
    (scope) => supported.includes(scope) && (scope !== SCOPES.admin || admin),
  );
  return granted.length === 0 ? [SCOPES.read] : granted.sort();
}
