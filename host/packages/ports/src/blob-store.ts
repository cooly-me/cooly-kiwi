import { blake3Hex } from "./blake3.js";
import { contentAddressOf, sha256Hex } from "./bytes.js";
import { PortError, check } from "./errors.js";

/**
 * Immutable objects addressed by key: segments, manifests, compiled documents, lint state,
 * audit archives, dead letters. Kiwi never rewrites an object in place; a new version is a
 * new key, usually the SHA-256 of its bytes ({@link putContentAddressed}).
 *
 * Keys are 1 to 512 characters of `A-Z a-z 0-9 . _ - /`, never start or end with `/`,
 * never contain `//`, `./` or `../` segments ({@link assertBlobKey}).
 *
 * Writes are strongly consistent: once `put` resolves, every `get`, `head` and `list`
 * sees the object.
 */
export interface BlobStore {
  /**
   * Stores `bytes` under `key`. With `ifAbsent`, the write happens only when no object has
   * the key, atomically with the check; otherwise it replaces any object.
   * Resolves `{ written: false }` when `ifAbsent` found an object, leaving it unchanged.
   */
  put(key: string, bytes: Uint8Array, options?: BlobPutOptions): Promise<BlobPutResult>;
  /**
   * The object's bytes, or `null` when it does not exist. With a range, only
   * `[offset, offset + length)` clipped to the object's end; `offset` past the end gives an
   * empty array.
   */
  get(key: string, range?: BlobRange): Promise<Uint8Array | null>;
  /** The object's size, or `null` when it does not exist. */
  head(key: string): Promise<BlobHead | null>;
  /**
   * Keys starting with `prefix`, in ascending byte order, at most `limit` (1 to 1000,
   * default 1000) per page. `cursor` continues a previous page; it is opaque.
   */
  list(prefix: string, options?: BlobListOptions): Promise<BlobListPage>;
  /** Deletes the keys that exist (for garbage collection); missing keys are ignored. */
  delete(keys: readonly string[]): Promise<void>;
}

export interface BlobPutOptions {
  readonly ifAbsent?: boolean;
}

export interface BlobPutResult {
  readonly written: boolean;
}

export interface BlobRange {
  readonly offset: number;
  readonly length: number;
}

export interface BlobHead {
  readonly size: number;
}

export interface BlobListOptions {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface BlobListPage {
  readonly keys: readonly BlobListEntry[];
  /** Present when more keys follow. */
  readonly cursor?: string;
}

export interface BlobListEntry {
  readonly key: string;
  readonly size: number;
}

export const BLOB_LIST_MAX = 1000;

const KEY_PATTERN = /^[A-Za-z0-9._\-/]{1,512}$/;

export function assertBlobKey(key: string): void {
  const segments = key.split("/");
  check(
    KEY_PATTERN.test(key) && segments.every((s) => s !== "" && s !== "." && s !== ".."),
    `invalid blob key: ${JSON.stringify(key)}`,
  );
}

/**
 * A prefix follows the key rules, except that its last segment may be empty (a prefix
 * ending in `/`) or partial. No segment may be `.` or `..`, so a prefix never leaves the
 * store's namespace.
 */
export function assertBlobPrefix(prefix: string): void {
  const segments = prefix.split("/");
  const last = segments.length - 1;
  check(
    prefix === "" ||
      (/^[A-Za-z0-9._\-/]{1,512}$/.test(prefix) &&
        segments.every((s, i) => s !== "." && s !== ".." && (s !== "" || i === last)) &&
        segments[0] !== ""),
    `invalid blob prefix: ${JSON.stringify(prefix)}`,
  );
}

export function assertBlobRange(range: BlobRange): void {
  check(
    Number.isSafeInteger(range.offset) &&
      range.offset >= 0 &&
      Number.isSafeInteger(range.length) &&
      range.length >= 0,
    "a blob range has a non-negative integer offset and length",
  );
}

export function listLimit(options: BlobListOptions | undefined): number {
  const limit = options?.limit ?? BLOB_LIST_MAX;
  check(Number.isInteger(limit) && limit >= 1 && limit <= BLOB_LIST_MAX, "list limit is 1 to 1000");
  return limit;
}

/**
 * Stores `bytes` under `<prefix><sha256 hex>` unless that key exists, and returns the key.
 * The same bytes always land on the same key, so concurrent writers converge.
 */
export async function putContentAddressed(
  store: BlobStore,
  prefix: string,
  bytes: Uint8Array,
): Promise<string> {
  const key = `${prefix}${sha256Hex(bytes)}`;
  await store.put(key, bytes, { ifAbsent: true });
  return key;
}

/**
 * Reads a whole object and, when its key is content-addressed ({@link contentAddressOf}),
 * checks the bytes against the digest with the key family's algorithm. Fails with
 * `not_found` or `integrity`.
 */
export async function getVerified(store: BlobStore, key: string): Promise<Uint8Array> {
  const bytes = await store.get(key);
  if (bytes === null) {
    throw new PortError("not_found", `no blob ${key}`);
  }
  const expected = contentAddressOf(key);
  if (expected !== null) {
    const actual = expected.algorithm === "blake3" ? blake3Hex(bytes) : sha256Hex(bytes);
    if (actual !== expected.digest) {
      throw new PortError("integrity", `blob ${key} does not match its hash`);
    }
  }
  return bytes;
}
