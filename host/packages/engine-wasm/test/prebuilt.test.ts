import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- the build scripts are plain JavaScript.
import * as buildScript from "../scripts/build.mjs";
// @ts-expect-error -- the build scripts are plain JavaScript.
import * as fetchScript from "../scripts/fetch.mjs";

interface Manifest {
  readonly sources: string;
  readonly files: Readonly<Record<string, string>>;
}

const build = buildScript as {
  readonly OUTPUTS: readonly string[];
  sourceFingerprint(workspace: string): string;
  writeManifest(directory: string, fields: Record<string, string>): Manifest;
};
const prebuilt = fetchScript as {
  assetName(fingerprint: string, file: string): string;
  holds(directory: string, fingerprint: string): boolean;
  stageAssets(directory: string, target: string): Manifest;
  fetchPrebuilt(options: {
    fingerprint: string;
    version: string;
    directory: string;
    base: string;
    fetchImpl: (url: string) => Promise<Response>;
  }): Promise<Manifest>;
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

/** A build directory with every output and its manifest. */
function buildDirectory(fingerprint: string): string {
  const directory = mkdtempSync(join(scratch, "wasm-"));
  for (const name of build.OUTPUTS) {
    writeFileSync(join(directory, name), `${name} of ${fingerprint}`);
  }
  build.writeManifest(directory, { sources: fingerprint });
  return directory;
}

/** A release server holding the staged assets of `directory`. */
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

  it("stages a build under its asset names and downloads it back, checked", async () => {
    const fingerprint = "a".repeat(64);
    const built = buildDirectory(fingerprint);
    const staged = mkdtempSync(join(scratch, "staged-"));
    expect(prebuilt.stageAssets(built, staged).sources).toBe(fingerprint);
    expect(prebuilt.assetName(fingerprint, "kiwi_build.wasm")).toBe(
      "kiwi-wasm-aaaaaaaaaaaaaaaa-kiwi_build.wasm",
    );
    const target = join(scratch, "fetched");
    expect(prebuilt.holds(target, fingerprint)).toBe(false);
    await prebuilt.fetchPrebuilt({
      fingerprint,
      version: "0.3.0",
      directory: target,
      base: "https://releases.example/",
      fetchImpl: release(staged, "0.3.0"),
    });
    expect(prebuilt.holds(target, fingerprint)).toBe(true);
    expect(readFileSync(join(target, "kiwi_query.wasm"), "utf8")).toBe(
      `kiwi_query.wasm of ${fingerprint}`,
    );
  });

  it("refuses sources no release built, and a file that does not match its manifest", async () => {
    const fingerprint = "b".repeat(64);
    const staged = mkdtempSync(join(scratch, "staged-"));
    prebuilt.stageAssets(buildDirectory(fingerprint), staged);
    const options = {
      fingerprint,
      version: "0.3.0",
      directory: join(scratch, "refused"),
      base: "https://releases.example",
    };
    await expect(
      prebuilt.fetchPrebuilt({
        ...options,
        fingerprint: "c".repeat(64),
        fetchImpl: release(staged, "0.3.0"),
      }),
    ).rejects.toThrow(/no engine build of these sources/);
    writeFileSync(join(staged, prebuilt.assetName(fingerprint, "kiwi_build.wasm")), "tampered");
    await expect(
      prebuilt.fetchPrebuilt({ ...options, fetchImpl: release(staged, "0.3.0") }),
    ).rejects.toThrow(/does not match its manifest/);
    expect(prebuilt.holds(options.directory, fingerprint)).toBe(false);
  });

  it("records each output's SHA-256 in the manifest", () => {
    const fingerprint = "d".repeat(64);
    const directory = buildDirectory(fingerprint);
    const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as Manifest;
    const expected = createHash("sha256")
      .update(readFileSync(join(directory, "kiwi_build.js")))
      .digest("hex");
    expect(manifest.files["kiwi_build.js"]).toBe(expected);
  });
});
