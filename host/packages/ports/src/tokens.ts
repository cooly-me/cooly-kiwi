import { sha256Hex, toHex } from "./bytes.js";
import type { Random } from "./clock.js";

/**
 * Kiwi tokens: `kiwi_<id>_<secret>`, `id` 24 lower-case hex characters, `secret` 43
 * base64url characters (32 random bytes). The token is shown once; the coordinator stores
 * only `SHA-256(secret)` under the id.
 */
export interface MintedToken {
  readonly id: string;
  readonly token: string;
  readonly secretHash: string;
}

export function mintToken(random: Random): MintedToken {
  const id = toHex(random.bytes(12));
  const secret = base64url(random.bytes(32));
  return { id, token: `kiwi_${id}_${secret}`, secretHash: sha256Hex(secret) };
}

/** Splits a presented token; `null` when it is not a Kiwi token. */
export function parseToken(token: string): { id: string; secretHash: string } | null {
  const match = /^kiwi_([0-9a-f]{24})_([A-Za-z0-9_-]{43})$/.exec(token);
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  return { id: match[1], secretHash: sha256Hex(match[2]) };
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
