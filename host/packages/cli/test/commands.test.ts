import { describe, expect, it } from "vitest";
import { SECRET_NAME_MAX, SECRET_NAME_PATTERN } from "@kiwi/ports";
import { EnvFileError, parseEnvFile, withEntries } from "../src/envfile.js";
import { readVars, stripJsonc, withVars } from "../src/jsonc.js";
import { HELP, runCli } from "../src/main.js";
import { residencyProblems } from "../src/residency.js";
import type { NodeRunner } from "../src/serve.js";
import { FakeIo, json, on } from "./fake-io.js";

function cli(io: FakeIo, args: string[], runNode?: NodeRunner): Promise<number> {
  return runCli(io, args, {
    version: "0.3.0",
    runNode: runNode ?? (() => Promise.reject(new Error("not served here"))),
  });
}

describe("the Worker configuration file", () => {
  const text = `// comment with { braces } and "quotes"
{
  "name": "kiwi", // the Worker
  /* a block */
  "vars": {
    "KIWI_ORIGIN": "https://a.test", // where
    "URL": "https://x.test/a//b",
  },
  "nested": { "vars": { "NOT": "these" } },
}
`;

  it("reads vars through comments, URLs and trailing commas", () => {
    expect(readVars(text)).toEqual({ KIWI_ORIGIN: "https://a.test", URL: "https://x.test/a//b" });
    expect(JSON.parse(stripJsonc(text))).toMatchObject({ name: "kiwi" });
  });

  it("rewrites only the vars object, keeping the rest", () => {
    const updated = withVars(text, { KIWI_ORIGIN: "https://b.test", KIWI_FORGE: "connect" });
    expect(readVars(updated)).toEqual({
      KIWI_ORIGIN: "https://b.test",
      URL: "https://x.test/a//b",
      KIWI_FORGE: "connect",
    });
    expect(updated).toContain('"name": "kiwi", // the Worker');
    expect(updated).toContain('"nested": { "vars": { "NOT": "these" } },');
    expect(updated.startsWith("// comment with { braces }")).toBe(true);
  });

  it("keeps vars that are not strings as they are written", () => {
    const updated = withVars('{ "vars": { "N": 3, "J": { "a": [1] }, "S": "s" } }', { S: "t" });
    expect(JSON.parse(stripJsonc(updated))).toEqual({ vars: { N: 3, J: { a: [1] }, S: "t" } });
    expect(readVars(updated)).toEqual({ S: "t" });
  });

  it("adds a vars object where there is none", () => {
    const updated = withVars('// c\n{\n  "name": "kiwi"\n}\n', { A: "1" });
    expect(readVars(updated)).toEqual({ A: "1" });
  });
});

describe("the environment file", () => {
  it("reads quoted values and updates lines in place, keeping comments", () => {
    const text = '# Kiwi\nexport A=1\nB="two words"\nC=\'single "q"\'\nA=again\n';
    expect(parseEnvFile(text)).toEqual({ A: "again", B: "two words", C: 'single "q"' });
    const updated = withEntries(text, { A: "x", D: "https://kiwi.example.org/a?b=c#d" });
    expect(updated.split("\n")[0]).toBe("# Kiwi");
    expect(updated).toContain("\nA=x\n");
    expect(updated).toContain("\nD=https://kiwi.example.org/a?b=c#d\n");
    expect(parseEnvFile(updated)).toMatchObject({ A: "x", D: "https://kiwi.example.org/a?b=c#d" });
  });

  it("refuses values systemd and Docker would not read the same", () => {
    for (const value of ['say "hi"', "it's", "a\\b", "line\nbreak", " padded", "tab\t"]) {
      expect(() => withEntries("", { V: value }), JSON.stringify(value)).toThrow(EnvFileError);
    }
  });
});

describe("the data jurisdiction of a Worker configuration", () => {
  const config = (vars: string, blobs: string, jobs: string) =>
    `{ "vars": { ${vars} }, "r2_buckets": [{ "binding": "KIWI_BLOBS", "bucket_name": "b"${blobs} }], "workflows": [{ "binding": "KIWI_JOBS", "name": "w", "class_name": "K"${jobs} }] }`;

  it("is consistent when no binding names one, or every binding names the same", () => {
    expect(residencyProblems(config('"KIWI_JURISDICTION": ""', "", ""))).toEqual([]);
    expect(
      residencyProblems(
        config('"KIWI_JURISDICTION": "eu"', ', "jurisdiction": "eu"', ', "jurisdiction": "eu"'),
      ),
    ).toEqual([]);
  });

  it("names every part that would keep data elsewhere", () => {
    expect(residencyProblems(config('"KIWI_JURISDICTION": "eu"', "", ""))).toHaveLength(2);
    expect(
      residencyProblems(config('"KIWI_JURISDICTION": "us"', "", ', "jurisdiction": "us"')),
    ).toEqual(["R2 has no us jurisdiction: the blobs cannot be kept there"]);
    expect(residencyProblems(config("", ', "jurisdiction": "eu"', ""))).toEqual([
      "KIWI_BLOBS names the jurisdiction eu but KIWI_JURISDICTION is empty",
    ]);
    expect(residencyProblems(config('"KIWI_JURISDICTION": "mars"', "", ""))[0]).toContain(
      "use eu, us or fedramp",
    );
  });

  it("stops kiwi connect before anything is changed", async () => {
    const io = new FakeIo();
    io.files.set(
      "/work/wrangler.jsonc",
      config('"KIWI_ORIGIN": "https://kiwi.acme.test", "KIWI_JURISDICTION": "eu"', "", ""),
    );
    expect(await cli(io, ["connect"])).toBe(2);
    expect(io.errors).toContain("is not consistent");
    expect(io.requests).toEqual([]);
  });
});

describe("kiwi secret set", () => {
  it("puts a governance secret on the Worker from standard input, never printing it", async () => {
    const io = new FakeIo();
    io.files.set("/work/wrangler.jsonc", '{ "vars": {} }');
    io.stdin = "whsec_value\n";
    expect(await cli(io, ["secret", "set", "KIWI_USER_SIEM"])).toBe(0);
    expect(io.runs).toEqual([
      {
        command: "npx",
        args: ["wrangler", "secret", "put", "KIWI_USER_SIEM", "--config", "/work/wrangler.jsonc"],
        input: "whsec_value",
      },
    ]);
    expect(io.stdout.join("") + io.errors).not.toContain("whsec_value");
  });

  it("writes a Node secret verbatim to a file the service's user owns, asked at a terminal", async () => {
    const secret = '-----BEGIN KEY-----\n"quoted" \\ value\n-----END KEY-----';
    const io = new FakeIo();
    io.interactive = true;
    io.answers.push(secret);
    io.files.set("/work/kiwi.env", "KIWI_DATA_DIR=/var/lib/kiwi\n");
    io.owners.set("/var/lib/kiwi", { uid: 990, gid: 990 });
    // Neither root nor the owner: Kiwi could not read what this process writes.
    expect(await cli(io, ["secret", "set", "KIWI_GITHUB_APP_KEY", "--env-file", "kiwi.env"])).toBe(
      2,
    );
    expect(io.errors).toContain("belongs to uid 990");
    io.processUid = 0;
    io.answers.push(secret);
    expect(await cli(io, ["secret", "set", "KIWI_GITHUB_APP_KEY", "--env-file", "kiwi.env"])).toBe(
      0,
    );
    const path = "/var/lib/kiwi/secrets/KIWI_GITHUB_APP_KEY";
    expect(io.files.get(path)).toBe(secret);
    expect(io.privateFiles).toContain(path);
    expect(io.owners.get(path)).toEqual({ uid: 990, gid: 990 });
    expect(io.files.get("/work/kiwi.env")).toBe("KIWI_DATA_DIR=/var/lib/kiwi\n");
    // A data directory that does not exist yet is named, not created with the wrong owner.
    io.files.set("/work/other.env", "KIWI_DATA_DIR=/srv/kiwi\n");
    io.answers.push("x");
    expect(await cli(io, ["secret", "set", "KIWI_USER_A", "--env-file", "other.env"])).toBe(2);
    expect(io.errors).toContain("/srv/kiwi does not exist yet");
  });

  it("refuses the Connect key, names outside governance, Node-only names on Cloudflare and empty values", async () => {
    const io = new FakeIo();
    io.files.set("/work/wrangler.jsonc", '{ "vars": {} }');
    io.stdin = "value";
    for (const name of ["KIWI_CONNECT_KEY", "KIWI_ORIGIN", "AWS_SECRET", "KIWI_EMBED_API_KEY"]) {
      expect(await cli(io, ["secret", "set", name])).toBe(2);
    }
    // Governance names keep the platforms' limit: one character over it is refused here too.
    const longest = `KIWI_USER_${"A".repeat(SECRET_NAME_MAX - "KIWI_USER_".length)}`;
    expect(SECRET_NAME_PATTERN.test(longest)).toBe(true);
    expect(await cli(io, ["secret", "set", `${longest}A`])).toBe(2);
    io.stdin = "\n";
    expect(await cli(io, ["secret", "set", "KIWI_USER_X"])).toBe(2);
    expect(await cli(io, ["secret", "get", "KIWI_USER_X"])).toBe(2);
    expect(io.runs).toEqual([]);
  });

  it("surfaces wrangler's failure", async () => {
    const io = new FakeIo();
    io.files.set("/work/wrangler.jsonc", '{ "vars": {} }');
    io.stdin = "value";
    io.runner = () => ({ code: 1, stdout: "", stderr: "✘ [ERROR] You are not logged in." });
    expect(await cli(io, ["secret", "set", "KIWI_GITHUB_APP_KEY"])).toBe(1);
    expect(io.errors).toContain("You are not logged in.");
  });
});

describe("kiwi serve", () => {
  it("runs the Node server with the env file under the environment", async () => {
    const io = new FakeIo();
    io.env = { KIWI_ORIGIN: "https://from-env.test" };
    io.files.set("/work/kiwi.env", "KIWI_ORIGIN=https://from-file.test\nKIWI_DATA_DIR=/data\n");
    const seen: { argv: readonly string[]; env: Readonly<Record<string, string | undefined>> }[] =
      [];
    const code = await cli(
      io,
      ["serve", "--env-file", "kiwi.env", "--port", "9000"],
      async (argv, env) => {
        seen.push({ argv, env });
        return { done: Promise.resolve() };
      },
    );
    expect(code).toBe(0);
    expect(seen).toEqual([
      {
        argv: ["--port", "9000"],
        env: { KIWI_ORIGIN: "https://from-env.test", KIWI_DATA_DIR: "/data" },
      },
    ]);
    expect(await cli(io, ["serve", "--env-file", "missing.env"])).toBe(2);
  });
});

describe("kiwi upgrade", () => {
  /** A git that answers by its first arguments. */
  function git(io: FakeIo, answers: Record<string, { code?: number; stdout?: string }>): void {
    io.runner = (command, args) => {
      expect(command).toBe("git");
      const key = Object.keys(answers).find((prefix) => args.join(" ").startsWith(prefix));
      const answer = key === undefined ? {} : (answers[key] ?? {});
      return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: "" };
    };
  }

  const latest = on("GET", "https://api.github.com/repos/cooly-me/cooly-kiwi/releases/latest", () =>
    json({
      tag_name: "v0.4.0",
      html_url: "https://github.com/cooly-me/cooly-kiwi/releases/tag/v0.4.0",
    }),
  );

  it("merges the latest release into a new branch and prints what it brings", async () => {
    const io = new FakeIo();
    io.routes = [latest];
    git(io, {
      "rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "merge-base HEAD": { code: 0 },
      "merge-base --is-ancestor": { code: 1 },
      "rev-parse --abbrev-ref": { stdout: "main\n" },
      "rev-parse HEAD": { stdout: "abc123\n" },
      log: { stdout: "1111111 feat: one\n2222222 fix: two\n" },
      "diff --name-only abc123 HEAD": { stdout: "README.md\nwrangler.jsonc\n" },
    });
    expect(await cli(io, ["upgrade"])).toBe(0);
    const commands = io.runs.map((run) => run.args.join(" "));
    expect(commands).toContain(
      "fetch --no-tags https://github.com/cooly-me/cooly-kiwi.git +refs/tags/v0.4.0:refs/tags/v0.4.0",
    );
    expect(commands).toContain("switch -c kiwi-upgrade/v0.4.0");
    expect(commands).toContain("merge --no-edit -m Merge Kiwi v0.4.0 refs/tags/v0.4.0");
    expect(io.stdout).toContain("  1111111 feat: one");
    expect(io.errors).toContain("changes wrangler.jsonc");
    expect(commands.some((command) => command.startsWith("push"))).toBe(false);
  });

  it("connects a copy without Kiwi's history once, merging only the release's changes", async () => {
    const io = new FakeIo();
    io.routes = [latest];
    io.files.set("/work/host/packages/cli/package.json", '{ "version": "0.3.0" }');
    git(io, {
      "rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "merge-base HEAD": { code: 1 },
      "rev-parse --abbrev-ref": { stdout: "main\n" },
      "rev-parse HEAD": { stdout: "abc123\n" },
      "log --oneline --no-merges refs/tags/v0.3.0..refs/tags/v0.4.0": {
        stdout: "3333333 feat: three\n",
      },
    });
    // Without the flag it explains, and changes nothing.
    expect(await cli(io, ["upgrade"])).toBe(2);
    expect(io.errors).toContain("shares no history");
    expect(io.errors).toContain("Kiwi v0.3.0's files");
    expect(io.runs.some((run) => run.args[0] === "switch")).toBe(false);

    expect(await cli(io, ["upgrade", "--allow-unrelated-histories"])).toBe(0);
    const commands = io.runs.map((run) => run.args.join(" "));
    expect(commands).toContain(
      "fetch --no-tags https://github.com/cooly-me/cooly-kiwi.git +refs/tags/v0.3.0:refs/tags/v0.3.0",
    );
    const recorded = commands.findIndex((command) => command.startsWith("merge -s ours"));
    const merged = commands.indexOf("merge --no-edit -m Merge Kiwi v0.4.0 refs/tags/v0.4.0");
    expect(commands[recorded]).toContain("--allow-unrelated-histories");
    expect(commands[recorded]).toContain("refs/tags/v0.3.0");
    expect(recorded).toBeGreaterThan(commands.indexOf("switch -c kiwi-upgrade/v0.4.0"));
    expect(merged).toBeGreaterThan(recorded);
    expect(io.stdout).toEqual([
      "Kiwi v0.4.0 (https://github.com/cooly-me/cooly-kiwi/releases/tag/v0.4.0) brings:",
      "  3333333 feat: three",
    ]);
  });

  it("records a pre-release copy's own tag as its base", async () => {
    const io = new FakeIo();
    io.routes = [latest];
    // A release commit carries its full version, so a copy of a pre-release's files names it.
    io.files.set("/work/host/packages/cli/package.json", '{ "version": "0.3.0-rc.2" }');
    git(io, {
      "rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "merge-base HEAD": { code: 1 },
      "rev-parse --abbrev-ref": { stdout: "main\n" },
      "rev-parse HEAD": { stdout: "abc123\n" },
      "log --oneline --no-merges refs/tags/v0.3.0-rc.2..refs/tags/v0.4.0": { stdout: "" },
    });
    expect(await cli(io, ["upgrade", "--allow-unrelated-histories"])).toBe(0);
    const commands = io.runs.map((run) => run.args.join(" "));
    expect(commands).toContain(
      "fetch --no-tags https://github.com/cooly-me/cooly-kiwi.git +refs/tags/v0.3.0-rc.2:refs/tags/v0.3.0-rc.2",
    );
    const recorded = commands.find((command) => command.startsWith("merge -s ours"));
    expect(recorded).toContain("refs/tags/v0.3.0-rc.2");
  });

  it("goes back to the branch it started from when git cannot merge", async () => {
    const io = new FakeIo();
    git(io, {
      "rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "merge-base HEAD": { code: 0 },
      "merge-base --is-ancestor": { code: 1 },
      "rev-parse --abbrev-ref": { stdout: "main\n" },
      "merge --no-edit": { code: 128 },
    });
    expect(await cli(io, ["upgrade", "--tag", "v0.4.0"])).toBe(1);
    const commands = io.runs.map((run) => run.args.join(" "));
    expect(commands.slice(-2)).toEqual(["switch main", "branch -D kiwi-upgrade/v0.4.0"]);
  });

  it("stops when already up to date, on a dirty tree, and at conflicts", async () => {
    const current = new FakeIo();
    git(current, {
      "rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "merge-base HEAD": { code: 0 },
      "merge-base --is-ancestor": { code: 0 },
    });
    expect(await cli(current, ["upgrade", "--tag", "v0.3.0"])).toBe(0);
    expect(current.stdout).toEqual(["Already at v0.3.0 or newer."]);

    const dirty = new FakeIo();
    git(dirty, {
      "rev-parse --is-inside-work-tree": { stdout: "true\n" },
      status: { stdout: " M wrangler.jsonc\n" },
    });
    expect(await cli(dirty, ["upgrade", "--tag", "v0.3.0"])).toBe(2);

    const conflicted = new FakeIo();
    git(conflicted, {
      "rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "merge-base HEAD": { code: 0 },
      "merge-base --is-ancestor": { code: 1 },
      "rev-parse --abbrev-ref": { stdout: "main\n" },
      "merge --no-edit": { code: 1 },
      "diff --name-only --diff-filter=U": { stdout: "wrangler.jsonc\n" },
    });
    expect(await cli(conflicted, ["upgrade", "--tag", "v0.3.1"])).toBe(1);
    expect(conflicted.errors).toContain("conflicts in:\n  wrangler.jsonc");

    const injected = new FakeIo();
    expect(await cli(injected, ["upgrade", "--tag", "main; rm -rf /"])).toBe(2);
    expect(injected.runs).toEqual([]);
  });
});

describe("kiwi", () => {
  it("prints help, its version, and refuses unknown commands", async () => {
    const io = new FakeIo();
    expect(await cli(io, ["--help"])).toBe(0);
    expect(io.stdout).toEqual([HELP]);
    expect(await cli(io, ["--version"])).toBe(0);
    expect(io.stdout.at(-1)).toBe("0.3.0");
    expect(await cli(io, ["deploy"])).toBe(2);
    expect(await cli(io, ["connect", "--help"])).toBe(0);
    expect(io.stdout.at(-1)).toContain("kiwi connect: register this deployment");
    expect(await cli(io, ["connect", "--nope"])).toBe(2);
  });
});
