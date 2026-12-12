import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- the build script is plain JavaScript.
import { bundle } from "../build.mjs";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-bundle-"));
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the bundled Node entry", () => {
  it("runs as `node` with a data directory and serves HTTP", async () => {
    const entry = join(root, "dist", "kiwi-node.mjs");
    const components = join(root, "dist", "components.mjs");
    await (bundle as (entry: string, outfile: string) => Promise<unknown>)(
      here("../src/bin.ts"),
      entry,
    );
    await (bundle as (entry: string, outfile: string) => Promise<unknown>)(
      here("./fake-components.ts"),
      components,
    );
    const child = spawn(process.execPath, [entry, "--port", "0"], {
      env: {
        PATH: process.env.PATH,
        KIWI_ORIGIN: "http://localhost:8787",
        KIWI_FORGE: "none",
        KIWI_DATA_DIR: join(root, "data"),
        KIWI_COMPONENTS: components,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const match = /listening on [^:]+:(\d+)/.exec(stderr);
          if (match?.[1] !== undefined) {
            resolve(Number(match[1]));
          }
        });
        child.once("exit", (code) => reject(new Error(`exited ${code}: ${stderr}`)));
      });
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(await health.json()).toEqual({ ok: true });
      const metadata = await fetch(
        `http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`,
      );
      expect(await metadata.json()).toMatchObject({ resource: "http://localhost:8787/mcp" });
    } finally {
      child.kill("SIGTERM");
    }
  }, 60_000);
});
