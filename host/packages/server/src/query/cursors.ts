import { fromUtf8, toArrayBuffer, utf8, type Secrets } from "@kiwi/ports";
import { FORGE_SECRETS, type DeploymentConfig } from "../config.js";

/**
 * Sealed cursors. The engine hands a cursor (where a cut read or a literal page stops) out
 * as a plain payload; the server seals it before the caller sees it and opens it again when
 * the caller passes it back as `after`. A sealed cursor is AES-256-GCM over the payload,
 * under a key derived (HKDF-SHA-256) per deployment from a platform secret, with the
 * cursor's binding as additional data: the principal, the client, and every corpus of the
 * call with the manifest it read. A cursor opened under another principal, client, corpus
 * set or snapshot fails exactly like one that was never issued, and a plain payload is
 * never accepted.
 */

/** The secret a deployment may set for cursors alone; otherwise its forge's key is used. */
export const CURSOR_SECRET = "KIWI_CURSOR_SECRET";

/** What a cursor is bound to. */
export interface CursorBinding {
  readonly principal: string;
  readonly client: string;
  /** Each corpus of the call (by name) with the manifest it read, in the call's order. */
  readonly corpora: readonly { readonly corpus: string; readonly manifest: string }[];
}

/** A cursor could not be sealed: the deployment holds no secret to derive its key from. */
export class CursorKeyMissing extends Error {
  override readonly name = "CursorKeyMissing";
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

/**
 * Seals and opens cursors for one deployment. The key is derived once per instance, on
 * first use, from {@link CURSOR_SECRET} or else the forge's private key.
 */
export class CursorSeal {
  readonly #secrets: Secrets;
  readonly #config: DeploymentConfig;
  #key: Promise<CryptoKey | null> | null = null;

  constructor(secrets: Secrets, config: DeploymentConfig) {
    this.#secrets = secrets;
    this.#config = config;
  }

  #derive(): Promise<CryptoKey | null> {
    this.#key ??= (async () => {
      const forgeSecret =
        this.#config.forge.kind === "connect"
          ? FORGE_SECRETS.connectKey
          : this.#config.forge.kind === "github-app"
            ? FORGE_SECRETS.appKey
            : null;
      const material =
        (await this.#secrets.get(CURSOR_SECRET)) ??
        (forgeSecret === null ? null : await this.#secrets.get(forgeSecret));
      if (material === null || material === "") {
        return null;
      }
      const base = await crypto.subtle.importKey(
        "raw",
        toArrayBuffer(utf8(material)),
        "HKDF",
        false,
        ["deriveKey"],
      );
      return crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: toArrayBuffer(utf8("kiwi-cursor-v1")),
          info: toArrayBuffer(utf8(this.#config.origin)),
        },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    return this.#key;
  }

  /** Seals `payload` for `binding`; fails with {@link CursorKeyMissing} without a secret. */
  async seal(payload: string, binding: CursorBinding): Promise<string> {
    const key = await this.#derive();
    if (key === null) {
      throw new CursorKeyMissing(
        `continuing an answer needs a key: set the ${CURSOR_SECRET} secret (32 random bytes or more)`,
      );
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
    const key = await this.#derive();
    if (bytes === null || bytes.byteLength <= IV_BYTES + 16 || key === null) {
      return null;
    }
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
      return null;
    }
  }
}
