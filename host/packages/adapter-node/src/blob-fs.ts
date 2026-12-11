import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  assertBlobKey,
  assertBlobPrefix,
  assertBlobRange,
  listLimit,
  type BlobHead,
  type BlobListEntry,
  type BlobListOptions,
  type BlobListPage,
  type BlobPutOptions,
  type BlobPutResult,
  type BlobRange,
  type BlobStore,
} from "@kiwi/ports";

/**
 * The blob store on a local filesystem: `<root>/objects/<key>`. A write lands in
 * `<root>/tmp/` and is fsynced, then renamed into place (replace) or hard-linked (create
 * only if absent: `link` fails when the target exists, atomically), so a reader never sees
 * a partial object. Like any filesystem it cannot hold both `a` and `a/b`; Kiwi's keys never
 * collide that way.
 */
export class FsBlobStore implements BlobStore {
  readonly #objects: string;
  readonly #tmp: string;

  constructor(root: string) {
    this.#objects = join(root, "objects");
    this.#tmp = join(root, "tmp");
  }

  #path(key: string): string {
    return join(this.#objects, ...key.split("/"));
  }

  async put(key: string, bytes: Uint8Array, options?: BlobPutOptions): Promise<BlobPutResult> {
    assertBlobKey(key);
    const target = this.#path(key);
    await mkdir(this.#tmp, { recursive: true });
    await mkdir(join(target, ".."), { recursive: true });
    const temp = join(this.#tmp, randomUUID());
    const handle = await open(temp, "wx");
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      if (options?.ifAbsent === true) {
        try {
          await link(temp, target);
        } catch (error) {
          if (isCode(error, "EEXIST")) {
            return { written: false };
          }
          throw error;
        }
        return { written: true };
      }
      await rename(temp, target);
      return { written: true };
    } finally {
      await rm(temp, { force: true });
    }
  }

  async get(key: string, range?: BlobRange): Promise<Uint8Array | null> {
    assertBlobKey(key);
    if (range !== undefined) {
      assertBlobRange(range);
    }
    let handle;
    try {
      handle = await open(this.#path(key), constants.O_RDONLY);
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR") || isCode(error, "EISDIR")) {
        return null;
      }
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        return null;
      }
      const size = info.size;
      const offset = Math.min(range?.offset ?? 0, size);
      const length = Math.min(range?.length ?? size, size - offset);
      const out = new Uint8Array(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(out, read, length - read, offset + read);
        if (bytesRead === 0) {
          break;
        }
        read += bytesRead;
      }
      return read === length ? out : out.subarray(0, read);
    } finally {
      await handle.close();
    }
  }

  async head(key: string): Promise<BlobHead | null> {
    assertBlobKey(key);
    try {
      const info = await stat(this.#path(key));
      return info.isFile() ? { size: info.size } : null;
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) {
        return null;
      }
      throw error;
    }
  }

  async list(prefix: string, options?: BlobListOptions): Promise<BlobListPage> {
    assertBlobPrefix(prefix);
    const limit = listLimit(options);
    const after = options?.cursor === undefined ? "" : decodeCursor(options.cursor);
    const slash = prefix.lastIndexOf("/");
    const base = slash < 0 ? "" : prefix.slice(0, slash + 1);
    const keys: BlobListEntry[] = [];
    for await (const entry of this.#walk(base, prefix, after)) {
      if (keys.length === limit) {
        return { keys, cursor: encodeCursor(keys.at(-1)?.key ?? "") };
      }
      keys.push(entry);
    }
    return { keys };
  }

  /**
   * Keys under directory `base` (`""` or ending in `/`) that start with `prefix` and sort
   * after `after`, in ascending byte order. A directory `d` sorts as `d/`, which makes the
   * depth-first walk ordered; subtrees wholly before `after` are skipped.
   */
  async *#walk(base: string, prefix: string, after: string): AsyncGenerator<BlobListEntry> {
    let entries;
    try {
      entries = await readdir(join(this.#objects, ...base.split("/").filter(Boolean)), {
        withFileTypes: true,
      });
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) {
        return;
      }
      throw error;
    }
    const children = entries
      .filter((entry) => entry.isFile() || entry.isDirectory())
      .map((entry) => ({
        sortKey: `${base}${entry.name}${entry.isDirectory() ? "/" : ""}`,
        directory: entry.isDirectory(),
      }))
      .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    for (const child of children) {
      const key = child.sortKey;
      const overlapsPrefix = key.startsWith(prefix) || prefix.startsWith(key);
      if (!overlapsPrefix) {
        continue;
      }
      if (child.directory) {
        if (after !== "" && key < after && !after.startsWith(key)) {
          continue;
        }
        yield* this.#walk(key, prefix, after);
      } else if (key.startsWith(prefix) && key > after) {
        const info = await stat(this.#path(key)).catch(() => null);
        if (info !== null) {
          yield { key, size: info.size };
        }
      }
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      assertBlobKey(key);
    }
    await Promise.all(
      keys.map(async (key) => {
        try {
          await unlink(this.#path(key));
        } catch (error) {
          if (!isCode(error, "ENOENT") && !isCode(error, "ENOTDIR")) {
            throw error;
          }
        }
      }),
    );
  }
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function encodeCursor(key: string): string {
  return Buffer.from(key, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  return Buffer.from(cursor, "base64url").toString("utf8");
}
