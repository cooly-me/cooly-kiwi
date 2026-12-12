import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import type { ArchiveFile, Commit, Comparison, RepositorySource, TreeEntry } from "@kiwi/server";

/** The largest output one git command may give (a blob, a tree's listing). */
const MAX_OUTPUT = 512 * 1024 * 1024;
const SHA = /^[0-9a-f]{40}$/;

/** A local repository that cannot be served: not one, not its top, or no `git`. */
export class LocalSourceError extends Error {
  override readonly name = "LocalSourceError";
}

interface GitResult {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/**
 * A local Git repository as a build's {@link RepositorySource}, read with the `git` command:
 * the commit checked out (`HEAD`), its trees and blobs by their Git ids, and comparisons for
 * a snapshot's lineage. Only committed content is read, so a snapshot is pinned to a commit
 * as one built from GitHub is.
 */
export class GitRepository implements RepositorySource {
  private constructor(readonly path: string) {}

  /** Opens the repository whose top-level directory is `path`. */
  static async open(path: string): Promise<GitRepository> {
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      throw new LocalSourceError(`${path} does not exist`);
    }
    const repository = new GitRepository(real);
    const top = await repository.#run(["rev-parse", "--show-toplevel"]);
    if (top.code !== 0) {
      throw new LocalSourceError(`${path} is not in a Git repository: run git init there`);
    }
    const root = realpathSync(top.stdout.toString("utf8").trim());
    if (root !== real) {
      throw new LocalSourceError(
        `${path} is inside the Git repository ${root}: serve the repository's top directory`,
      );
    }
    return repository;
  }

  #run(args: readonly string[]): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        ["-C", this.path, ...args],
        { encoding: "buffer", maxBuffer: MAX_OUTPUT, windowsHide: true },
        (error, stdout, stderr) => {
          if (error !== null && typeof error.code !== "number") {
            reject(
              (error as NodeJS.ErrnoException).code === "ENOENT"
                ? new LocalSourceError("serving a local repository needs git on the PATH")
                : error,
            );
            return;
          }
          resolve({
            code: error === null ? 0 : (error.code as number),
            stdout,
            stderr: stderr.toString("utf8").trim(),
          });
        },
      );
    });
  }

  async #git(args: readonly string[]): Promise<Buffer> {
    const result = await this.#run(args);
    if (result.code !== 0) {
      throw new Error(`git ${args[0] ?? ""} failed in ${this.path}: ${result.stderr}`);
    }
    return result.stdout;
  }

  /** The commit checked out, or `null` while the repository has none. */
  async head(): Promise<string | null> {
    const result = await this.#run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const sha = result.stdout.toString("utf8").trim();
    return result.code === 0 && SHA.test(sha) ? sha : null;
  }

  /** A local repository serves its checked-out commit, whichever branch a build names. */
  branch(): Promise<string | null> {
    return this.head();
  }

  async commit(sha: string): Promise<Commit> {
    const text = (await this.#git(["cat-file", "commit", sha])).toString("utf8");
    const header = text.slice(0, text.indexOf("\n\n") === -1 ? text.length : text.indexOf("\n\n"));
    let tree = "";
    const parents: string[] = [];
    for (const line of header.split("\n")) {
      if (line.startsWith("tree ")) tree = line.slice(5);
      if (line.startsWith("parent ")) parents.push(line.slice(7));
    }
    if (!SHA.test(tree)) {
      throw new Error(`commit ${sha} of ${this.path} names no tree`);
    }
    return { sha, tree, parents };
  }

  async tree(sha: string): Promise<readonly TreeEntry[]> {
    const listing = (await this.#git(["ls-tree", "-r", "-z", "--full-tree", sha])).toString("utf8");
    const entries: TreeEntry[] = [];
    for (const record of listing.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab === -1) continue;
      const [mode = "", type = "", id = ""] = record.slice(0, tab).split(" ");
      if (type === "blob" || type === "tree" || type === "commit") {
        entries.push({ path: record.slice(tab + 1), sha: id, type, mode });
      }
    }
    return entries;
  }

  async blob(sha: string): Promise<Uint8Array> {
    return new Uint8Array(await this.#git(["cat-file", "blob", sha]));
  }

  /** The files of `commit` that `want` accepts, read in one `git cat-file --batch`. */
  async *archive(commit: string, want: (path: string) => boolean): AsyncGenerator<ArchiveFile> {
    const files = (await this.tree((await this.commit(commit)).tree)).filter(
      (entry) => entry.type === "blob" && want(entry.path),
    );
    if (files.length === 0) return;
    const contents = await this.#batch(files.map((entry) => entry.sha));
    for (const entry of files) {
      const bytes = contents.get(entry.sha);
      if (bytes !== undefined) {
        yield { path: entry.path, bytes };
      }
    }
  }

  #batch(shas: readonly string[]): Promise<Map<string, Uint8Array>> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", ["-C", this.path, "cat-file", "--batch"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let errors = "";
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`git cat-file --batch failed in ${this.path}: ${errors.trim()}`));
          return;
        }
        const out = Buffer.concat(chunks);
        const blobs = new Map<string, Uint8Array>();
        let at = 0;
        while (at < out.length) {
          const end = out.indexOf(0x0a, at);
          if (end === -1) break;
          const [sha = "", type = "", size = ""] = out
            .subarray(at, end)
            .toString("utf8")
            .split(" ");
          at = end + 1;
          if (type === "missing" || !/^\d+$/.test(size)) continue;
          const length = Number(size);
          if (type === "blob") {
            blobs.set(sha, new Uint8Array(out.subarray(at, at + length)));
          }
          at += length + 1;
        }
        resolve(blobs);
      });
      child.stdin.end(`${shas.join("\n")}\n`);
    });
  }

  async compare(base: string, head: string): Promise<Comparison> {
    if (base === head) {
      return { status: "identical", commits: [], files: [] };
    }
    // A base the repository no longer has (history rewritten and collected) shares nothing.
    if ((await this.#run(["cat-file", "-e", `${base}^{commit}`])).code !== 0) {
      return { status: "diverged", commits: [], files: [] };
    }
    const ancestor = async (a: string, b: string) =>
      (await this.#run(["merge-base", "--is-ancestor", a, b])).code === 0;
    if (await ancestor(base, head)) {
      const commits = (await this.#git(["rev-list", "--reverse", `${base}..${head}`]))
        .toString("utf8")
        .split("\n")
        .filter((line) => SHA.test(line));
      const files = (await this.#git(["diff", "--name-only", "-z", base, head]))
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
      return { status: "ahead", commits, files };
    }
    return {
      status: (await ancestor(head, base)) ? "behind" : "diverged",
      commits: [],
      files: [],
    };
  }
}
