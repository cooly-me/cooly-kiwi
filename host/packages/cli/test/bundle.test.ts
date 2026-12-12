import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- the build script is plain JavaScript.
import { bundleCli } from "../build.mjs";

const root = mkdtempSync(join(tmpdir(), "kiwi-cli-bundle-"));
const entry = join(root, "dist", "kiwi.mjs");
const packageVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the published CLI", () => {
  it("is one executable module with the engine's modules beside it", async () => {
    await (bundleCli as (outfile: string) => Promise<void>)(entry);
    expect(readFileSync(entry, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(existsSync(join(root, "wasm", "kiwi_build.wasm"))).toBe(true);
    const version = spawnSync(process.execPath, [entry, "--version"], { encoding: "utf8" });
    expect(version.stdout.trim()).toBe(packageVersion);
    const unknown = spawnSync(process.execPath, [entry, "deploy"], { encoding: "utf8" });
    expect(unknown.status).toBe(2);
  }, 60_000);

  it("serves a Node deployment from an env file with the bundled engine", async () => {
    const envFile = join(root, "kiwi.env");
    writeFileSync(
      envFile,
      [
        "KIWI_ORIGIN=http://localhost:8787",
        "KIWI_FORGE=none",
        `KIWI_DATA_DIR=${join(root, "data")}`,
        "KIWI_EMBEDDER=openai",
        "KIWI_EMBED_URL=http://127.0.0.1:9/v1",
        "KIWI_EMBED_MODEL=test-embedder",
        "KIWI_EMBED_DIMENSIONS=8",
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, [entry, "serve", "--env-file", envFile, "--port", "0"], {
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "pipe"],
    });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const match = /listening on [^:]+:(\d+)/.exec(stderr);
          if (match?.[1] !== undefined) resolve(Number(match[1]));
        });
        child.once("exit", (code) => reject(new Error(`exited ${code}: ${stderr}`)));
      });
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(await health.json()).toEqual({ ok: true });
    } finally {
      child.kill("SIGTERM");
    }
  }, 60_000);
});
