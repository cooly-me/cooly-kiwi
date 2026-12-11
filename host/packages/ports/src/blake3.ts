import { toHex } from "./bytes.js";

/**
 * BLAKE3 (the hash the engine addresses segments and manifests by), synchronous and
 * incremental, so an actor can check a segment's bytes as it streams them into storage
 * without yielding. Follows the reference implementation: 1 KiB chunks of 64-byte blocks,
 * chaining values merged into a binary tree, a 32-byte root output.
 */

const IV = Object.freeze([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const PERMUTATION = Object.freeze([2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8]);
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

function g(s: Uint32Array, a: number, b: number, c: number, d: number, x: number, y: number): void {
  s[a] = ((s[a] ?? 0) + (s[b] ?? 0) + x) >>> 0;
  let v = (s[d] ?? 0) ^ (s[a] ?? 0);
  s[d] = (v >>> 16) | (v << 16);
  s[c] = ((s[c] ?? 0) + (s[d] ?? 0)) >>> 0;
  v = (s[b] ?? 0) ^ (s[c] ?? 0);
  s[b] = (v >>> 12) | (v << 20);
  s[a] = ((s[a] ?? 0) + (s[b] ?? 0) + y) >>> 0;
  v = (s[d] ?? 0) ^ (s[a] ?? 0);
  s[d] = (v >>> 8) | (v << 24);
  s[c] = ((s[c] ?? 0) + (s[d] ?? 0)) >>> 0;
  v = (s[b] ?? 0) ^ (s[c] ?? 0);
  s[b] = (v >>> 7) | (v << 25);
}

/** The compression function: the 16-word state after seven rounds. */
function compress(
  cv: Uint32Array,
  block: Uint32Array,
  counter: number,
  blockLen: number,
  flags: number,
): Uint32Array {
  const s = new Uint32Array(16);
  s.set(cv, 0);
  s.set(IV.slice(0, 4), 8);
  s[12] = counter >>> 0;
  s[13] = Math.floor(counter / 0x1_0000_0000) >>> 0;
  s[14] = blockLen;
  s[15] = flags;
  let m = Uint32Array.from(block);
  for (let round = 0; round < 7; round += 1) {
    g(s, 0, 4, 8, 12, m[0] ?? 0, m[1] ?? 0);
    g(s, 1, 5, 9, 13, m[2] ?? 0, m[3] ?? 0);
    g(s, 2, 6, 10, 14, m[4] ?? 0, m[5] ?? 0);
    g(s, 3, 7, 11, 15, m[6] ?? 0, m[7] ?? 0);
    g(s, 0, 5, 10, 15, m[8] ?? 0, m[9] ?? 0);
    g(s, 1, 6, 11, 12, m[10] ?? 0, m[11] ?? 0);
    g(s, 2, 7, 8, 13, m[12] ?? 0, m[13] ?? 0);
    g(s, 3, 4, 9, 14, m[14] ?? 0, m[15] ?? 0);
    if (round < 6) {
      const permuted = new Uint32Array(16);
      for (let i = 0; i < 16; i += 1) {
        permuted[i] = m[PERMUTATION[i] ?? 0] ?? 0;
      }
      m = permuted;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    s[i] = ((s[i] ?? 0) ^ (s[i + 8] ?? 0)) >>> 0;
    s[i + 8] = ((s[i + 8] ?? 0) ^ (cv[i] ?? 0)) >>> 0;
  }
  return s;
}

function words(bytes: Uint8Array): Uint32Array {
  const out = new Uint32Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] =
      ((bytes[4 * i] ?? 0) |
        ((bytes[4 * i + 1] ?? 0) << 8) |
        ((bytes[4 * i + 2] ?? 0) << 16) |
        ((bytes[4 * i + 3] ?? 0) << 24)) >>>
      0;
  }
  return out;
}

/** The inputs of a final compression, kept until the output is taken. */
interface Output {
  readonly cv: Uint32Array;
  readonly block: Uint32Array;
  readonly counter: number;
  readonly blockLen: number;
  readonly flags: number;
}

function chainingValue(output: Output): Uint32Array {
  return compress(output.cv, output.block, output.counter, output.blockLen, output.flags).slice(
    0,
    8,
  );
}

function parentOutput(left: Uint32Array, right: Uint32Array): Output {
  const block = new Uint32Array(16);
  block.set(left, 0);
  block.set(right, 8);
  return { cv: Uint32Array.from(IV), block, counter: 0, blockLen: BLOCK_LEN, flags: PARENT };
}

class ChunkState {
  cv: Uint32Array = Uint32Array.from(IV);
  readonly counter: number;
  readonly #block = new Uint8Array(BLOCK_LEN);
  #blockLen = 0;
  #compressed = 0;

  constructor(counter: number) {
    this.counter = counter;
  }

  get length(): number {
    return BLOCK_LEN * this.#compressed + this.#blockLen;
  }

  #startFlag(): number {
    return this.#compressed === 0 ? CHUNK_START : 0;
  }

  update(input: Uint8Array): void {
    let at = 0;
    while (at < input.length) {
      if (this.#blockLen === BLOCK_LEN) {
        this.cv = compress(
          this.cv,
          words(this.#block),
          this.counter,
          BLOCK_LEN,
          this.#startFlag(),
        ).slice(0, 8);
        this.#compressed += 1;
        this.#block.fill(0);
        this.#blockLen = 0;
      }
      const take = Math.min(BLOCK_LEN - this.#blockLen, input.length - at);
      this.#block.set(input.subarray(at, at + take), this.#blockLen);
      this.#blockLen += take;
      at += take;
    }
  }

  output(): Output {
    return {
      cv: this.cv,
      block: words(this.#block),
      counter: this.counter,
      blockLen: this.#blockLen,
      flags: this.#startFlag() | CHUNK_END,
    };
  }
}

export class Blake3 {
  #chunk = new ChunkState(0);
  readonly #stack: Uint32Array[] = [];

  update(input: Uint8Array): this {
    let at = 0;
    while (at < input.length) {
      if (this.#chunk.length === CHUNK_LEN) {
        let cv = chainingValue(this.#chunk.output());
        let total = this.#chunk.counter + 1;
        // Merge completed subtrees: one per trailing zero bit of the chunk count.
        while (total % 2 === 0) {
          const left = this.#stack.pop();
          if (left === undefined) {
            break;
          }
          cv = chainingValue(parentOutput(left, cv));
          total /= 2;
        }
        this.#stack.push(cv);
        this.#chunk = new ChunkState(this.#chunk.counter + 1);
      }
      const take = Math.min(CHUNK_LEN - this.#chunk.length, input.length - at);
      this.#chunk.update(input.subarray(at, at + take));
      at += take;
    }
    return this;
  }

  /** The 32-byte hash of everything given so far. */
  digest(): Uint8Array {
    let output = this.#chunk.output();
    for (let i = this.#stack.length - 1; i >= 0; i -= 1) {
      output = parentOutput(this.#stack[i] ?? new Uint32Array(8), chainingValue(output));
    }
    const root = compress(output.cv, output.block, 0, output.blockLen, output.flags | ROOT);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i += 1) {
      const word = root[i] ?? 0;
      out[4 * i] = word & 0xff;
      out[4 * i + 1] = (word >>> 8) & 0xff;
      out[4 * i + 2] = (word >>> 16) & 0xff;
      out[4 * i + 3] = (word >>> 24) & 0xff;
    }
    return out;
  }
}

export function blake3Hex(input: Uint8Array | string): string {
  return toHex(
    new Blake3()
      .update(typeof input === "string" ? new TextEncoder().encode(input) : input)
      .digest(),
  );
}
