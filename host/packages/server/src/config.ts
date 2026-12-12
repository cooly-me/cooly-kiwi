import { parseDeploymentOrigin } from "@kiwi/connect-client";
import { assertCorpusName } from "@kiwi/ports";
import { z } from "zod";

/**
 * The deployment's configuration: where it is served, which corpus it serves, and how it
 * reaches GitHub. On Cloudflare these are the Worker's `vars`; on Node, environment
 * variables. Secrets are never here: they are read by name through the `Secrets` port.
 *
 * | Variable | Meaning |
 * | --- | --- |
 * | `KIWI_ORIGIN` | the deployment's https origin (`http://localhost:<port>` for local use) |
 * | `KIWI_CORPUS_NAME` | the knowledge repository's corpus (default `default`) |
 * | `KIWI_FORGE` | `connect` (default), `github-app`, or `none` |
 * | `KIWI_CONNECT_URL` | Kiwi Connect's origin (with `connect`) |
 * | `KIWI_INSTALLATION_ID` | the GitHub App installation on the knowledge repository |
 * | `KIWI_GITHUB_APP_ID`, `KIWI_GITHUB_CLIENT_ID` | the deployment's own App (with `github-app`) |
 * | `KIWI_REPOSITORY` | the knowledge repository, `owner/name` (builds, PR checks, proposals) |
 * | `KIWI_BRANCH` | the branch served (default `main`) |
 * | `KIWI_SHARDS` | shards each corpus spreads its segments over (1 to 64, default 1) |
 * | `KIWI_SOURCE` | a local Git repository whose checked-out commit is served instead of GitHub's (Node only; the forge is then `none`) |
 * | `KIWI_SERVER_TIMING` | `on` adds a `Server-Timing` header of each request's phases (default `off`) |
 *
 * Secrets: `KIWI_CONNECT_KEY` (the deployment's ES256 private JWK, with `connect`) and
 * `KIWI_CONNECT_KEY_NEXT` (the key being registered, which `/connect/verify` proves);
 * `KIWI_GITHUB_APP_KEY`, `KIWI_GITHUB_CLIENT_SECRET`, `KIWI_GITHUB_WEBHOOK_SECRET` (with
 * `github-app`); and the secrets `kiwi.toml` names (sign-in, telemetry destinations).
 */
export interface DeploymentConfig {
  /** The deployment's origin; the OAuth issuer, and the MCP resource is `<origin>/mcp`. */
  readonly origin: string;
  readonly corpus: string;
  readonly forge: ForgeConfig;
  /** The knowledge repository (`owner/name`); `null` when the deployment builds nothing. */
  readonly repository: string | null;
  /** The branch whose head is served. */
  readonly branch: string;
  /**
   * The absolute path of a local Git repository whose checked-out commit is served, built
   * on start and whenever it changes; `null` to build from GitHub through the forge. Only
   * the Node adapter reads one, and with it there is no forge: no proposals, no PR checks,
   * no GitHub sign-in.
   */
  readonly source: string | null;
  /** Shards each corpus spreads its segments over: builds activate and queries read by it. */
  readonly shards: number;
  /**
   * Whether responses carry a `Server-Timing` header of the request's phases. It names
   * phases and durations only; MCP answers are then sent whole rather than streamed.
   */
  readonly serverTiming: boolean;
}

export type ForgeConfig =
  | {
      readonly kind: "connect";
      readonly connectUrl: string;
      readonly installationId: number;
    }
  | {
      readonly kind: "github-app";
      readonly appId: string;
      readonly clientId: string;
      readonly installationId: number;
    }
  | { readonly kind: "none" };

/** The connect secret's name and the own App's secrets' names. */
export const FORGE_SECRETS = Object.freeze({
  connectKey: "KIWI_CONNECT_KEY",
  /**
   * The key `kiwi connect` is registering: `/connect/verify` signs with it while it is set,
   * and requests to Connect keep the registered `connectKey` until it replaces it.
   */
  connectKeyNext: "KIWI_CONNECT_KEY_NEXT",
  appKey: "KIWI_GITHUB_APP_KEY",
  clientSecret: "KIWI_GITHUB_CLIENT_SECRET",
  webhookSecret: "KIWI_GITHUB_WEBHOOK_SECRET",
});

const installation = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const envSchema = z.object({
  KIWI_ORIGIN: z.string().min(1),
  KIWI_CORPUS_NAME: z.string().min(1).default("default"),
  KIWI_FORGE: z.enum(["connect", "github-app", "none"]).default("connect"),
  KIWI_CONNECT_URL: z.url().optional(),
  KIWI_INSTALLATION_ID: installation.optional(),
  KIWI_GITHUB_APP_ID: z.string().min(1).optional(),
  KIWI_GITHUB_CLIENT_ID: z.string().min(1).optional(),
  KIWI_REPOSITORY: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, "owner/name")
    .optional(),
  KIWI_BRANCH: z
    .string()
    .regex(/^[A-Za-z0-9._/-]{1,200}$/)
    .default("main"),
  KIWI_SHARDS: z.coerce.number().int().min(1).max(64).default(1),
  KIWI_SOURCE: z.string().min(1).optional(),
  KIWI_SERVER_TIMING: z.enum(["on", "off"]).default("off"),
});

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** A local origin is plain http on a loopback host (development and tests only). */
function localOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return url.protocol === "http:" && loopback && url.pathname === "/" && url.search === ""
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/** Reads and checks the deployment's configuration; throws a {@link ConfigError}. */
export function readConfig(env: Readonly<Record<string, unknown>>): DeploymentConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(`invalid configuration: ${z.prettifyError(parsed.error)}`);
  }
  const vars = parsed.data;
  if (vars.KIWI_SOURCE !== undefined) {
    if (!vars.KIWI_SOURCE.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(vars.KIWI_SOURCE)) {
      throw new ConfigError("KIWI_SOURCE is the absolute path of a local Git repository");
    }
    // A local repository is served without GitHub: the forge is `none` unless set otherwise,
    // which is refused rather than left half used.
    if (env.KIWI_FORGE !== undefined && env.KIWI_FORGE !== "none") {
      throw new ConfigError("KIWI_SOURCE serves a local repository: KIWI_FORGE must be none");
    }
    vars.KIWI_FORGE = "none";
  }
  const origin = parseDeploymentOrigin(vars.KIWI_ORIGIN) ?? localOrigin(vars.KIWI_ORIGIN);
  if (origin === null) {
    throw new ConfigError("KIWI_ORIGIN is an https origin (or http on localhost)");
  }
  try {
    assertCorpusName(vars.KIWI_CORPUS_NAME);
  } catch {
    throw new ConfigError("KIWI_CORPUS_NAME is not a valid corpus name");
  }
  return {
    origin,
    corpus: vars.KIWI_CORPUS_NAME,
    forge: forgeOf(vars),
    repository: vars.KIWI_REPOSITORY ?? null,
    branch: vars.KIWI_BRANCH,
    source: vars.KIWI_SOURCE ?? null,
    shards: vars.KIWI_SHARDS,
    serverTiming: vars.KIWI_SERVER_TIMING === "on",
  };
}

function forgeOf(vars: z.infer<typeof envSchema>): ForgeConfig {
  switch (vars.KIWI_FORGE) {
    case "none":
      return { kind: "none" };
    case "connect":
      if (vars.KIWI_CONNECT_URL === undefined || vars.KIWI_INSTALLATION_ID === undefined) {
        throw new ConfigError("KIWI_FORGE=connect needs KIWI_CONNECT_URL and KIWI_INSTALLATION_ID");
      }
      return {
        kind: "connect",
        connectUrl: vars.KIWI_CONNECT_URL,
        installationId: vars.KIWI_INSTALLATION_ID,
      };
    case "github-app":
      if (
        vars.KIWI_GITHUB_APP_ID === undefined ||
        vars.KIWI_GITHUB_CLIENT_ID === undefined ||
        vars.KIWI_INSTALLATION_ID === undefined
      ) {
        throw new ConfigError(
          "KIWI_FORGE=github-app needs KIWI_GITHUB_APP_ID, KIWI_GITHUB_CLIENT_ID and KIWI_INSTALLATION_ID",
        );
      }
      return {
        kind: "github-app",
        appId: vars.KIWI_GITHUB_APP_ID,
        clientId: vars.KIWI_GITHUB_CLIENT_ID,
        installationId: vars.KIWI_INSTALLATION_ID,
      };
  }
}

/** The MCP endpoint: the OAuth resource and every access token's audience. */
export function resourceOf(config: DeploymentConfig): string {
  return `${config.origin}/mcp`;
}
