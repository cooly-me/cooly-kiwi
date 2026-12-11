/**
 * The storage primitive the platform-neutral state machines run on: a synchronous SQLite
 * connection owned by one single-threaded actor. Both platforms provide it natively (a
 * Durable Object's `ctx.storage.sql`, Node's `node:sqlite`), so the lease, the pointer, the
 * token store, the audit chain, the job table and the outbox are written once, here, in
 * SQLite's dialect.
 *
 * Values are `string`, `number` (integers stay below 2^53), `null` or `Uint8Array` for BLOBs.
 * Adapters convert their native blob type to `Uint8Array` on the way out.
 */
export type SqlValue = string | number | null | Uint8Array;

export type SqlRow = Readonly<Record<string, SqlValue>>;

export interface SqlStore {
  /** Runs one statement and returns every row it produces (`RETURNING` included). */
  exec(sql: string, ...params: readonly SqlValue[]): SqlRow[];
  /**
   * Runs `fn` atomically: every statement it runs commits together, or none does when it
   * throws. Nested calls join the outer transaction. `fn` must be synchronous.
   */
  transaction<T>(fn: () => T): T;
}

/** A schema step: applied once, in order, inside one transaction with its version bump. */
export interface Migration {
  readonly version: number;
  readonly statements: readonly string[];
}

/**
 * Brings the named schema up to its last migration. Versions start at 1 and increase by 1.
 * Running it again is a no-op, so actors call it whenever they start.
 */
export function migrate(sql: SqlStore, schema: string, migrations: readonly Migration[]): void {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS kiwi_schema (name TEXT PRIMARY KEY, version INTEGER NOT NULL)",
  );
  const row = sql.exec("SELECT version FROM kiwi_schema WHERE name = ?", schema)[0];
  const current = typeof row?.version === "number" ? row.version : 0;
  for (const migration of migrations) {
    if (migration.version <= current) {
      continue;
    }
    sql.transaction(() => {
      for (const statement of migration.statements) {
        sql.exec(statement);
      }
      sql.exec(
        "INSERT INTO kiwi_schema (name, version) VALUES (?, ?) " +
          "ON CONFLICT (name) DO UPDATE SET version = excluded.version",
        schema,
        migration.version,
      );
    });
  }
}

export function asString(value: SqlValue | undefined): string {
  if (typeof value !== "string") {
    throw new TypeError("expected a TEXT column");
  }
  return value;
}

export function asNumber(value: SqlValue | undefined): number {
  if (typeof value !== "number") {
    throw new TypeError("expected an INTEGER or REAL column");
  }
  return value;
}

export function asBytes(value: SqlValue | undefined): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError("expected a BLOB column");
  }
  return value;
}

export function asOptionalString(value: SqlValue | undefined): string | null {
  return value === null || value === undefined ? null : asString(value);
}

export function asOptionalNumber(value: SqlValue | undefined): number | null {
  return value === null || value === undefined ? null : asNumber(value);
}
