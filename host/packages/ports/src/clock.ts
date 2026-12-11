import { toHex } from "./bytes.js";

/**
 * Wall-clock time, injected so tests and replays are deterministic.
 *
 * `now()` returns milliseconds since the Unix epoch and never decreases between two calls on
 * the same instance. On Cloudflare the runtime clock only advances across I/O; nothing in
 * Kiwi measures time spent in pure computation with it.
 */
export interface Clock {
  now(): number;
}

/**
 * Cryptographically strong randomness, injected for determinism in tests.
 * `bytes(n)` returns `n` fresh bytes; `n` is an integer from 0 to 65 536.
 */
export interface Random {
  bytes(length: number): Uint8Array;
}

/** The runtime clock, clamped so it never runs backwards. */
export class SystemClock implements Clock {
  #last = 0;

  now(): number {
    this.#last = Math.max(this.#last, Date.now());
    return this.#last;
  }
}

/** Web Crypto randomness. */
export class CryptoRandom implements Random {
  bytes(length: number): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || length > 65_536) {
      throw new RangeError("random length must be an integer from 0 to 65536");
    }
    return crypto.getRandomValues(new Uint8Array(length));
  }
}

/** A random identifier of `bytes` bytes, as lower-case hex. */
export function randomId(random: Random, bytes = 16): string {
  return toHex(random.bytes(bytes));
}

/** Resolves after `ms` milliseconds of real time. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
