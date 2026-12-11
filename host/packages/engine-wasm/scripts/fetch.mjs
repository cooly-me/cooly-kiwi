// Puts the engine's prebuilt wasm modules into `wasm/` without a Rust toolchain: each Kiwi
// release carries the files `scripts/build.mjs` writes as assets named by the sources'
// fingerprint, and this script downloads the ones whose fingerprint matches the checkout.
//
//   node scripts/fetch.mjs              download into wasm/ (nothing to do when it matches)
//   node scripts/fetch.mjs --stage DIR  copy a fresh build's wasm/ into DIR under the asset
//                                       names, for the release workflow to upload
//
// The release is `v<version>` of this package, at
// https://github.com/cooly-me/cooly-kiwi/releases/download (`KIWI_WASM_RELEASES` names
// another base). Each file is checked against the SHA-256 the release's manifest lists.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";
import { OUTPUTS, sourceFingerprint } from "./build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const out = resolve(here, "../wasm");

export const RELEASES = "https://github.com/cooly-me/cooly-kiwi/releases/download";

/** The asset name of one output (or of the manifest) for a fingerprint. */
export function assetName(fingerprint, file) {
  return `kiwi-wasm-${fingerprint.slice(0, 16)}-${file}`;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function packageVersion() {
  return JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version;
}

/** Whether `directory` already holds a complete build of `fingerprint`. */
export function holds(directory, fingerprint) {
  const path = join(directory, "manifest.json");
  if (!existsSync(path)) {
    return false;
  }
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  return (
    manifest.sources === fingerprint &&
    OUTPUTS.every(
      (name) =>
        existsSync(join(directory, name)) &&
        sha256(readFileSync(join(directory, name))) === manifest.files?.[name],
    )
  );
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
 * Downloads the release's files for `fingerprint` into `directory`, checking each against
 * the release's manifest; throws when the release has no build of these sources.
 */
export async function fetchPrebuilt({ fingerprint, version, directory, base, fetchImpl }) {
  const release = `${base.replace(/\/+$/, "")}/v${version}`;
  const manifestBytes = await download(
    fetchImpl,
    `${release}/${assetName(fingerprint, "manifest.json")}`,
  );
  if (manifestBytes === null) {
    throw new Error(
      `release v${version} has no engine build of these sources (fingerprint ${fingerprint.slice(0, 16)}): ` +
        "they differ from every released build, so build the modules with Rust instead " +
        "(pnpm --filter @kiwi/engine-wasm build)",
    );
  }
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  if (manifest.sources !== fingerprint) {
    throw new Error(`the release's manifest is for other sources (${manifest.sources})`);
  }
  const files = new Map();
  for (const name of OUTPUTS) {
    const bytes = await download(fetchImpl, `${release}/${assetName(fingerprint, name)}`);
    if (bytes === null) {
      throw new Error(`release v${version} lacks ${assetName(fingerprint, name)}`);
    }
    if (sha256(bytes) !== manifest.files?.[name]) {
      throw new Error(`${name} from release v${version} does not match its manifest`);
    }
    files.set(name, bytes);
  }
  mkdirSync(directory, { recursive: true });
  for (const [name, bytes] of files) {
    writeFileSync(join(directory, name), bytes);
  }
  writeFileSync(join(directory, "manifest.json"), manifestBytes);
  return manifest;
}

/** Copies a build into `target` under the asset names a release carries. */
export function stageAssets(directory, target) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  mkdirSync(target, { recursive: true });
  for (const name of [...OUTPUTS, "manifest.json"]) {
    copyFileSync(join(directory, name), join(target, assetName(manifest.sources, name)));
  }
  return manifest;
}

async function main() {
  const stage = process.argv.indexOf("--stage");
  if (stage !== -1) {
    const target = process.argv[stage + 1];
    if (target === undefined) {
      throw new Error("--stage needs a directory");
    }
    const manifest = stageAssets(out, resolve(target));
    process.stdout.write(`staged the build of ${manifest.sources.slice(0, 16)} in ${target}\n`);
    return;
  }
  const fingerprint = sourceFingerprint(root);
  if (holds(out, fingerprint)) {
    process.stdout.write(`wasm/ already holds the build of ${fingerprint.slice(0, 16)}\n`);
    return;
  }
  const version = packageVersion();
  await fetchPrebuilt({
    fingerprint,
    version,
    directory: out,
    base: process.env.KIWI_WASM_RELEASES ?? RELEASES,
    fetchImpl: (url, init) => globalThis.fetch(url, init),
  });
  process.stdout.write(`downloaded the engine build ${fingerprint.slice(0, 16)} of v${version}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`fetch: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
