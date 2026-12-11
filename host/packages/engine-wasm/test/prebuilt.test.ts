import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- the build scripts are plain JavaScript.
import * as buildScript from "../scripts/build.mjs";
// @ts-expect-error -- the build scripts are plain JavaScript.
import * as fetchScript from "../scripts/fetch.mjs";

interface Lock {
  readonly version: string;
  readonly sources: string;
  readonly files: Readonly<Record<string, string>>;
}

const build = buildScript as {
  readonly OUTPUTS: readonly string[];
  sourceFingerprint(workspace: string): string;
  writeManifest(directory: string, fields: Record<string, string>): unknown;
};
const prebuilt = fetchScript as {
  assetName(fingerprint: string, file: string): string;
  readLock(path: string): Lock | null;
  holds(directory: string, fingerprint: string, lock: Lock | null): boolean;
  lockOf(directory: string, version: string): Lock;
  lockMismatch(directory: string, lock: Lock | null): string[] | null;
  stageAssets(directory: string, target: string): unknown;
  fetchPrebuilt(options: {
    fingerprint: string;
    lock: Lock | null;
    directory: string;
    base: string;
    fetchImpl: (url: string) => Promise<Response>;
  }): Promise<unknown>;
};

const scratch = mkdtempSync(join(tmpdir(), "kiwi-wasm-prebuilt-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A workspace with kiwi-wasm, one dependency, and a crate it does not use. */
function workspace(): string {
  const root = mkdtempSync(join(scratch, "ws-"));
  write(join(root, "Cargo.toml"), '[workspace]\nrust-version = "1.95"\n');
  write(join(root, "Cargo.lock"), "# lock\n");
  write(join(root, "crates/kiwi-wasm/Cargo.toml"), "[dependencies]\nkiwi-core.workspace = true\n");
  write(join(root, "crates/kiwi-wasm/src/lib.rs"), "pub fn a() {}\n");
  write(join(root, "crates/kiwi-wasm/tests/t.rs"), "#[test] fn t() {}\n");
  write(join(root, "crates/kiwi-core/Cargo.toml"), "[package]\n");
  write(join(root, "crates/kiwi-core/src/lib.rs"), "pub fn core() {}\n");
  write(join(root, "crates/kiwi-cli/src/main.rs"), "fn main() {}\n");
  return root;
}

/** A fresh build directory with every output and its manifest. */
function buildDirectory(fingerprint: string, flavour = ""): string {
  const directory = mkdtempSync(join(scratch, "wasm-"));
  for (const name of build.OUTPUTS) {
    writeFileSync(join(directory, name), `${name} of ${fingerprint}${flavour}`);
  }
  build.writeManifest(directory, { sources: fingerprint });
  return directory;
}

/** A release server holding the staged assets of `staged` under `v<version>`. */
function release(staged: string, version: string): (url: string) => Promise<Response> {
  return async (url: string) => {
    const prefix = `https://releases.example/v${version}/`;
    if (!url.startsWith(prefix)) {
      return new Response(null, { status: 404 });
    }
    try {
      return new Response(readFileSync(join(staged, url.slice(prefix.length))));
    } catch {
      return new Response(null, { status: 404 });
    }
  };
}

function releaseOf(fingerprint: string): { built: string; staged: string; lock: Lock } {
  const built = buildDirectory(fingerprint);
  const staged = mkdtempSync(join(scratch, "staged-"));
  prebuilt.stageAssets(built, staged);
  return { built, staged, lock: prebuilt.lockOf(built, "0.3.0") };
}

describe("the engine's prebuilt modules", () => {
  it("fingerprints the sources kiwi-wasm is built from, and nothing else", () => {
    const root = workspace();
    const first = build.sourceFingerprint(root);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(build.sourceFingerprint(root)).toBe(first);
    write(join(root, "crates/kiwi-cli/src/main.rs"), "fn main() { println!() }\n");
    write(join(root, "crates/kiwi-wasm/tests/t.rs"), "#[test] fn u() {}\n");
    expect(build.sourceFingerprint(root)).toBe(first);
    write(join(root, "crates/kiwi-core/src/lib.rs"), "pub fn core2() {}\n");
    expect(build.sourceFingerprint(root)).not.toBe(first);
  });

  it("downloads a release's files and accepts them by the checkout's lock", async () => {
    const fingerprint = "a".repeat(64);
    const { staged, lock } = releaseOf(fingerprint);
    expect(lock.version).toBe("0.3.0");
    expect(prebuilt.assetName(fingerprint, "kiwi_build.wasm")).toBe(
      "kiwi-wasm-aaaaaaaaaaaaaaaa-kiwi_build.wasm",
    );
    const target = join(scratch, "fetched");
    expect(prebuilt.holds(target, fingerprint, lock)).toBe(false);
    await prebuilt.fetchPrebuilt({
      fingerprint,
      lock,
      directory: target,
      base: "https://releases.example/",
      fetchImpl: release(staged, "0.3.0"),
    });
    expect(prebuilt.holds(target, fingerprint, lock)).toBe(true);
    expect(readFileSync(join(target, "kiwi_query.wasm"), "utf8")).toBe(
      `kiwi_query.wasm of ${fingerprint}`,
    );
  });

  it("refuses sources the lock does not record, and any file the lock does not hash", async () => {
    const fingerprint = "b".repeat(64);
    const { staged, lock } = releaseOf(fingerprint);
    const options = {
      fingerprint,
      directory: join(scratch, "refused"),
      base: "https://releases.example",
      fetchImpl: release(staged, "0.3.0"),
    };
    await expect(prebuilt.fetchPrebuilt({ ...options, lock: null })).rejects.toThrow(
      /records no released build/,
    );
    await expect(
      prebuilt.fetchPrebuilt({ ...options, fingerprint: "c".repeat(64), lock }),
    ).rejects.toThrow(/records no released build/);
    // A release whose assets were replaced, however consistent with each other.
    prebuilt.stageAssets(buildDirectory(fingerprint, " forged"), staged);
    await expect(prebuilt.fetchPrebuilt({ ...options, lock })).rejects.toThrow(
      /does not match wasm.lock/,
    );
    expect(prebuilt.holds(options.directory, fingerprint, lock)).toBe(false);
  });

  it("checks a fresh build against the lock of the same sources only", () => {
    const fingerprint = "d".repeat(64);
    const { built, lock } = releaseOf(fingerprint);
    expect(prebuilt.lockMismatch(built, lock)).toBeNull();
    expect(prebuilt.lockMismatch(built, null)).toBeNull();
    expect(prebuilt.lockMismatch(buildDirectory("e".repeat(64)), lock)).toBeNull();
    expect(prebuilt.lockMismatch(buildDirectory(fingerprint, " drifted"), lock)).toEqual([
      ...build.OUTPUTS,
    ]);
    const lockPath = join(scratch, "wasm.lock");
    writeFileSync(lockPath, JSON.stringify(lock));
    expect(prebuilt.readLock(lockPath)).toEqual(lock);
    writeFileSync(lockPath, JSON.stringify({ ...lock, version: "latest" }));
    expect(() => prebuilt.readLock(lockPath)).toThrow(/is not a wasm lock/);
    expect(prebuilt.readLock(join(scratch, "none.lock"))).toBeNull();
  });
});
