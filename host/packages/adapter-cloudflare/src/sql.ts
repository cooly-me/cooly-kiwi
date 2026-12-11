import type { SqlRow, SqlStore, SqlValue } from "@kiwi/ports";
import { toArrayBuffer } from "@kiwi/ports";

/**
 * The SQL primitive on a Durable Object's SQLite storage (`ctx.storage.sql`). Blobs cross
 * as `ArrayBuffer` on the platform and as `Uint8Array` in Kiwi. Transactions use
 * `transactionSync`; a nested call joins the outer transaction.
 */
export class DurableSqlStore implements SqlStore {
  readonly #storage: DurableObjectStorage;
  #depth = 0;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  exec(sql: string, ...params: readonly SqlValue[]): SqlRow[] {
    const bindings = params.map((value) =>
      value instanceof Uint8Array ? toArrayBuffer(value) : value,
    );
    return this.#storage.sql
      .exec(sql, ...bindings)
      .toArray()
      .map((row) => {
        const out: Record<string, SqlValue> = {};
        for (const [column, value] of Object.entries(row)) {
          out[column] = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
        }
        return out;
      });
  }

  transaction<T>(fn: () => T): T {
    if (this.#depth > 0) {
      return fn();
    }
    this.#depth += 1;
    try {
      return this.#storage.transactionSync(fn);
    } finally {
      this.#depth -= 1;
    }
  }
}
