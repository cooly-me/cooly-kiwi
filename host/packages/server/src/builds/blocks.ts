import type { BlockReader } from "@kiwi/engine";
import { PortError, type BlobStore } from "@kiwi/ports";
import { BLOB_LAYOUT } from "../snapshots.js";

/**
 * Segment bytes for engine calls made outside a shard (assemble, backfill, merge, proposals,
 * PR checks). The engine reads synchronously and sans-IO, by range; the blob store answers
 * asynchronously. So a call runs against the blocks already fetched, records every block it
 * missed, and runs again once they are fetched: engine calls are pure, so a run that ends on
 * a miss changes nothing. Most calls read a few small ranges (key lookups, lint's reverse
 * edges), so they settle in a few rounds; a merge reads whole segments, fetched up front.
 */

/** Size of a fetched block. */
export const FETCH_BLOCK = 64 * 1024;
/** Rounds a call may take before it is refused (each fetches every block the last one missed). */
export const MAX_ROUNDS = 64;
/** Blocks fetched at once. */
const PARALLEL = 16;

/** Raised by the reader on a miss; the engine reports it as a failed read. */
class BlockMiss extends Error {
  override readonly name = "BlockMiss";
}

export class BlockCache {
  readonly #blobs: BlobStore;
  readonly #blocks = new Map<string, Uint8Array>();
  readonly #sizes = new Map<string, number>();
  readonly #missing = new Set<string>();
  #fetched = 0;

  constructor(blobs: BlobStore) {
    this.#blobs = blobs;
  }

  /** Bytes fetched so far. */
  get fetched(): number {
    return this.#fetched;
  }

  /** Holds a segment that is not in the blob store yet (one just assembled). */
  preload(segment: string, bytes: Uint8Array): void {
    this.#sizes.set(segment, bytes.byteLength);
    for (let offset = 0, index = 0; offset < bytes.byteLength; offset += FETCH_BLOCK, index += 1) {
      this.#blocks.set(`${segment}:${index}`, bytes.subarray(offset, offset + FETCH_BLOCK));
    }
  }

  /** Fetches whole segments now (a merge reads every byte of them). */
  async prefetch(
    segments: readonly { readonly id: string; readonly bytes: number }[],
  ): Promise<void> {
    for (const segment of segments) {
      this.#sizes.set(segment.id, segment.bytes);
      for (let offset = 0; offset < segment.bytes; offset += FETCH_BLOCK) {
        this.#missing.add(`${segment.id}:${offset / FETCH_BLOCK}`);
      }
    }
    await this.#fetchMissing();
  }

  /** The synchronous reader engine calls take. */
  readonly read: BlockReader = (segment, offset, length) => {
    if (!/^[0-9a-f]{64}$/.test(segment)) {
      throw new PortError("invalid_argument", `not a segment id: ${segment}`);
    }
    if (length === 0) {
      return new Uint8Array();
    }
    const out = new Uint8Array(length);
    let missed = false;
    const first = Math.floor(offset / FETCH_BLOCK);
    const last = Math.floor((offset + length - 1) / FETCH_BLOCK);
    for (let index = first; index <= last; index += 1) {
      const block = this.#blocks.get(`${segment}:${index}`);
      if (block === undefined) {
        this.#missing.add(`${segment}:${index}`);
        missed = true;
        continue;
      }
      if (missed) {
        continue;
      }
      const blockStart = index * FETCH_BLOCK;
      const from = Math.max(offset, blockStart) - blockStart;
      const to = Math.min(offset + length, blockStart + block.byteLength) - blockStart;
      if (to < from) {
        throw new PortError("integrity", `segment ${segment} ends before ${offset + length}`);
      }
      out.set(block.subarray(from, to), blockStart + from - offset);
    }
    if (missed) {
      throw new BlockMiss(`blocks of ${segment} are not fetched yet`);
    }
    return out;
  };

  async #fetchMissing(): Promise<void> {
    const wanted = [...this.#missing];
    this.#missing.clear();
    for (let at = 0; at < wanted.length; at += PARALLEL) {
      await Promise.all(
        wanted.slice(at, at + PARALLEL).map(async (name) => {
          const [segment = "", index = "0"] = name.split(":");
          const offset = Number(index) * FETCH_BLOCK;
          const key = BLOB_LAYOUT.segment(segment);
          const bytes = await this.#blobs.get(key, { offset, length: FETCH_BLOCK });
          if (bytes === null) {
            throw new PortError("not_found", `segment ${segment} is not in the blob store`);
          }
          const size = this.#sizes.get(segment);
          if (bytes.byteLength === 0 && (size === undefined || offset < size)) {
            throw new PortError("integrity", `segment ${segment} has no bytes at ${offset}`);
          }
          this.#blocks.set(name, bytes);
          this.#fetched += bytes.byteLength;
        }),
      );
    }
  }

  /**
   * Runs `call` with the reader until a run misses no block. An error with no miss behind
   * it is the call's own and is thrown as is.
   */
  async run<T>(call: (read: BlockReader) => T): Promise<T> {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      this.#missing.clear();
      try {
        const result = call(this.read);
        // A call that went on past a miss answered without bytes it asked for.
        if (this.#missing.size === 0) {
          return result;
        }
      } catch (error) {
        if (this.#missing.size === 0) {
          throw error;
        }
      }
      await this.#fetchMissing();
    }
    throw new Error(`an engine call still missed blocks after ${MAX_ROUNDS} rounds`);
  }
}
