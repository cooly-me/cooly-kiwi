import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OAUTH_KV_MIN_TTL_SECONDS,
  PortError,
  asNumber,
  asOptionalNumber,
  asOptionalString,
  asString,
  assertSecretName,
  check,
  migrate,
  requireSecret,
  type Clock,
  type Migration,
  type OAuthKV,
  type OAuthKVKey,
  type OAuthKVListOptions,
  type OAuthKVListResult,
  type OAuthKVPutOptions,
  type Secrets,
  type SqlStore,
} from "@kiwi/ports";

/**
 * Secrets from environment variables and, for a name the environment lacks, from the file
 * `<directory>/<NAME>` (where `kiwi secret set` and `kiwi connect` write them, verbatim and
 * readable by the service's user only). Files are read at each use, so a key `kiwi connect`
 * writes is served without a restart. With a `prefix`, secret `NAME` is read from the
 * variable `<prefix>NAME`, so a deployment can keep Kiwi's secrets apart from the rest of its
 * env.
 */
export class EnvSecrets implements Secrets {
  constructor(
    readonly env: Readonly<Record<string, string | undefined>>,
    readonly prefix = "",
    readonly directory: string | null = null,
  ) {}

  async get(name: string): Promise<string | null> {
    assertSecretName(name);
    const value = this.env[`${this.prefix}${name}`];
    if (value !== undefined && value !== "") {
      return value;
    }
    return this.directory === null ? null : readSecretFile(this.directory, name);
  }

  require(name: string): Promise<string> {
    return requireSecret(this, name);
  }
}

export class SecretFileError extends Error {
  override readonly name = "SecretFileError";
}

/**
 * A secret file's content, `null` when there is none. A file the process may not read is an
 * error that says so, never a missing secret.
 */
export function readSecretFile(directory: string, name: string): string | null {
  assertSecretName(name);
  const path = join(directory, name);
  let value: string;
  try {
    value = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return null;
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new SecretFileError(
        `${path} is not readable by this process (uid ${process.getuid?.() ?? "?"}): ` +
          "give it to the user Kiwi runs as (chown) and keep it mode 600",
      );
    }
    throw error;
  }
  return value === "" ? null : value;
}

const KV_SCHEMA: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    statements: Object.freeze([
      "CREATE TABLE oauth_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expiration INTEGER, metadata TEXT) WITHOUT ROWID",
      "CREATE INDEX oauth_kv_expiration ON oauth_kv (expiration) WHERE expiration IS NOT NULL",
    ]),
  }),
]);

const MAX_KEY_BYTES = 512;
const MAX_METADATA_BYTES = 1024;

/** The OAuth library's KV on SQLite, with Workers KV's semantics. */
export class SqliteOAuthKV implements OAuthKV {
  readonly #sql: SqlStore;
  readonly #clock: Clock;

  constructor(sql: SqlStore, clock: Clock) {
    this.#sql = sql;
    this.#clock = clock;
    migrate(sql, "kiwi_oauth_kv", KV_SCHEMA);
  }

  #nowSeconds(): number {
    return Math.floor(this.#clock.now() / 1000);
  }

  get(key: string, options?: { type: "text" }): Promise<string | null>;
  get<T = unknown>(key: string, options: { type: "json" }): Promise<T | null>;
  async get<T>(key: string, options?: { type: "text" | "json" }): Promise<string | T | null> {
    const row = this.#sql.exec(
      "SELECT value FROM oauth_kv WHERE key = ? AND (expiration IS NULL OR expiration > ?)",
      key,
      this.#nowSeconds(),
    )[0];
    if (row === undefined) {
      return null;
    }
    const value = asString(row.value);
    return options?.type === "json" ? (JSON.parse(value) as T) : value;
  }

  async put(key: string, value: string, options?: OAuthKVPutOptions): Promise<void> {
    check(
      key.length > 0 && new TextEncoder().encode(key).byteLength <= MAX_KEY_BYTES,
      "a KV key is 1 to 512 bytes",
    );
    const now = this.#nowSeconds();
    let expiration: number | null = null;
    if (options?.expirationTtl !== undefined) {
      check(
        options.expirationTtl >= OAUTH_KV_MIN_TTL_SECONDS,
        "expirationTtl is at least 60 seconds",
      );
      expiration = now + options.expirationTtl;
    } else if (options?.expiration !== undefined) {
      check(
        options.expiration >= now + OAUTH_KV_MIN_TTL_SECONDS,
        "expiration is at least 60 seconds ahead",
      );
      expiration = options.expiration;
    }
    const metadata = options?.metadata === undefined ? null : JSON.stringify(options.metadata);
    check(
      metadata === null || metadata.length <= MAX_METADATA_BYTES,
      "KV metadata is at most 1024 bytes",
    );
    this.#sql.exec(
      "INSERT INTO oauth_kv (key, value, expiration, metadata) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value, expiration = excluded.expiration, metadata = excluded.metadata",
      key,
      value,
      expiration,
      metadata,
    );
  }

  async delete(key: string): Promise<void> {
    this.#sql.exec("DELETE FROM oauth_kv WHERE key = ?", key);
  }

  async list<M = unknown>(options?: OAuthKVListOptions): Promise<OAuthKVListResult<M>> {
    const limit = options?.limit ?? 1000;
    check(Number.isInteger(limit) && limit >= 1 && limit <= 1000, "list limit is 1 to 1000");
    const prefix = options?.prefix ?? "";
    const after =
      options?.cursor === undefined || options.cursor === null ? "" : decode(options.cursor);
    const now = this.#nowSeconds();
    this.#sql.exec("DELETE FROM oauth_kv WHERE expiration IS NOT NULL AND expiration <= ?", now);
    const rows = this.#sql.exec(
      "SELECT key, expiration, metadata FROM oauth_kv WHERE key > ? AND substr(key, 1, ?) = ? ORDER BY key LIMIT ?",
      after,
      prefix.length,
      prefix,
      limit + 1,
    );
    const keys: OAuthKVKey<M>[] = rows.slice(0, limit).map((row) => {
      const expiration = asOptionalNumber(row.expiration);
      const metadata = asOptionalString(row.metadata);
      return {
        name: asString(row.key),
        ...(expiration === null ? {} : { expiration }),
        ...(metadata === null ? {} : { metadata: JSON.parse(metadata) as M }),
      };
    });
    const last = keys.at(-1);
    return rows.length > limit && last !== undefined
      ? { list_complete: false, keys, cursor: encode(last.name) }
      : { list_complete: true, keys };
  }

  /** Removes expired keys (run from a scheduled task). */
  sweep(): number {
    return this.#sql.exec(
      "DELETE FROM oauth_kv WHERE expiration IS NOT NULL AND expiration <= ? RETURNING key",
      this.#nowSeconds(),
    ).length;
  }

  count(): number {
    return asNumber(this.#sql.exec("SELECT count(*) AS n FROM oauth_kv")[0]?.n);
  }
}

function encode(key: string): string {
  return Buffer.from(key, "utf8").toString("base64url");
}

function decode(cursor: string): string {
  try {
    return Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    throw new PortError("invalid_argument", "invalid KV cursor");
  }
}
