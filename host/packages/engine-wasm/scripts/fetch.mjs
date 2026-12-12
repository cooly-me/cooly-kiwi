// Puts the engine's prebuilt wasm modules into `wasm/` without a Rust toolchain. Each Kiwi
// release commit carries `wasm.lock`: the release's version, the fingerprint of the sources
// its modules were built from, and each file's SHA-256. The release publishes the files as
// assets named by that fingerprint; this script downloads them and accepts each only when its
// hash is the one the checkout's own lock records, so the trust is in the tree, never in what
// the download says about itself.
//
//   node scripts/fetch.mjs                     download into wasm/ (nothing to do when it holds
//                                              a build of these sources)
//   node scripts/fetch.mjs --check             after a fresh build: fail when wasm.lock records
//                                              these sources with other hashes
//   node scripts/fetch.mjs --write-lock X.Y.Z  write wasm.lock from a fresh build (the release)
//   node scripts/fetch.mjs --stage DIR         copy a fresh build into DIR under the asset
//                                              names, for the release to upload
//
// Releases are read from https://github.com/cooly-me/cooly-kiwi/releases/download
// (`KIWI_WASM_RELEASES` names another base).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { OUTPUTS, sourceFingerprint } from "./build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const out = resolve(here, "../wasm");
const lockPath = resolve(here, "../wasm.lock");

export const RELEASES = "https://github.com/cooly-me/cooly-kiwi/releases/download";

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HASH = /^[0-9a-f]{64}$/;

/** The asset name of one output for a fingerprint. */
export function assetName(fingerprint, file) {
  return `kiwi-wasm-${fingerprint.slice(0, 16)}-${file}`;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The lock's content, checked: `{version, sources, files}`; `null` when there is none. */
export function readLock(path) {
  if (!existsSync(path)) {
    return null;
  }
  const lock = JSON.parse(readFileSync(path, "utf8"));
  const valid =
    typeof lock === "object" &&
    lock !== null &&
    VERSION.test(lock.version ?? "") &&
    HASH.test(lock.sources ?? "") &&
    OUTPUTS.every((name) => HASH.test(lock.files?.[name] ?? ""));
  if (!valid) {
    throw new Error(`${path} is not a wasm lock`);
  }
  return lock;
}

/** The hashes of the files in `directory`, `null` for a missing one. */
function hashesOf(directory) {
  return Object.fromEntries(
    OUTPUTS.map((name) => {
      const path = join(directory, name);
      return [name, existsSync(path) ? sha256(readFileSync(path)) : null];
    }),
  );
}

/**
 * Whether `directory` holds a build of `fingerprint`: the files the lock records, or a
 * local build of these very sources (its own manifest, written by build.mjs).
 */
export function holds(directory, fingerprint, lock) {
  const hashes = hashesOf(directory);
  const matches = (files) => OUTPUTS.every((name) => hashes[name] === files?.[name]);
  if (lock !== null && lock.sources === fingerprint && matches(lock.files)) {
    return true;
  }
  const manifestPath = join(directory, "manifest.json");
  if (!existsSync(manifestPath)) {
    return false;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  return manifest.sources === fingerprint && matches(manifest.files);
}

async function download(fetchImpl, url) {
  const response = await fetchImpl(url, { redirect: "follow" });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Downloads the files the checkout's lock records for `fingerprint` into `directory`, each
 * accepted only with the lock's SHA-256; throws when the lock does not record these sources.
 */
export async function fetchPrebuilt({ fingerprint, lock, directory, base, fetchImpl }) {
  if (lock === null || lock.sources !== fingerprint) {
    throw new Error(
      `wasm.lock records no released build of these engine sources (fingerprint ${fingerprint.slice(0, 16)}): ` +
        "they are not a release's, so build the modules with Rust instead " +
        "(pnpm --filter @kiwi/engine-wasm build)",
    );
  }
  const release = `${base.replace(/\/+$/, "")}/v${lock.version}`;
  const files = new Map();
  for (const name of OUTPUTS) {
    const bytes = await download(fetchImpl, `${release}/${assetName(fingerprint, name)}`);
    if (bytes === null) {
      throw new Error(`release v${lock.version} lacks ${assetName(fingerprint, name)}`);
    }
    if (sha256(bytes) !== lock.files[name]) {
      throw new Error(`${name} from release v${lock.version} does not match wasm.lock`);
    }
    files.set(name, bytes);
  }
  mkdirSync(directory, { recursive: true });
  for (const [name, bytes] of files) {
    writeFileSync(join(directory, name), bytes);
  }
  const manifest = { sources: fingerprint, release: `v${lock.version}`, files: lock.files };
  writeFileSync(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** The lock of a fresh build in `directory`, for `version`. */
export function lockOf(directory, version) {
  if (!VERSION.test(version)) {
    throw new Error(`${version} is not X.Y.Z`);
  }
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  const files = hashesOf(directory);
  if (OUTPUTS.some((name) => files[name] === null || files[name] !== manifest.files?.[name])) {
    throw new Error(`${directory} does not hold a complete build`);
  }
  return { version, sources: manifest.sources, files };
}

/**
 * Compares a fresh build with the lock: `null` when they agree or the lock records other
 * sources, otherwise the files whose hashes differ.
 */
export function lockMismatch(directory, lock) {
  if (lock === null) {
    return null;
  }
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  if (manifest.sources !== lock.sources) {
    return null;
  }
  const files = hashesOf(directory);
  const differ = OUTPUTS.filter((name) => files[name] !== lock.files[name]);
  return differ.length === 0 ? null : differ;
}

/** Copies a build into `target` under the asset names a release carries. */
export function stageAssets(directory, target) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  mkdirSync(target, { recursive: true });
  for (const name of OUTPUTS) {
    copyFileSync(join(directory, name), join(target, assetName(manifest.sources, name)));
  }
  return manifest;
}

function argument(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1) {
    return null;
  }
  const value = process.argv[index + 1];
  if (value === undefined) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

async function main() {
  const stage = argument("--stage");
  if (stage !== null) {
    const manifest = stageAssets(out, resolve(stage));
    process.stdout.write(`staged the build of ${manifest.sources.slice(0, 16)} in ${stage}\n`);
    return;
  }
  const version = argument("--write-lock");
  if (version !== null) {
    const lock = lockOf(out, version);
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    process.stdout.write(`wrote wasm.lock: v${version}, sources ${lock.sources.slice(0, 16)}\n`);
    return;
  }
  const lock = readLock(lockPath);
  if (process.argv.includes("--check")) {
    const differ = lockMismatch(out, lock);
    if (differ !== null) {
      throw new Error(
        `a fresh build of the sources wasm.lock records differs from it in ${differ.join(", ")}`,
      );
    }
    process.stdout.write(
      lock === null || lock.sources !== sourceFingerprint(root)
        ? "wasm.lock records other sources; nothing to compare\n"
        : "the fresh build matches wasm.lock\n",
    );
    return;
  }
  const fingerprint = sourceFingerprint(root);
  if (holds(out, fingerprint, lock)) {
    process.stdout.write(`wasm/ already holds the build of ${fingerprint.slice(0, 16)}\n`);
    return;
  }
  await fetchPrebuilt({
    fingerprint,
    lock,
    directory: out,
    base: process.env.KIWI_WASM_RELEASES ?? RELEASES,
    fetchImpl: (url, init) => globalThis.fetch(url, init),
  });
  process.stdout.write(
    `downloaded the engine build ${fingerprint.slice(0, 16)} of v${lock.version}\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`fetch: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
