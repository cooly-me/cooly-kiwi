// Node types declare Web Crypto's key under `webcrypto`; the connect client, which also runs
// on Workers, names the global (which Node 22 has).
declare global {
  type CryptoKey = import("node:crypto").webcrypto.CryptoKey;
  var CryptoKey: typeof import("node:crypto").webcrypto.CryptoKey;
}

export {};
