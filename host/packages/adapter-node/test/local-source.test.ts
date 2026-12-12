import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBuildModule, loadQueryModule } from "@kiwi/engine-wasm/node";
import { TOOL_NAMES } from "@kiwi/server";
import { connectSession, type McpTestSession, type SessionToolAnswer } from "@kiwi/server/testing";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- the build script is plain JavaScript.
import { bundle } from "../build.mjs";
import { UsageError, localSource } from "../src/cli.js";
import {
  ARCHIVE_BATCH_FILES,
  GitRepository,
  LocalSourceError,
  gitEnvironment,
  openFailure,
} from "../src/git-source.js";
import { wasmNodeComponents } from "../src/main.js";
import { KiwiNode } from "../src/serve.js";

const root = mkdtempSync(join(tmpdir(), "kiwi-node-local-"));
const cleanup: (() => Promise<void> | void)[] = [];

afterAll(async () => {
  for (const step of cleanup.reverse()) await step();
  rmSync(root, { recursive: true, force: true });
});

/** A knowledge base as the template lays it out: a person, an agent, a restricted section. */
const FILES: Readonly<Record<string, string>> = {
  KIWIOWNERS: "* label=internal owner=@ada\n/vision.md label=public\n",
  ".kiwi/kiwi.toml": '[corpus]\nnamespace = "kb"\n',
  ".kiwi/principals.yaml": [
    "principals:",
    "  - id: ada",
    "    groups: [leads]",
    "    sso: true",
    "    github: 583231",
    "  - id: docs-bot",
    "    kind: agent",
    "    owner: ada",
    "clients:",
    "  - id: cli",
    "    admin: true",
    "admins: [ada]",
    "",
  ].join("\n"),
  ".kiwi/policy.cedar": [
    'permit (principal, action == Kiwi::Action::"read", resource) when { resource.label == "public" };',
    'permit (principal, action == Kiwi::Action::"read", resource) when { resource.label == "internal" && (principal.kind == "person" || principal.kind == "agent") };',
    'permit (principal, action == Kiwi::Action::"read", resource) when { resource.label == "restricted" && principal.kind == "person" && context.channel == "oauth" && principal.groups.containsAny(resource.groups) };',
    "",
  ].join("\n"),
  ".kiwi/policy.tests.yaml": "tests: []\n",
  "vision.md":
    "---\nid: VISION\n---\n# Vision {#vision}\n\nThe knowledge base answers agents with citations.\n",
  "product/rollout/prd.md": [
    "---",
    "id: PRD-001",
    "---",
    "# Rollout {#rollout}",
    "",
    "## Goals {#goals}",
    "",
    "Every agent answers from the knowledge base, quoting the section it read.",
    "",
    "## Budget {#budget label=restricted groups=leads}",
    "",
    "The hosting budget is only for leads, signed in.",
    "",
  ].join("\n"),
};

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Kiwi Test",
      "-c",
      "user.email=test@kiwi.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: dir, encoding: "utf8" },
  ).trim();
}

/** A new repository holding `files`, committed; answers its path. */
function repository(name: string, files: Readonly<Record<string, string>> = FILES): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  commit(dir, files, "init");
  return dir;
}

function commit(dir: string, files: Readonly<Record<string, string>>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "--", ...Object.keys(files));
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

/** Calls `tool` until the session's deployment serves `commit` (the first build, a rebuild). */
async function servedAt(
  session: McpTestSession,
  commit: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<SessionToolAnswer> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const answer = await session.tool(tool, args);
    if (!answer.isError && answer.json?.snapshot === commit) return answer;
    if (answer.isError) expect(answer.structured?.error).toBe("no_snapshot");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${commit} was not served`);
}

const ids = (answer: SessionToolAnswer): string[] =>
  ((answer.json?.results ?? answer.json?.atoms ?? []) as { id: string }[]).map((r) => r.id);

describe("a local repository as the source", () => {
  it("is a Git repository's top directory", async () => {
    const dir = repository("top");
    expect((await GitRepository.open(dir)).path).toBe(realpathSync(dir));
    mkdirSync(join(dir, "inner"));
    await expect(GitRepository.open(join(dir, "inner"))).rejects.toThrow(LocalSourceError);
    const plain = join(root, "plain");
    mkdirSync(plain);
    await expect(GitRepository.open(plain)).rejects.toThrow(/not in a Git repository/);
    await expect(GitRepository.open(join(root, "missing"))).rejects.toThrow(/does not exist/);
  });

  it("reads commits, trees, blobs and comparisons as a build needs them", async () => {
    const dir = repository("reads");
    const source = await GitRepository.open(dir);
    const first = (await source.head()) ?? "";
    const tree = await source.tree((await source.commit(first)).tree);
    const vision = tree.find((entry) => entry.path === "vision.md");
    expect(vision?.type).toBe("blob");
    expect(new TextDecoder().decode(await source.blob(vision?.sha ?? ""))).toBe(FILES["vision.md"]);
    const archived = [];
    for await (const file of source.archive(first, (path) => path.endsWith(".md"))) {
      archived.push(file.path);
    }
    expect(archived.sort()).toEqual(["product/rollout/prd.md", "vision.md"]);
    const second = commit(dir, { "notes.md": "# Notes\n\nA note.\n" }, "notes");
    expect(await source.branch()).toBe(second);
    expect(await source.compare(first, second)).toEqual({
      status: "ahead",
      commits: [second],
      files: ["notes.md"],
    });
    expect((await source.compare(second, first)).status).toBe("behind");
    expect((await source.compare(first, first)).status).toBe("identical");
    expect((await source.compare("0".repeat(40), second)).status).toBe("diverged");
  });

  it("says why a repository cannot be served", async () => {
    const bare = join(root, "bare.git");
    git(root, "init", "-q", "--bare", bare);
    await expect(GitRepository.open(bare)).rejects.toThrow(/is a bare repository/);
    expect(openFailure("/srv/kb", "fatal: detected dubious ownership in repository").message).toBe(
      "git refuses /srv/kb: another user owns it. If you trust it, run " +
        "git config --global --add safe.directory /srv/kb",
    );
    expect(openFailure("/srv/kb", "fatal: not a git repository").message).toContain("git init");
  });

  it("runs git on the served repository whatever GIT_* variables the process inherits", async () => {
    const dir = repository("env");
    const other = repository("elsewhere", { "other.md": "# Other\n" });
    expect(gitEnvironment({ GIT_DIR: "/x", GIT_INDEX_FILE: "/y", PATH: "/bin" })).toEqual({
      PATH: "/bin",
      LC_ALL: "C",
    });
    const head = git(dir, "rev-parse", "HEAD");
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      const source = await GitRepository.open(dir);
      expect(await source.head()).toBe(head);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("reads archives in bounded batches, and refuses a blob larger than a document", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < ARCHIVE_BATCH_FILES * 2 + 3; i++) {
      files[`notes/n${i}.md`] = `# Note ${i}\n`;
    }
    files["huge.md"] = `# Huge\n${"x".repeat(10 * 1024 * 1024)}\n`;
    const dir = repository("batches", files);
    const source = await GitRepository.open(dir);
    const head = (await source.head()) ?? "";
    const read: string[] = [];
    for await (const file of source.archive(head, (path) => path.endsWith(".md"))) {
      read.push(file.path);
    }
    // Every note, in batches; the oversized file is left for `blob`, which refuses it.
    expect(read.filter((path) => path.startsWith("notes/"))).toHaveLength(
      ARCHIVE_BATCH_FILES * 2 + 3,
    );
    expect(read).not.toContain("huge.md");
    const huge = (await source.tree((await source.commit(head)).tree)).find(
      (entry) => entry.path === "huge.md",
    );
    await expect(source.blob(huge?.sha ?? "")).rejects.toThrow(/larger than a document/);
  });

  it("defaults the data directory and origin, and takes one way to name it", () => {
    const local = localSource({}, "/srv/kb", 8787);
    expect(local?.env).toMatchObject({
      KIWI_SOURCE: "/srv/kb",
      KIWI_DATA_DIR: join("/srv/kb", ".kiwi", "build", "serve"),
      KIWI_ORIGIN: "http://localhost:8787",
    });
    expect(localSource({ KIWI_DATA_DIR: "/var/lib/kiwi" }, "/srv/kb", 0)?.env.KIWI_DATA_DIR).toBe(
      "/var/lib/kiwi",
    );
    expect(localSource({}, undefined, 8787)).toBeNull();
    expect(() => localSource({ KIWI_SOURCE: "/a" }, "/b", 8787)).toThrow(UsageError);
  });

  it("serves a stdio session before, at and after each build of the checked-out commit", async () => {
    const dir = repository("served");
    const [module, queryModule] = await Promise.all([loadBuildModule(), loadQueryModule()]);
    const env = localSource({}, dir, 8787)?.env ?? {};
    const node = await KiwiNode.create({
      env,
      dataDir: env.KIWI_DATA_DIR ?? "",
      components: wasmNodeComponents({ module, queryModule }),
    });
    cleanup.push(() => node.stop());
    expect(node.config.forge).toEqual({ kind: "none" });
    // The session opens before anything is built, and answers.
    const session = await connectSession(await node.server.stdio("ada", "cli", () => undefined));
    cleanup.push(() => session.close());
    expect((await session.initialize()).result?.serverInfo).toMatchObject({ name: "kiwi" });
    const before = await session.tool("kiwi_search", { queries: ["agents"] });
    expect(before.structured).toMatchObject({ error: "no_snapshot" });
    // It names the local repository, never the server's path to it.
    expect(before.text).toContain("local repository");
    expect(before.text).not.toContain(dir);
    // A session the node serves over stdio is told when its tool list changes: Ada
    // administers through `cli`, which the first snapshot reveals, before she calls anything.
    const input = new PassThrough();
    const output = new PassThrough();
    const methods: string[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const message = JSON.parse(line) as { method?: string };
        if (message.method !== undefined) methods.push(message.method);
      }
    });
    const served = node.serveStdio("ada", "cli", { input, output });
    cleanup.push(() => served.close());
    const send = (message: object) => input.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    node.run();
    for (
      let wait = 0;
      wait < 200 && !methods.includes("notifications/tools/list_changed");
      wait++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(methods).toContain("notifications/tools/list_changed");
    const head = git(dir, "rev-parse", "HEAD");
    const found = await servedAt(session, head, "kiwi_search", { queries: ["citations"] });
    expect(ids(found)).toContain("vision");
    // The restricted section is hidden over stdio, as from an agent's token.
    const read = await session.tool("kiwi_read", {
      ids: ["product/rollout/prd#budget", "PRD-001"],
    });
    expect(read.json?.not_found).toEqual(["product/rollout/prd#budget"]);
    expect(JSON.stringify(read.json)).not.toContain("hosting budget");
    // Proposals are off, and say why.
    const propose = await session.tool("kiwi_propose", {
      changes: [{ path: "x.md", content: "# X\n" }],
      rationale: "test",
      title: "test",
    });
    expect(propose.structured).toMatchObject({ error: "not_enabled" });
    expect(propose.text).not.toContain(dir);
    // A new commit is built and served to the same session.
    const next = commit(dir, { "notes.md": "# Notes\n\nA zyxwv note.\n" }, "notes");
    const rebuilt = await servedAt(session, next, "kiwi_search", { queries: ["zyxwv"] });
    expect(ids(rebuilt)).toEqual(["notes"]);
  }, 60_000);

  it("runs as `kiwi-node --stdio --corpus <dir>`, an MCP server for one person", async () => {
    const dir = repository("process");
    const entry = join(root, "dist", "kiwi-node.mjs");
    await (bundle as (entry: string, outfile: string) => Promise<unknown>)(
      fileURLToPath(new URL("../src/bin.ts", import.meta.url)),
      entry,
    );
    const child = spawn(
      process.execPath,
      [entry, "--stdio", "--corpus", dir, "--principal", "ada"],
      {
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    cleanup.push(() => void child.kill("SIGTERM"));
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const answers = new Map<number, Record<string, unknown>>();
    let buffered = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line) as { id?: number; result?: Record<string, unknown> };
        if (typeof message.id === "number") answers.set(message.id, message.result ?? {});
      }
    });
    let id = 0;
    const call = async (method: string, params: Record<string, unknown> = {}) => {
      id += 1;
      const asked = id;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: asked, method, params })}\n`);
      for (let wait = 0; wait < 600 && !answers.has(asked); wait++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const answer = answers.get(asked);
      if (answer === undefined) throw new Error(`no answer to ${method}: ${stderr}`);
      return answer;
    };
    const init = await call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.serverInfo).toMatchObject({ name: "kiwi" });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    const listed = (await call("tools/list")).tools as { name: string }[];
    // Ada administers through `cli`, so kiwi_admin joins the list once a snapshot says so.
    expect(
      listed
        .map((tool) => tool.name)
        .filter((name) => name !== "kiwi_admin")
        .sort(),
    ).toEqual([...TOOL_NAMES].sort());
    const text = (result: Record<string, unknown>): Record<string, unknown> => {
      const raw = (result.content as { text?: string }[] | undefined)?.[0]?.text ?? "";
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return {};
      }
    };
    let search: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 300; attempt++) {
      search = await call("tools/call", {
        name: "kiwi_search",
        arguments: { queries: ["citations"] },
      });
      if (search.isError !== true) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(text(search).snapshot).toBe(git(dir, "rev-parse", "HEAD"));
    const read = await call("tools/call", { name: "kiwi_read", arguments: { ids: ["PRD-001"] } });
    expect(JSON.stringify(text(read))).toContain("quoting the section it read");
    expect(JSON.stringify(text(read))).not.toContain("hosting budget");
    expect(stderr).toContain("proposals, PR checks and GitHub sign-in are off");
    const relisted = (await call("tools/list")).tools as { name: string }[];
    expect(relisted.map((tool) => tool.name)).toContain("kiwi_admin");
  }, 120_000);
});
