/**
 * The one kind of state a Worker isolate (or a Node process) may keep across requests:
 * values derived from content-addressed inputs, which therefore never change. A value is
 * filed under a key that names every input it was derived from by content (a manifest's id,
 * a governance hash, an identity's fields), so a hit is exactly what computing it again
 * would give, whoever asks and whenever. Nothing mutable lives here: a value is frozen
 * all the way down (bytes are copied out on every read), a load that fails is not kept, and
 * the cache is bounded by the bytes it holds, least recently used dropped first.
 *
 * docs/architecture.md, "Module-scope state", states why this is the single exception the
 * `kiwi/no-module-state` rule allows.
 */

/** A family of values: its name (keys never collide across spaces) and each value's size. */
export interface CacheSpace<T> {
  readonly name: string;
  /** Bytes the value holds, roughly: what the bound counts. */
  size(value: T): number;
}

/** What a cache did since it was made (tests and benchmarks read it). */
export interface CacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly entries: number;
  readonly bytes: number;
}

export interface ImmutableCacheOptions {
  /** The most bytes the values may hold together (16 MiB by default). */
  readonly maxBytes?: number;
}

/** The default bound: the decoded governance and manifests of a few snapshots, and views. */
export const IMMUTABLE_CACHE_BYTES = 16 * 1024 * 1024;

interface Entry {
  readonly value: unknown;
  readonly bytes: number;
}

/** Freezes a plain value all the way down; typed arrays are left to {@link ImmutableCache}. */
function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) {
    return value;
  }
  for (const field of Object.values(value)) {
    deepFreeze(field);
  }
  return Object.freeze(value);
}

/** A copy of a value whose bytes the caller may change without touching the cached one. */
function copyOut<T>(value: T): T {
  return (value instanceof Uint8Array ? value.slice() : value) as T;
}

export class ImmutableCache {
  readonly #maxBytes: number;
  readonly #entries = new Map<string, Entry>();
  readonly #loading = new Map<string, Promise<unknown>>();
  #bytes = 0;
  #hits = 0;
  #misses = 0;

  constructor(options: ImmutableCacheOptions = {}) {
    this.#maxBytes = options.maxBytes ?? IMMUTABLE_CACHE_BYTES;
  }

  get stats(): CacheStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      entries: this.#entries.size,
      bytes: this.#bytes,
    };
  }

  /** The value of `space` under `key`, if it is held. */
  get<T>(space: CacheSpace<T>, key: string): T | undefined {
    const id = `${space.name}\u0000${key}`;
    const entry = this.#entries.get(id);
    if (entry === undefined) {
      return undefined;
    }
    // Most recently used last.
    this.#entries.delete(id);
    this.#entries.set(id, entry);
    this.#hits += 1;
    return copyOut(entry.value as T);
  }

  /** Keeps `value` under `key`; a value larger than the whole bound is not kept. */
  set<T>(space: CacheSpace<T>, key: string, value: T): void {
    const id = `${space.name}\u0000${key}`;
    const bytes = Math.max(1, space.size(value));
    if (bytes > this.#maxBytes) {
      return;
    }
    const stored = value instanceof Uint8Array ? value.slice() : deepFreeze(value);
    const previous = this.#entries.get(id);
    if (previous !== undefined) {
      this.#bytes -= previous.bytes;
      this.#entries.delete(id);
    }
    this.#entries.set(id, { value: stored, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#bytes <= this.#maxBytes) {
        break;
      }
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
    }
  }

  /**
   * The value under `key`, computed by `load` when it is not held. Concurrent loads of one
   * key share a single `load`; a load that fails is not kept, so the next call tries again.
   */
  async load<T>(space: CacheSpace<T>, key: string, load: () => Promise<T> | T): Promise<T> {
    const held = this.get(space, key);
    if (held !== undefined) {
      return held;
    }
    const id = `${space.name}\u0000${key}`;
    let loading = this.#loading.get(id) as Promise<T> | undefined;
    if (loading === undefined) {
      this.#misses += 1;
      loading = (async () => {
        const value = await load();
        this.set(space, key, value);
        return value;
      })();
      this.#loading.set(id, loading);
      const settle = (): void => {
        this.#loading.delete(id);
      };
      loading.then(settle, settle);
      return copyOut(await loading);
    }
    this.#hits += 1;
    return copyOut(await loading);
  }

  /** Like {@link load} for a synchronous computation. */
  loadSync<T>(space: CacheSpace<T>, key: string, load: () => T): T {
    const held = this.get(space, key);
    if (held !== undefined) {
      return held;
    }
    this.#misses += 1;
    const value = load();
    this.set(space, key, value);
    return copyOut(value);
  }
}
