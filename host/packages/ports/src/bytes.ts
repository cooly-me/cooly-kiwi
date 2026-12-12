import { sha256Sync } from "./sha256.js";

/** Byte helpers shared by every port. Only Web APIs, so they run on every platform. */

const HEX = "0123456789abcdef";

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += HEX.charAt(byte >> 4) + HEX.charAt(byte & 15);
  }
  return out;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new RangeError("not lower-case hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) {
    length += part.byteLength;
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/** Compares two strings in time independent of where they differ. */
export function timingSafeEqual(a: string, b: string): boolean {
  return equalBytes(utf8(a), utf8(b));
}

/** Copies a view into a standalone `ArrayBuffer` (platform APIs that take buffers want one). */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return sha256Sync(bytes);
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return toHex(sha256Sync(typeof bytes === "string" ? utf8(bytes) : bytes));
}

/** Big-endian unsigned 64-bit encoding of a non-negative safe integer. */
export function u64(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("u64 takes a non-negative safe integer");
  }
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(value / 2 ** 32));
  view.setUint32(4, value >>> 0);
  return out;
}

/** How a content-addressed key names its bytes. */
export type ContentAlgorithm = "sha256" | "blake3";

/**
 * The algorithm and digest a content-addressed key names, by key family, or `null` for a
 * key that is not content-addressed:
 *
 * - `<…>/<64 hex>.seg`: an engine segment, BLAKE3 (the engine's content ids);
 * - `<…>/<64 hex>`: SHA-256 ({@link putContentAddressed}).
 */
export function contentAddressOf(
  key: string,
): { readonly algorithm: ContentAlgorithm; readonly digest: string } | null {
  const segment = /(?:^|\/)([0-9a-f]{64})\.seg$/.exec(key);
  if (segment?.[1] !== undefined) {
    return { algorithm: "blake3", digest: segment[1] };
  }
  const plain = /(?:^|\/)([0-9a-f]{64})$/.exec(key);
  return plain?.[1] === undefined ? null : { algorithm: "sha256", digest: plain[1] };
}
