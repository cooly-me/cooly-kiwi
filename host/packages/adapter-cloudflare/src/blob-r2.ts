import {
  assertBlobKey,
  assertBlobPrefix,
  assertBlobRange,
  listLimit,
  type BlobHead,
  type BlobListOptions,
  type BlobListPage,
  type BlobPutOptions,
  type BlobPutResult,
  type BlobRange,
  type BlobStore,
} from "@kiwi/ports";

/**
 * The blob store on R2. Create-only writes send `If-None-Match: *`, which R2 evaluates
 * atomically with the write; a failed precondition makes `put` resolve `null`.
 */
export class R2BlobStore implements BlobStore {
  readonly #bucket: R2Bucket;
  readonly #prefix: string;

  /** `prefix` (ending in `/`) keeps Kiwi's keys apart in a shared bucket. */
  constructor(bucket: R2Bucket, prefix = "") {
    if (prefix !== "") {
      assertBlobPrefix(prefix);
    }
    this.#bucket = bucket;
    this.#prefix = prefix;
  }

  async put(key: string, bytes: Uint8Array, options?: BlobPutOptions): Promise<BlobPutResult> {
    assertBlobKey(key);
    const object = await this.#bucket.put(`${this.#prefix}${key}`, bytes, {
      ...(options?.ifAbsent === true ? { onlyIf: new Headers({ "if-none-match": "*" }) } : {}),
    });
    return { written: object !== null };
  }

  async get(key: string, range?: BlobRange): Promise<Uint8Array | null> {
    assertBlobKey(key);
    if (range === undefined) {
      const object = await this.#bucket.get(`${this.#prefix}${key}`);
      return object === null ? null : new Uint8Array(await object.arrayBuffer());
    }
    assertBlobRange(range);
    if (range.length === 0) {
      return (await this.head(key)) === null ? null : new Uint8Array(0);
    }
    try {
      const object = await this.#bucket.get(`${this.#prefix}${key}`, {
        range: { offset: range.offset, length: range.length },
      });
      return object === null ? null : new Uint8Array(await object.arrayBuffer());
    } catch (error) {
      // R2 refuses a range that starts at or past the end; Kiwi answers it empty.
      const head = await this.head(key);
      if (head === null) {
        return null;
      }
      if (range.offset >= head.size) {
        return new Uint8Array(0);
      }
      throw error;
    }
  }

  async head(key: string): Promise<BlobHead | null> {
    assertBlobKey(key);
    const object = await this.#bucket.head(`${this.#prefix}${key}`);
    return object === null ? null : { size: object.size };
  }

  async list(prefix: string, options?: BlobListOptions): Promise<BlobListPage> {
    assertBlobPrefix(prefix);
    const limit = listLimit(options);
    const page = await this.#bucket.list({
      prefix: `${this.#prefix}${prefix}`,
      limit,
      ...(options?.cursor === undefined ? {} : { cursor: options.cursor }),
    });
    const keys = page.objects.map((object) => ({
      key: object.key.slice(this.#prefix.length),
      size: object.size,
    }));
    return page.truncated ? { keys, cursor: page.cursor } : { keys };
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      assertBlobKey(key);
    }
    for (let start = 0; start < keys.length; start += 1000) {
      await this.#bucket.delete(
        keys.slice(start, start + 1000).map((key) => `${this.#prefix}${key}`),
      );
    }
  }
}
