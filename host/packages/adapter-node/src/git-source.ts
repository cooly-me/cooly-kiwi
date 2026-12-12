import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { NonRetryableError } from "@kiwi/ports";
import {
  DOCUMENT_MAX_BYTES,
  type ArchiveFile,
  type Commit,
  type Comparison,
  type RepositorySource,
  type TreeEntry,
} from "@kiwi/server";

/** The largest output one git command may give (a tree's listing, a document). */
const MAX_OUTPUT = 256 * 1024 * 1024;
const SHA = /^[0-9a-f]{40}$/;
/** The most files, and bytes, one `git cat-file --batch` of an archive holds in memory. */
export const ARCHIVE_BATCH_FILES = 64;
export const ARCHIVE_BATCH_BYTES = 32 * 1024 * 1024;

/** A local repository that cannot be served: not one, not its top, or no `git`. */
export class LocalSourceError extends Error {
  override readonly name = "LocalSourceError";
}

/**
 * The environment git runs in: the process's, without the `GIT_*` variables a caller (a Git
 * hook, an editor) may have set, which would point git at another repository, index or
 * object store than the one served; and with C-locale messages, which are read.
 */
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("GIT_") && name !== "LANGUAGE") clean[name] = value;
  }
  return { ...clean, LC_ALL: "C" };
}

/** Why `path` cannot be opened, from what `git rev-parse` said. */
export function openFailure(path: string, stderr: string): LocalSourceError {
  if (/dubious ownership/i.test(stderr)) {
    return new LocalSourceError(
      `git refuses ${path}: another user owns it. If you trust it, run ` +
        `git config --global --add safe.directory ${path}`,
    );
  }
  if (/not a git repository/i.test(stderr)) {
    return new LocalSourceError(`${path} is not in a Git repository: run git init there`);
  }
  if (/must be run in a work tree/i.test(stderr)) {
    return new LocalSourceError(
      `${path} is a bare repository: serve a clone with its files checked out`,
    );
  }
  return new LocalSourceError(`git cannot read ${path}: ${stderr}`);
}

interface SizedEntry extends TreeEntry {
  /** The blob's size in bytes; `null` for a tree or a submodule. */
  readonly size: number | null;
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
    const bare = await repository.#run(["rev-parse", "--is-bare-repository"]);
    if (bare.code === 0 && bare.stdout.toString("utf8").trim() === "true") {
      throw openFailure(path, "must be run in a work tree");
    }
    const top = await repository.#run(["rev-parse", "--show-toplevel"]);
    if (top.code !== 0) {
      throw openFailure(path, top.stderr);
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
        { encoding: "buffer", maxBuffer: MAX_OUTPUT, windowsHide: true, env: gitEnvironment() },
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

  async #sized(sha: string): Promise<SizedEntry[]> {
    const listing = (await this.#git(["ls-tree", "-r", "-l", "-z", "--full-tree", sha])).toString(
      "utf8",
    );
    const entries: SizedEntry[] = [];
    for (const record of listing.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab === -1) continue;
      const [mode = "", type = "", id = "", size = "-"] = record
        .slice(0, tab)
        .split(" ")
        .filter(Boolean);
      if (type === "blob" || type === "tree" || type === "commit") {
        const path = record.slice(tab + 1);
        entries.push({ path, sha: id, type, mode, size: /^\d+$/.test(size) ? Number(size) : null });
      }
    }
    return entries;
  }

  async tree(sha: string): Promise<readonly TreeEntry[]> {
    return (await this.#sized(sha)).map(({ path, sha: id, type, mode }) => ({
      path,
      sha: id,
      type,
      mode,
    }));
  }

  /** A blob's bytes; one larger than a document may be fails the build, unread. */
  async blob(sha: string): Promise<Uint8Array> {
    const size = Number((await this.#git(["cat-file", "-s", sha])).toString("utf8").trim());
    if (!(size <= DOCUMENT_MAX_BYTES)) {
      throw new NonRetryableError(`blob ${sha} is larger than a document may be`);
    }
    return new Uint8Array(await this.#git(["cat-file", "blob", sha]));
  }

  /**
   * The files of `commit` that `want` accepts, read by `git cat-file --batch` in batches of
   * at most {@link ARCHIVE_BATCH_FILES} files and {@link ARCHIVE_BATCH_BYTES} bytes, so
   * memory stays bounded whatever the tree holds. A file larger than a document may be is
   * left out, and its build fails when it reads it by {@link blob}.
   */
  async *archive(commit: string, want: (path: string) => boolean): AsyncGenerator<ArchiveFile> {
    const files = (await this.#sized((await this.commit(commit)).tree)).filter(
      (entry) =>
        entry.type === "blob" &&
        entry.size !== null &&
        entry.size <= DOCUMENT_MAX_BYTES &&
        want(entry.path),
    );
    let batch: SizedEntry[] = [];
    let bytes = 0;
    const flush = async function* (repository: GitRepository): AsyncGenerator<ArchiveFile> {
      const contents = await repository.#batch(batch.map((entry) => entry.sha));
      for (const entry of batch) {
        const read = contents.get(entry.sha);
        if (read !== undefined) yield { path: entry.path, bytes: read };
      }
      batch = [];
      bytes = 0;
    };
    for (const entry of files) {
      const size = entry.size ?? 0;
      if (
        batch.length > 0 &&
        (batch.length >= ARCHIVE_BATCH_FILES || bytes + size > ARCHIVE_BATCH_BYTES)
      ) {
        yield* flush(this);
      }
      batch.push(entry);
      bytes += size;
    }
    if (batch.length > 0) yield* flush(this);
  }

  #batch(shas: readonly string[]): Promise<Map<string, Uint8Array>> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", ["-C", this.path, "cat-file", "--batch"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: gitEnvironment(),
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
