import { base64Decode } from "./bytes.js";
import { ConnectError } from "./errors.js";

/**
 * GitHub issues App private keys as PKCS#1 (`BEGIN RSA PRIVATE KEY`); WebCrypto imports
 * only PKCS#8. This wraps a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo:
 *
 *   SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING { pkcs1 } }
 */
const RSA_ALGORITHM_IDENTIFIER: readonly number[] = Object.freeze([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function derNode(tag: number, content: Uint8Array): Uint8Array {
  const length = derLength(content.length);
  const out = new Uint8Array(1 + length.length + content.length);
  out[0] = tag;
  out.set(length, 1);
  out.set(content, 1 + length.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pemBody(pem: string, label: string): Uint8Array<ArrayBuffer> | null {
  const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem);
  if (match?.[1] === undefined) return null;
  return base64Decode(match[1].replace(/\s+/g, ""));
}

export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const info = derNode(
    0x30,
    concat(version, Uint8Array.from(RSA_ALGORITHM_IDENTIFIER), derNode(0x04, pkcs1)),
  );
  return Uint8Array.from(info);
}

/** Imports a GitHub App private key (PKCS#1 or PKCS#8 PEM) for RS256 signing. */
export async function importRsaPrivateKey(pem: string): Promise<CryptoKey> {
  const pkcs1 = pemBody(pem, "RSA PRIVATE KEY");
  const pkcs8 = pkcs1 !== null ? pkcs1ToPkcs8(pkcs1) : pemBody(pem, "PRIVATE KEY");
  if (pkcs8 === null) {
    throw new ConnectError("invalid_request", "the GitHub App private key is not a PEM key");
  }
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      pkcs8,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new ConnectError("invalid_request", "the GitHub App private key cannot be imported");
  }
}
