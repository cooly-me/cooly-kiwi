import type { ForgeCredentials, ForgeSignal, InstallationToken } from "@kiwi/connect-client";
import { fromUtf8, gitBlobId, sha256Hex, utf8 } from "@kiwi/ports";

/**
 * A fake GitHub for tests of builds, PR checks and proposals: an in-memory object store
 * (blobs, trees, commits, branches), pull requests with test merge commits, and the REST
 * endpoints Kiwi calls, served at {@link FAKE_GITHUB_API}. Ids are 40 hex digits derived from
 * content, like Git's.
 */

export const FAKE_GITHUB_API = "https://api.github.test";

interface FakeTreeEntry {
  readonly name: string;
  readonly type: "blob" | "tree";
  readonly sha: string;
}

interface FakeCommit {
  readonly tree: string;
  readonly parents: readonly string[];
  readonly message: string;
}

export interface FakePull {
  readonly number: number;
  state: "open" | "closed";
  readonly head: string;
  readonly base: string;
  draft: boolean;
  readonly title: string;
  readonly body: string;
  labels: string[];
  reviewers: string[];
}

export interface FakeCheckRun {
  readonly headSha: string;
  readonly conclusion: string;
  readonly title: string;
  readonly summary: string;
  readonly annotations: readonly { readonly path: string; readonly message: string }[];
}

function id(kind: string, content: string): string {
  return sha256Hex(`${kind}\n${content}`).slice(0, 40);
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function unbase64(text: string): Uint8Array {
  const binary = atob(text);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export class FakeGitHub {
  readonly owner: string;
  readonly repo: string;
  readonly blobs = new Map<string, Uint8Array>();
  readonly trees = new Map<string, readonly FakeTreeEntry[]>();
  readonly commits = new Map<string, FakeCommit>();
  readonly branches = new Map<string, string>();
  readonly pulls = new Map<number, FakePull>();
  readonly checkRuns: FakeCheckRun[] = [];
  /** Requests served, as `METHOD path`. */
  readonly requests: string[] = [];
  /** Paths whose bytes in a commit's archive are not the blob's (a damaged download). */
  readonly damagedInArchive = new Set<string>();
  /** A recursive tree listing answers `truncated`, so it is walked subtree by subtree. */
  truncate = false;
  /** The next requests answered 429, with `retry-after` seconds. */
  rateLimited = 0;
  retryAfter = 1;
  #tick = 0;

  constructor(repository = "acme/knowledge") {
    const [owner = "acme", repo = "knowledge"] = repository.split("/");
    this.owner = owner;
    this.repo = repo;
  }

  get repository(): string {
    return `${this.owner}/${this.repo}`;
  }

  /** Installation tokens that never expire within a test. */
  credentials(): ForgeCredentials {
    const token: InstallationToken = {
      token: "ghs_fake",
      expiresAt: "2999-01-01T00:00:00Z",
      permissions: {},
      repositories: "all",
    };
    return {
      kind: "github-app",
      installationToken: async () => token,
      verifySignal: async () => null,
      beginSignIn: async () => {
        throw new Error("the fake GitHub does not sign in");
      },
      completeSignIn: async () => {
        throw new Error("the fake GitHub does not sign in");
      },
    };
  }

  /** A fetch serving the fake API (and refusing anything else). */
  readonly fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> =>
    this.handle(new Request(input, init));

  /** A blob, named by its Git id as GitHub names it. */
  #blob(bytes: Uint8Array): string {
    const sha = gitBlobId(bytes);
    this.blobs.set(sha, bytes);
    return sha;
  }

  #tree(entries: readonly FakeTreeEntry[]): string {
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const sha = id("tree", JSON.stringify(sorted));
    this.trees.set(sha, sorted);
    return sha;
  }

  /** Every file of a tree, by path. */
  files(tree: string, prefix = ""): Map<string, string> {
    const out = new Map<string, string>();
    for (const entry of this.trees.get(tree) ?? []) {
      const path = `${prefix}${entry.name}`;
      if (entry.type === "blob") {
        out.set(path, entry.sha);
      } else {
        for (const [p, s] of this.files(entry.sha, `${path}/`)) {
          out.set(p, s);
        }
      }
    }
    return out;
  }

  /** The tree of a set of files (`path → blob sha`). */
  #treeOf(files: ReadonlyMap<string, string>): string {
    const top = new Map<string, Map<string, string>>();
    const entries: FakeTreeEntry[] = [];
    for (const [path, sha] of files) {
      const slash = path.indexOf("/");
      if (slash < 0) {
        entries.push({ name: path, type: "blob", sha });
      } else {
        const dir = path.slice(0, slash);
        const rest = top.get(dir) ?? new Map<string, string>();
        rest.set(path.slice(slash + 1), sha);
        top.set(dir, rest);
      }
    }
    for (const [dir, rest] of top) {
      entries.push({ name: dir, type: "tree", sha: this.#treeOf(rest) });
    }
    return this.#tree(entries);
  }

  #commit(tree: string, parents: readonly string[], message: string): string {
    this.#tick += 1;
    const sha = id("commit", JSON.stringify([tree, parents, message, this.#tick]));
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  /**
   * Commits changes (`path → text`, `null` deletes) on top of `branch` (or `parent`) and moves
   * the branch to the new commit.
   */
  commit(
    branch: string,
    changes: Readonly<Record<string, string | null>>,
    options: { readonly parent?: string | null; readonly message?: string } = {},
  ): string {
    const parent =
      options.parent === undefined ? (this.branches.get(branch) ?? null) : options.parent;
    const files =
      parent === null
        ? new Map<string, string>()
        : this.files(this.commits.get(parent)?.tree ?? "");
    for (const [path, text] of Object.entries(changes)) {
      if (text === null) {
        files.delete(path);
      } else {
        files.set(path, this.#blob(utf8(text)));
      }
    }
    const sha = this.#commit(
      this.#treeOf(files),
      parent === null ? [] : [parent],
      options.message ?? "change",
    );
    this.branches.set(branch, sha);
    return sha;
  }

  /** Points a branch at a commit (a force-push). */
  forcePush(branch: string, sha: string): void {
    this.branches.set(branch, sha);
  }

  /** A file's text at a commit, or `null`. */
  text(commit: string, path: string): string | null {
    const sha = this.files(this.commits.get(commit)?.tree ?? "").get(path);
    const bytes = sha === undefined ? undefined : this.blobs.get(sha);
    return bytes === undefined ? null : fromUtf8(bytes);
  }

  /** Opens a pull request from `head` into `base`. */
  openPull(head: string, base = "main"): number {
    const number = this.pulls.size + 1;
    this.pulls.set(number, {
      number,
      state: "open",
      head,
      base,
      draft: false,
      title: `PR ${number}`,
      body: "",
      labels: [],
      reviewers: [],
    });
    return number;
  }

  /** The signal Kiwi Connect relays for a push. */
  pushSignal(branch: string, sha: string, delivery: string): ForgeSignal {
    return {
      delivery,
      kind: "push",
      action: null,
      installationId: 42,
      repository: { id: 1, name: this.repository },
      ref: `refs/heads/${branch}`,
      sha,
      before: null,
      forced: false,
      pullRequest: null,
      baseRef: null,
      merged: null,
      repositoriesAdded: [],
      repositoriesRemoved: [],
    };
  }

  /** The signal Kiwi Connect relays for a pull request event. */
  pullSignal(number: number, action: string, delivery: string): ForgeSignal {
    const pull = this.pulls.get(number);
    return {
      delivery,
      kind: "pull_request",
      action,
      installationId: 42,
      repository: { id: 1, name: this.repository },
      ref: pull?.head ?? null,
      sha: pull === undefined ? null : (this.branches.get(pull.head) ?? null),
      before: null,
      forced: null,
      pullRequest: number,
      baseRef: pull?.base ?? null,
      merged: null,
      repositoriesAdded: [],
      repositoriesRemoved: [],
    };
  }

  #ancestors(sha: string): string[] {
    const out: string[] = [];
    const queue = [sha];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const next = queue.shift() as string;
      if (seen.has(next)) {
        continue;
      }
      seen.add(next);
      out.push(next);
      queue.push(...(this.commits.get(next)?.parents ?? []));
    }
    return out;
  }

  #pullJson(pull: FakePull): unknown {
    const head = this.branches.get(pull.head) ?? null;
    const base = this.branches.get(pull.base) ?? null;
    let merge: string | null = null;
    if (pull.state === "open" && head !== null && base !== null) {
      // The test merge: the base's files with the head's changes since their common base.
      const baseFiles = this.files(this.commits.get(base)?.tree ?? "");
      const headFiles = this.files(this.commits.get(head)?.tree ?? "");
      const ancestors = new Set(this.#ancestors(base));
      const fork = this.#ancestors(head).find((sha) => ancestors.has(sha)) ?? null;
      const forkFiles = this.files(fork === null ? "" : (this.commits.get(fork)?.tree ?? ""));
      const merged = new Map(baseFiles);
      for (const path of new Set([...headFiles.keys(), ...forkFiles.keys()])) {
        const h = headFiles.get(path);
        if (h !== forkFiles.get(path)) {
          if (h === undefined) {
            merged.delete(path);
          } else {
            merged.set(path, h);
          }
        }
      }
      merge = id("merge", JSON.stringify([head, base]));
      this.commits.set(merge, {
        tree: this.#treeOf(merged),
        parents: [base, head],
        message: "merge",
      });
    }
    return {
      number: pull.number,
      state: pull.state,
      head: { sha: head ?? "0".repeat(40), ref: pull.head },
      base: { ref: pull.base },
      merge_commit_sha: merge,
      mergeable: merge !== null,
      html_url: `https://github.test/${this.repository}/pull/${pull.number}`,
      draft: pull.draft,
    };
  }

  /** Serves one API request. */
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== FAKE_GITHUB_API) {
      return new Response("not the fake GitHub", { status: 502 });
    }
    if (request.headers.get("authorization") !== "Bearer ghs_fake") {
      return json({ message: "Bad credentials" }, 401);
    }
    this.requests.push(`${request.method} ${url.pathname}`);
    if (this.rateLimited > 0) {
      this.rateLimited -= 1;
      return new Response(JSON.stringify({ message: "rate limited" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": String(this.retryAfter) },
      });
    }
    const prefix = `/repos/${this.owner}/${this.repo}`;
    if (!url.pathname.startsWith(prefix)) {
      return json({ message: "Not Found" }, 404);
    }
    const path = url.pathname.slice(prefix.length);
    const body =
      request.method === "GET" || request.method === "DELETE"
        ? null
        : (JSON.parse(await request.text()) as Record<string, unknown>);
    let match: RegExpExecArray | null;
    if (
      (match = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path)) !== null &&
      request.method === "GET"
    ) {
      const commit = this.commits.get(match[1] ?? "");
      return commit === undefined
        ? json({ message: "Not Found" }, 404)
        : json({
            sha: match[1],
            tree: { sha: commit.tree },
            parents: commit.parents.map((sha) => ({ sha })),
          });
    }
    if (
      (match = /^\/git\/trees\/([0-9a-f]{40})$/.exec(path)) !== null &&
      request.method === "GET"
    ) {
      const sha = match[1] ?? "";
      if (!this.trees.has(sha)) {
        return json({ message: "Not Found" }, 404);
      }
      if (url.searchParams.get("recursive") === "1") {
        const listing: { path: string; type: string; sha: string; mode: string }[] = [];
        const walk = (tree: string, at: string): void => {
          for (const entry of this.trees.get(tree) ?? []) {
            const p = `${at}${entry.name}`;
            listing.push({
              path: p,
              type: entry.type,
              sha: entry.sha,
              mode: entry.type === "tree" ? "040000" : "100644",
            });
            if (entry.type === "tree") {
              walk(entry.sha, `${p}/`);
            }
          }
        };
        walk(sha, "");
        return json({
          sha,
          truncated: this.truncate,
          tree: this.truncate ? listing.slice(0, 1) : listing,
        });
      }
      return json({
        sha,
        truncated: false,
        tree: (this.trees.get(sha) ?? []).map((entry) => ({
          path: entry.name,
          type: entry.type,
          sha: entry.sha,
          mode: entry.type === "tree" ? "040000" : "100644",
        })),
      });
    }
    if (
      (match = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(path)) !== null &&
      request.method === "GET"
    ) {
      const bytes = this.blobs.get(match[1] ?? "");
      return bytes === undefined
        ? json({ message: "Not Found" }, 404)
        : json({ content: base64(bytes), encoding: "base64" });
    }
    if ((match = /^\/git\/ref\/heads\/(.+)$/.exec(path)) !== null) {
      const sha = this.branches.get(decodeURIComponent(match[1] ?? ""));
      return sha === undefined ? json({ message: "Not Found" }, 404) : json({ object: { sha } });
    }
    if ((match = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path)) !== null) {
      const [, base = "", head = ""] = match;
      const headLine = this.#ancestors(head);
      const baseLine = this.#ancestors(base);
      const status =
        base === head
          ? "identical"
          : headLine.includes(base)
            ? "ahead"
            : baseLine.includes(head)
              ? "behind"
              : "diverged";
      const fork = headLine.find((sha) => baseLine.includes(sha)) ?? null;
      if (fork === null) {
        // GitHub answers 404 for commits with no common ancestor.
        return json({ message: "No common ancestor between the commits." }, 404);
      }
      const all = headLine.slice(0, headLine.indexOf(fork)).reverse();
      const perPage = Number(url.searchParams.get("per_page") ?? "250");
      const page = Number(url.searchParams.get("page") ?? "1");
      const commits = all.slice((page - 1) * perPage, page * perPage);
      const before = this.files(this.commits.get(base)?.tree ?? "");
      const after = this.files(this.commits.get(head)?.tree ?? "");
      const files = [...new Set([...before.keys(), ...after.keys()])]
        .filter((p) => before.get(p) !== after.get(p))
        .sort()
        .map((filename) => ({ filename }));
      return json({
        status,
        total_commits: all.length,
        commits: commits.map((sha) => ({ sha })),
        files,
      });
    }
    if ((match = /^\/tarball\/([0-9a-f]{40})$/.exec(path)) !== null) {
      const commit = this.commits.get(match[1] ?? "");
      if (commit === undefined) {
        return json({ message: "Not Found" }, 404);
      }
      const top = `${this.owner}-${this.repo}-${(match[1] ?? "").slice(0, 7)}`;
      const entries: [string, Uint8Array][] = [];
      for (const [file, sha] of this.files(commit.tree)) {
        const bytes = this.blobs.get(sha) ?? new Uint8Array();
        entries.push([
          `${top}/${file}`,
          this.damagedInArchive.has(file) ? utf8(`${fromUtf8(bytes)}\ndamaged\n`) : bytes,
        ]);
      }
      return new Response(gzip(tar(entries, `${match[1] ?? ""}`)), {
        headers: { "content-type": "application/x-gzip" },
      });
    }
    if (path === "/git/blobs" && request.method === "POST") {
      return json({ sha: this.#blob(unbase64(String(body?.content ?? ""))) }, 201);
    }
    if (path === "/git/trees" && request.method === "POST") {
      const files = this.files(String(body?.base_tree ?? ""));
      for (const entry of (body?.tree ?? []) as { path: string; sha: string | null }[]) {
        if (entry.sha === null) {
          files.delete(entry.path);
        } else {
          files.set(entry.path, entry.sha);
        }
      }
      return json({ sha: this.#treeOf(files) }, 201);
    }
    if (path === "/git/commits" && request.method === "POST") {
      const sha = this.#commit(
        String(body?.tree ?? ""),
        (body?.parents ?? []) as string[],
        String(body?.message ?? ""),
      );
      return json({ sha }, 201);
    }
    if (path === "/git/refs" && request.method === "POST") {
      const ref = String(body?.ref ?? "").replace(/^refs\/heads\//, "");
      if (this.branches.has(ref)) {
        return json({ message: "Reference already exists" }, 422);
      }
      this.branches.set(ref, String(body?.sha ?? ""));
      return json({ ref: `refs/heads/${ref}` }, 201);
    }
    if ((match = /^\/git\/refs\/heads\/(.+)$/.exec(path)) !== null && request.method === "DELETE") {
      this.branches.delete(decodeURIComponent(match[1] ?? ""));
      return new Response(null, { status: 204 });
    }
    if (path === "/pulls" && request.method === "GET") {
      const head = url.searchParams.get("head")?.split(":")[1] ?? null;
      return json(
        [...this.pulls.values()]
          .filter((pull) => pull.state === "open" && (head === null || pull.head === head))
          .map((pull) => this.#pullJson(pull)),
      );
    }
    if (path === "/pulls" && request.method === "POST") {
      const number = this.pulls.size + 1;
      const pull: FakePull = {
        number,
        state: "open",
        head: String(body?.head ?? ""),
        base: String(body?.base ?? ""),
        draft: body?.draft === true,
        title: String(body?.title ?? ""),
        body: String(body?.body ?? ""),
        labels: [],
        reviewers: [],
      };
      this.pulls.set(number, pull);
      return json(this.#pullJson(pull), 201);
    }
    if ((match = /^\/pulls\/(\d+)$/.exec(path)) !== null && request.method === "GET") {
      const pull = this.pulls.get(Number(match[1]));
      return pull === undefined ? json({ message: "Not Found" }, 404) : json(this.#pullJson(pull));
    }
    if ((match = /^\/pulls\/(\d+)\/requested_reviewers$/.exec(path)) !== null) {
      const pull = this.pulls.get(Number(match[1]));
      const reviewers = (body?.reviewers ?? []) as string[];
      const teams = (body?.team_reviewers ?? []) as string[];
      if (pull === undefined || reviewers.some((r) => r === "nobody")) {
        return json({ message: "Reviews may only be requested from collaborators" }, 422);
      }
      pull.reviewers.push(...reviewers, ...teams.map((t) => `team:${t}`));
      return json({}, 201);
    }
    if ((match = /^\/issues\/(\d+)\/labels$/.exec(path)) !== null && request.method === "POST") {
      const pull = this.pulls.get(Number(match[1]));
      if (pull === undefined) {
        return json({ message: "Not Found" }, 404);
      }
      pull.labels.push(...((body?.labels ?? []) as string[]));
      return json([], 200);
    }
    if (path === "/check-runs" && request.method === "POST") {
      const output = (body?.output ?? {}) as Record<string, unknown>;
      this.checkRuns.push({
        headSha: String(body?.head_sha ?? ""),
        conclusion: String(body?.conclusion ?? ""),
        title: String(output.title ?? ""),
        summary: String(output.summary ?? ""),
        annotations: (output.annotations ?? []) as { path: string; message: string }[],
      });
      return json({ id: this.checkRuns.length }, 201);
    }
    return json({ message: `the fake GitHub does not serve ${request.method} ${path}` }, 404);
  }
}

function header(name: string, size: number, type: string): Uint8Array {
  const out = new Uint8Array(512);
  const put = (text: string, at: number, length: number): void => {
    out.set(new TextEncoder().encode(text).subarray(0, length), at);
  };
  put(name, 0, 100);
  put("0000644\0", 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124, 12);
  put("00000000000\0", 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  const sum = out.reduce((total, byte) => total + byte, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return out;
}

function padded(bytes: Uint8Array): Uint8Array[] {
  const rest = (512 - (bytes.byteLength % 512)) % 512;
  return [bytes, new Uint8Array(rest)];
}

function pax(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}${body}`.length !== length) {
    length = `${length}${body}`.length;
  }
  return new TextEncoder().encode(`${length}${body}`);
}

/** A tar archive as GitHub makes them: a PAX global header, then the files. */
function tar(entries: readonly [string, Uint8Array][], commit: string): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  const global = pax("comment", commit);
  parts.push(header("pax_global_header", global.byteLength, "g"), ...padded(global));
  for (const [name, bytes] of entries) {
    if (name.length > 100) {
      const record = pax("path", name);
      parts.push(header("PaxHeader", record.byteLength, "x"), ...padded(record));
    }
    parts.push(header(name, bytes.byteLength, "0"), ...padded(bytes));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** Gzips bytes as a stream. */
function gzip(bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> {
  return new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>);
}
