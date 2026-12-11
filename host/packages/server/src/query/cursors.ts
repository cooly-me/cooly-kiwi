import {
  fromHex,
  fromUtf8,
  toArrayBuffer,
  utf8,
  type CorpusClient,
  type Secrets,
} from "@kiwi/ports";
import type { DeploymentConfig } from "../config.js";

/**
 * Sealed cursors. The engine hands a cursor (where a cut read or a literal page stops) out
 * as a plain payload; the server seals it before the caller sees it and opens it again when
 * the caller passes it back as `after`. A sealed cursor is AES-256-GCM over the payload,
 * under a key derived (HKDF-SHA-256) per deployment from its cursor secret, with the
 * cursor's binding as additional data: the principal, the client, and every corpus of the
 * call with the manifest it read. A cursor opened under another principal, client, corpus
 * set or snapshot fails exactly like one that was never issued, and a plain payload is
 * never accepted.
 *
 * The secret is `KIWI_CURSOR_SECRET` when the deployment sets one (at least 32 bytes), else
 * 32 random bytes the primary corpus's coordinator generated once and keeps; after a
 * rotation the coordinator keeps the previous one for a while, and cursors it sealed still
 * open until then.
 */

/** The platform secret a deployment may set for cursors. */
export const CURSOR_SECRET = "KIWI_CURSOR_SECRET";
/** The least bytes a cursor secret has. */
export const CURSOR_SECRET_BYTES = 32;
/** How long this instance uses the keys it derived before it reads the secret again. */
const KEY_TTL_MS = 60_000;

/** What a cursor is bound to. */
export interface CursorBinding {
  readonly principal: string;
  readonly client: string;
  /** Each corpus of the call (by name) with the manifest it read, in the call's order. */
  readonly corpora: readonly { readonly corpus: string; readonly manifest: string }[];
}

/** The deployment's cursor secret is set but too short to seal with. */
export class CursorKeyInvalid extends Error {
  override readonly name = "CursorKeyInvalid";
}

const PREFIX = "kc1.";
const IV_BYTES = 12;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    return null;
  }
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function additionalData(binding: CursorBinding): Uint8Array {
  return utf8(
    JSON.stringify([
      "kiwi-cursor-v1",
      binding.principal,
      binding.client,
      binding.corpora.map((c) => [c.corpus, c.manifest]),
    ]),
  );
}

async function deriveKey(material: Uint8Array, origin: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", toArrayBuffer(material), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(utf8("kiwi-cursor-v1")),
      info: toArrayBuffer(utf8(origin)),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Seals and opens cursors for one deployment. */
export class CursorSeal {
  readonly #secrets: Secrets;
  readonly #config: DeploymentConfig;
  readonly #coordinator: CorpusClient;
  readonly #now: () => number;
  #keys: { at: number; keys: Promise<readonly CryptoKey[]> } | null = null;

  constructor(
    secrets: Secrets,
    config: DeploymentConfig,
    coordinator: CorpusClient,
    now: () => number = Date.now,
  ) {
    this.#secrets = secrets;
    this.#config = config;
    this.#coordinator = coordinator;
    this.#now = now;
  }

  /** The keys cursors open with, the one they are sealed with first. */
  #derive(): Promise<readonly CryptoKey[]> {
    const now = this.#now();
    if (this.#keys === null || now - this.#keys.at > KEY_TTL_MS) {
      const keys = (async () => {
        const set = await this.#secrets.get(CURSOR_SECRET);
        if (set !== null) {
          const material = utf8(set);
          if (material.byteLength < CURSOR_SECRET_BYTES) {
            throw new CursorKeyInvalid(
              `${CURSOR_SECRET} has ${material.byteLength} bytes; it needs ${CURSOR_SECRET_BYTES} or more`,
            );
          }
          return [await deriveKey(material, this.#config.origin)];
        }
        const kept = await this.#coordinator.secret("cursor");
        return Promise.all(
          [kept.current, ...(kept.previous === null ? [] : [kept.previous])].map((hex) =>
            deriveKey(fromHex(hex), this.#config.origin),
          ),
        );
      })();
      this.#keys = { at: now, keys };
      // A failure is not kept: the next cursor reads the secret again.
      keys.catch(() => {
        if (this.#keys?.keys === keys) {
          this.#keys = null;
        }
      });
    }
    return this.#keys.keys;
  }

  /** Forgets the keys, so the next cursor reads the secret again (after a rotation). */
  forget(): void {
    this.#keys = null;
  }

  /** Seals `payload` for `binding`; fails with {@link CursorKeyInvalid} on a short secret. */
  async seal(payload: string, binding: CursorBinding): Promise<string> {
    const [key] = await this.#derive();
    if (key === undefined) {
      throw new CursorKeyInvalid("no cursor key");
    }
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: toArrayBuffer(additionalData(binding)) },
        key,
        toArrayBuffer(utf8(payload)),
      ),
    );
    const out = new Uint8Array(IV_BYTES + sealed.byteLength);
    out.set(iv);
    out.set(sealed, IV_BYTES);
    return `${PREFIX}${base64url(out)}`;
  }

  /** The payload `cursor` seals for `binding`, or `null` for any other string. */
  async open(cursor: string, binding: CursorBinding): Promise<string | null> {
    if (!cursor.startsWith(PREFIX)) {
      return null;
    }
    const bytes = fromBase64url(cursor.slice(PREFIX.length));
    if (bytes === null || bytes.byteLength <= IV_BYTES + 16) {
      return null;
    }
    let keys: readonly CryptoKey[];
    try {
      keys = await this.#derive();
    } catch {
      return null;
    }
    for (const key of keys) {
      try {
        const plain = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: toArrayBuffer(bytes.subarray(0, IV_BYTES)),
            additionalData: toArrayBuffer(additionalData(binding)),
          },
          key,
          toArrayBuffer(bytes.subarray(IV_BYTES)),
        );
        return fromUtf8(new Uint8Array(plain));
      } catch {
        // Another key may have sealed it.
      }
    }
    return null;
  }
}
