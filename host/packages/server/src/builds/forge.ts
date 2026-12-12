import type { ForgeCredentials, InstallationToken } from "@kiwi/connect-client";
import { NonRetryableError, gitBlobId, type Clock } from "@kiwi/ports";
import { z } from "zod";
import { extractArchive, type ArchiveFile } from "./archive.js";
import type { RepositorySource } from "./source.js";

/**
 * The knowledge repository on GitHub, through the REST API with installation tokens: what
 * builds read (commits, trees, blobs, comparisons, refs), what PR checks post (check runs) and
 * what proposals write (blobs, trees, commits, refs, pull requests). Content flows directly
 * between GitHub and the deployment; Kiwi Connect only mints the tokens.
 */

export const GITHUB_API = "https://api.github.com";

/** `owner/name` of the knowledge repository. */
export interface RepositoryName {
  readonly owner: string;
  readonly name: string;
}

export function parseRepository(value: string): RepositoryName | null {
  const match = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(value);
  return match === null || match[1] === undefined || match[2] === undefined
    ? null
    : { owner: match[1], name: match[2] };
}

/** A failure GitHub answered; `retryable` for rate limits and server errors. */
export class ForgeError extends Error {
  override readonly name = "ForgeError";
  constructor(
    message: string,
    readonly status: number,
    /** For a rate limit: how long GitHub asked to wait. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500 || this.status === 403;
  }
}

export interface TreeEntry {
  readonly path: string;
  readonly sha: string;
  readonly type: "blob" | "tree" | "commit";
  readonly mode: string;
}

export interface Commit {
  readonly sha: string;
  readonly tree: string;
  readonly parents: readonly string[];
}

export type CompareStatus = "ahead" | "behind" | "identical" | "diverged";

export interface Comparison {
  readonly status: CompareStatus;
  /** The commits from `base` (excluded) to `head`, oldest first (GitHub lists at most 250). */
  readonly commits: readonly string[];
  readonly files: readonly string[];
}

export interface PullRequest {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly head: string;
  readonly headRef: string;
  readonly base: string;
  /** The test merge commit of head into base; `null` while GitHub computes it or on a conflict. */
  readonly mergeCommit: string | null;
  readonly mergeable: boolean | null;
  readonly htmlUrl: string;
  readonly draft: boolean;
}

export interface CheckAnnotation {
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly annotation_level: "notice" | "warning" | "failure";
  readonly message: string;
  readonly title?: string;
}

export interface CheckRun {
  readonly headSha: string;
  readonly conclusion: "success" | "failure" | "neutral";
  readonly title: string;
  readonly summary: string;
  readonly text?: string;
  readonly annotations: readonly CheckAnnotation[];
}

const commitSchema = z.object({
  sha: z.string(),
  tree: z.object({ sha: z.string() }),
  parents: z.array(z.object({ sha: z.string() })),
});

const treeSchema = z.object({
  sha: z.string(),
  truncated: z.boolean(),
  tree: z.array(
    z.object({
      path: z.string(),
      sha: z.string(),
      type: z.enum(["blob", "tree", "commit"]),
      mode: z.string(),
    }),
  ),
});

const blobSchema = z.object({ content: z.string(), encoding: z.string() });
const refSchema = z.object({ object: z.object({ sha: z.string() }) });
const compareSchema = z.object({
  status: z.enum(["ahead", "behind", "identical", "diverged"]),
  total_commits: z.number().int().optional(),
  commits: z.array(z.object({ sha: z.string() })),
  files: z.array(z.object({ filename: z.string() })).optional(),
});
const pullSchema = z.object({
  number: z.number().int(),
  state: z.enum(["open", "closed"]),
  head: z.object({ sha: z.string(), ref: z.string() }),
  base: z.object({ ref: z.string() }),
  merge_commit_sha: z.string().nullable().optional(),
  mergeable: z.boolean().nullable().optional(),
  html_url: z.string(),
  draft: z.boolean().optional(),
});
const shaSchema = z.object({ sha: z.string() });

const BLOB_MAX = 1024 * 1024;
/** The longest wait for a rate limit the client sits out itself; past it the job retries. */
export const RATE_LIMIT_WAIT_MAX_MS = 60_000;
const RATE_LIMIT_ATTEMPTS = 4;
/** What GitHub accepts in a check run's summary and text. */
export const CHECK_TEXT_MAX = 65_535;
/** Annotations GitHub accepts in one check run request. */
export const CHECK_ANNOTATIONS_MAX = 50;
/** Commits a comparison lists per page, and the most pages read. */
const COMPARE_PAGE = 100;
const COMPARE_PAGES = 100;
const TOKEN_MARGIN_MS = 5 * 60_000;

function fromBase64(text: string): Uint8Array {
  const binary = atob(text.replace(/\s/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** A client of the knowledge repository for one invocation; it keeps its token until near expiry. */
export class ForgeClient implements RepositorySource {
  readonly repository: RepositoryName;
  readonly #credentials: ForgeCredentials;
  readonly #fetch: typeof globalThis.fetch;
  readonly #clock: Clock;
  readonly #api: string;
  readonly #sleep: (ms: number) => Promise<void>;
  #token: InstallationToken | null = null;

  constructor(options: {
    readonly credentials: ForgeCredentials;
    readonly repository: RepositoryName;
    readonly fetch: typeof globalThis.fetch;
    readonly clock: Clock;
    readonly api?: string;
    readonly sleep?: (ms: number) => Promise<void>;
  }) {
    this.repository = options.repository;
    this.#credentials = options.credentials;
    this.#fetch = options.fetch;
    this.#clock = options.clock;
    this.#api = options.api ?? GITHUB_API;
    this.#sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))));
  }

  /**
   * How long a rate-limited answer asks to wait (`retry-after`, or until
   * `x-ratelimit-reset`), with a margin past the reset that grows with each attempt;
   * `null` when the answer is no rate limit.
   */
  #rateLimitWait(response: Response, attempt: number): number | null {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = response.headers.get("retry-after");
    const limited =
      response.status === 429 ||
      (response.status === 403 && (remaining === "0" || retryAfter !== null));
    if (!limited) {
      return null;
    }
    let wait = 60_000;
    if (retryAfter !== null && /^\d+$/.test(retryAfter)) {
      wait = Number(retryAfter) * 1000;
    } else {
      const reset = Number(response.headers.get("x-ratelimit-reset") ?? "");
      if (Number.isFinite(reset) && reset > 0) {
        wait = reset * 1000 - this.#clock.now();
      }
    }
    return Math.max(0, wait) + 1000 * 2 ** attempt;
  }

  /** Sends a request, sitting out short rate limits. */
  async #send(path: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#api}${path}`, init);
      } catch (error) {
        throw new ForgeError(
          `GitHub could not be reached (${error instanceof Error ? error.message : String(error)})`,
          0,
        );
      }
      const wait = this.#rateLimitWait(response, attempt);
      if (wait === null) {
        return response;
      }
      await response.body?.cancel();
      if (wait > RATE_LIMIT_WAIT_MAX_MS || attempt + 1 >= RATE_LIMIT_ATTEMPTS) {
        throw new ForgeError(
          `GitHub's rate limit holds ${init.method ?? "GET"} ${path} for ${Math.ceil(wait / 1000)} s`,
          response.status,
          wait,
        );
      }
      await this.#sleep(wait);
    }
  }

  async #authorization(): Promise<string> {
    const token = this.#token;
    if (token === null || Date.parse(token.expiresAt) - TOKEN_MARGIN_MS <= this.#clock.now()) {
      this.#token = await this.#credentials.installationToken({
        repositories: [this.repository.name],
      });
    }
    return `Bearer ${(this.#token as InstallationToken).token}`;
  }

  #repo(path: string): string {
    return `/repos/${this.repository.owner}/${this.repository.name}${path}`;
  }

  async #request(
    method: string,
    path: string,
    body?: unknown,
    accept: readonly number[] = [200, 201],
  ): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "kiwi",
      authorization: await this.#authorization(),
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await this.#send(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!accept.includes(response.status)) {
      throw new ForgeError(
        `GitHub answered ${method} ${path} with ${response.status}`,
        response.status,
      );
    }
    const text = await response.text();
    let json: unknown = null;
    if (text !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        throw new ForgeError(`GitHub answered ${method} ${path} with text that is not JSON`, 502);
      }
    }
    return { status: response.status, json };
  }

  async #get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    return parse(schema, (await this.#request("GET", this.#repo(path))).json, path);
  }

  async #post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    return parse(schema, (await this.#request("POST", this.#repo(path), body)).json, path);
  }

  async commit(sha: string): Promise<Commit> {
    const commit = await this.#get(`/git/commits/${sha}`, commitSchema);
    return { sha: commit.sha, tree: commit.tree.sha, parents: commit.parents.map((p) => p.sha) };
  }

  /**
   * Every entry of a tree, recursively. A recursive listing GitHub truncated is walked
   * subtree by subtree instead.
   */
  async tree(sha: string): Promise<readonly TreeEntry[]> {
    const recursive = await this.#get(`/git/trees/${sha}?recursive=1`, treeSchema);
    if (!recursive.truncated) {
      return recursive.tree;
    }
    const out: TreeEntry[] = [];
    const walk = async (tree: string, prefix: string): Promise<void> => {
      const level = await this.#get(`/git/trees/${tree}`, treeSchema);
      if (level.truncated) {
        throw new NonRetryableError(`the tree ${tree} has more entries than GitHub lists`);
      }
      for (const entry of level.tree) {
        const path = `${prefix}${entry.path}`;
        out.push({ ...entry, path });
        if (entry.type === "tree") {
          await walk(entry.sha, `${path}/`);
        }
      }
    };
    await walk(sha, "");
    return out;
  }

  async blob(sha: string): Promise<Uint8Array> {
    const blob = await this.#get(`/git/blobs/${sha}`, blobSchema);
    if (blob.encoding !== "base64") {
      throw new ForgeError(`blob ${sha} came as ${blob.encoding}`, 502);
    }
    const bytes = fromBase64(blob.content);
    if (bytes.byteLength > BLOB_MAX * 10) {
      throw new NonRetryableError(`blob ${sha} is larger than a document may be`);
    }
    // The bytes are the blob's only when they hash to its id; anything else is retried.
    if (gitBlobId(bytes) !== sha) {
      throw new ForgeError(`blob ${sha} came with bytes of another blob`, 502);
    }
    return bytes;
  }

  /** The commit a branch points at, or `null` when it does not exist. */
  async branch(name: string): Promise<string | null> {
    try {
      return (await this.#get(`/git/ref/heads/${encodeURIComponent(name)}`, refSchema)).object.sha;
    } catch (error) {
      if (error instanceof ForgeError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * How `head` relates to `base`, with the commits between (every page of them). Commits
   * with no common ancestor (GitHub answers 404) have diverged.
   */
  async compare(base: string, head: string): Promise<Comparison> {
    const page = (n: number) =>
      this.#get(`/compare/${base}...${head}?per_page=${COMPARE_PAGE}&page=${n}`, compareSchema);
    let first: z.infer<typeof compareSchema>;
    try {
      first = await page(1);
    } catch (error) {
      if (error instanceof ForgeError && error.status === 404) {
        return { status: "diverged", commits: [], files: [] };
      }
      throw error;
    }
    const commits = first.commits.map((c) => c.sha);
    const total = first.total_commits ?? commits.length;
    for (
      let n = 2, last = first.commits.length;
      commits.length < total && last === COMPARE_PAGE && n <= COMPARE_PAGES;
      n += 1
    ) {
      const next = await page(n);
      commits.push(...next.commits.map((c) => c.sha));
      last = next.commits.length;
    }
    return {
      status: first.status,
      commits,
      files: (first.files ?? []).map((f) => f.filename),
    };
  }

  /**
   * The files of a commit's archive (`/tarball/<commit>`) that `want` accepts, streamed:
   * one request for a whole tree instead of one per blob.
   */
  async *archive(commit: string, want: (path: string) => boolean): AsyncGenerator<ArchiveFile> {
    const response = await this.#send(this.#repo(`/tarball/${commit}`), {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "kiwi",
        authorization: await this.#authorization(),
      },
    });
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel();
      throw new ForgeError(
        `GitHub answered the archive of ${commit} with ${response.status}`,
        response.status,
      );
    }
    yield* extractArchive(response.body, want);
  }

  async pull(number: number): Promise<PullRequest> {
    return pullOf(await this.#get(`/pulls/${number}`, pullSchema));
  }

  /** The open pull request from `branch` of this repository, if any. */
  async pullFrom(branch: string): Promise<PullRequest | null> {
    const head = encodeURIComponent(`${this.repository.owner}:${branch}`);
    const pulls = await this.#get(`/pulls?state=open&head=${head}`, z.array(pullSchema));
    const first = pulls[0];
    return first === undefined ? null : pullOf(first);
  }

  /**
   * Posts a completed check run. GitHub takes at most 65,535 characters of summary and of
   * text, and 50 annotations a request: what does not fit is cut with a notice saying so.
   */
  async createCheckRun(run: CheckRun): Promise<void> {
    const cut = (value: string): string => {
      if (value.length <= CHECK_TEXT_MAX) {
        return value;
      }
      const notice = "\n\n(The rest is cut: a check run shows at most 65,535 characters.)";
      return value.slice(0, CHECK_TEXT_MAX - notice.length) + notice;
    };
    const extra = run.annotations.length - CHECK_ANNOTATIONS_MAX;
    const summary =
      extra > 0 ? `${run.summary}\n\n${extra} more annotations are not shown.` : run.summary;
    await this.#post(
      "/check-runs",
      {
        name: "kiwi",
        head_sha: run.headSha,
        status: "completed",
        conclusion: run.conclusion,
        output: {
          title: run.title.slice(0, 255),
          summary: cut(summary),
          ...(run.text === undefined ? {} : { text: cut(run.text) }),
          annotations: run.annotations.slice(0, CHECK_ANNOTATIONS_MAX),
        },
      },
      z.unknown(),
    );
  }

  async createBlob(content: Uint8Array): Promise<string> {
    return (
      await this.#post("/git/blobs", { content: toBase64(content), encoding: "base64" }, shaSchema)
    ).sha;
  }

  /** A tree on `base` with entries set (a blob sha) or removed (`null`). */
  async createTree(
    base: string,
    entries: readonly { readonly path: string; readonly sha: string | null }[],
  ): Promise<string> {
    return (
      await this.#post(
        "/git/trees",
        {
          base_tree: base,
          tree: entries.map((entry) => ({
            path: entry.path,
            mode: "100644",
            type: "blob",
            sha: entry.sha,
          })),
        },
        shaSchema,
      )
    ).sha;
  }

  async createCommit(message: string, tree: string, parents: readonly string[]): Promise<string> {
    return (await this.#post("/git/commits", { message, tree, parents }, shaSchema)).sha;
  }

  /** Creates `refs/heads/<branch>` at `sha`; `false` when it already exists. */
  async createBranch(branch: string, sha: string): Promise<boolean> {
    const result = await this.#request(
      "POST",
      this.#repo("/git/refs"),
      { ref: `refs/heads/${branch}`, sha },
      [201, 422],
    );
    return result.status === 201;
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.#request(
      "DELETE",
      this.#repo(`/git/refs/heads/${encodeURIComponent(branch)}`),
      undefined,
      [204, 404, 422],
    );
  }

  async createPull(options: {
    readonly title: string;
    readonly head: string;
    readonly base: string;
    readonly body: string;
    readonly draft: boolean;
  }): Promise<PullRequest> {
    return pullOf(await this.#post("/pulls", options, pullSchema));
  }

  async addLabels(issue: number, labels: readonly string[]): Promise<void> {
    await this.#post(`/issues/${issue}/labels`, { labels }, z.unknown());
  }

  /** Requests one reviewer (`login` or `org/team`); `false` when GitHub refuses. */
  async requestReviewer(pull: number, reviewer: string): Promise<boolean> {
    const team = reviewer.includes("/") ? reviewer.slice(reviewer.indexOf("/") + 1) : null;
    const result = await this.#request(
      "POST",
      this.#repo(`/pulls/${pull}/requested_reviewers`),
      team === null ? { reviewers: [reviewer] } : { team_reviewers: [team] },
      [201, 422, 404],
    );
    return result.status === 201;
  }
}

function pullOf(pull: z.infer<typeof pullSchema>): PullRequest {
  return {
    number: pull.number,
    state: pull.state,
    head: pull.head.sha,
    headRef: pull.head.ref,
    base: pull.base.ref,
    mergeCommit: pull.merge_commit_sha ?? null,
    mergeable: pull.mergeable ?? null,
    htmlUrl: pull.html_url,
    draft: pull.draft ?? false,
  };
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ForgeError(`GitHub answered ${what} with an unexpected shape`, 502);
  }
  return parsed.data;
}
