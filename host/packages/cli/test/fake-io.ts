import type { Io, Loopback, RunOptions, RunResult } from "../src/io.js";

export type Route = (request: Request) => Promise<Response | null> | Response | null;
export type Runner = (
  command: string,
  args: readonly string[],
  options: RunOptions,
) => RunResult | Promise<RunResult>;

export interface RunCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
}

/**
 * An `Io` over memory: files in a map, HTTP answered by routes (an unanswered request
 * fails the test), commands by a runner, time that moves only when the CLI sleeps.
 */
export class FakeIo implements Io {
  readonly files = new Map<string, string>();
  readonly privateFiles = new Set<string>();
  readonly stdout: string[] = [];
  readonly stderr: string[] = [];
  readonly runs: RunCall[] = [];
  readonly opened: string[] = [];
  readonly requests: Request[] = [];
  readonly answers: string[] = [];
  routes: Route[] = [];
  runner: Runner = () => ({ code: 0, stdout: "", stderr: "" });
  /** What the loopback listener receives once the browser was "opened" on the URL. */
  onBrowser: (url: URL) => URL | null = () => null;
  stdin = "";
  clock = 1_700_000_000_000;
  interactive = false;
  env: Record<string, string | undefined> = {};
  readonly cwd = "/work";

  out(line: string): void {
    this.stdout.push(line);
  }

  err(line: string): void {
    this.stderr.push(line);
  }

  async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input instanceof Request ? input : String(input), init);
    this.requests.push(request.clone());
    for (const route of this.routes) {
      const response = await route(request.clone());
      if (response !== null) return response;
    }
    throw new Error(`unexpected request ${request.method} ${request.url}`);
  }

  async run(
    command: string,
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<RunResult> {
    this.runs.push({ command, args, input: options.input });
    return this.runner(command, args, options);
  }

  async readFile(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async writeFile(path: string, text: string): Promise<void> {
    this.files.set(path, text);
  }

  async writePrivateFile(path: string, text: string): Promise<void> {
    this.files.set(path, text);
    this.privateFiles.add(path);
  }

  async ask(): Promise<string> {
    return this.answers.shift() ?? "";
  }

  async askSecret(): Promise<string> {
    return this.answers.shift() ?? "";
  }

  async readStdin(): Promise<string> {
    return this.stdin;
  }

  #pending: URL | null = null;

  async openBrowser(url: string): Promise<void> {
    this.opened.push(url);
    this.#pending = this.onBrowser(new URL(url)) ?? this.#pending;
  }

  async listenLoopback(): Promise<Loopback> {
    return {
      port: 53_682,
      next: async () => {
        if (this.#pending === null) throw new Error("no sign-in arrived in time");
        return this.#pending;
      },
      close: async () => undefined,
    };
  }

  async sleep(ms: number): Promise<void> {
    this.clock += ms;
  }

  now(): number {
    return this.clock;
  }

  /** Everything written to standard error, as one text. */
  get errors(): string {
    return this.stderr.join("\n");
  }
}

/** A JSON answer. */
export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

/** A route for one method and URL (exact, or a prefix ending in `*`). */
export function on(
  method: string,
  url: string,
  answer: (request: Request) => Response | Promise<Response>,
): Route {
  return (request) => {
    const matches = url.endsWith("*")
      ? request.url.startsWith(url.slice(0, -1))
      : request.url === url;
    return request.method === method && matches ? answer(request) : null;
  };
}
