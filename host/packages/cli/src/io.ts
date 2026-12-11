import { execFile } from "node:child_process";
import { chmod, chown, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

/** What a command run printed and how it ended. */
export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Written to the command's standard input, then closed. */
  readonly input?: string;
  readonly cwd?: string;
}

/** Who owns a file: its user and group ids. */
export interface Owner {
  readonly uid: number;
  readonly gid: number;
}

/** A listener on the loopback address for one OAuth redirect. */
export interface Loopback {
  readonly port: number;
  /** The first request to `/callback`, as its full URL. */
  next(timeoutMs: number): Promise<URL>;
  close(): Promise<void>;
}

/**
 * Everything the CLI does outside its own logic: output, prompts, files, processes, HTTP and
 * time. Commands take an `Io`, so tests drive them with fakes and nothing else reaches the
 * terminal, the file system or the network.
 */
export interface Io {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** Whether a person is at the terminal (prompts are possible). */
  readonly interactive: boolean;
  /** A line on standard output. */
  out(line: string): void;
  /** A line on standard error: progress, prompts and failures. */
  err(line: string): void;
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
  run(command: string, args: readonly string[], options?: RunOptions): Promise<RunResult>;
  /** The file's text, or `null` when it does not exist. */
  readFile(path: string): Promise<string | null>;
  /** Writes the file (its directory created). */
  writeFile(path: string, text: string): Promise<void>;
  /**
   * Writes the file (its directory created, mode 700), readable by its owner only (mode 600).
   * With `owner`, the file and its directory are given to that user and group.
   */
  writePrivateFile(path: string, text: string, owner?: Owner): Promise<void>;
  /** Removes a file; nothing when it does not exist. */
  removeFile(path: string): Promise<void>;
  /** Who owns a path, `null` when it does not exist. */
  ownerOf(path: string): Promise<Owner | null>;
  /** This process's user id, `null` where there is none (Windows). */
  uid(): number | null;
  /** Asks a question and returns the line typed. */
  ask(question: string): Promise<string>;
  /** Asks for a secret without echoing it. */
  askSecret(question: string): Promise<string>;
  /** Everything piped to standard input. */
  readStdin(): Promise<string>;
  /** Opens a URL in the person's browser, when there is one. */
  openBrowser(url: string): Promise<void>;
  listenLoopback(): Promise<Loopback>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

function runProcess(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      [...args],
      { cwd: options.cwd, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

function question(prompt: string, muted: boolean): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    if (muted) {
      const write = (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput;
      (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = (
        text: string,
      ) => {
        write.call(rl, text.startsWith(prompt) ? prompt : "");
      };
    }
    rl.question(prompt, (answer) => {
      rl.close();
      if (muted) {
        process.stderr.write("\n");
      }
      resolve(answer);
    });
  });
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function browserCommand(platform: NodeJS.Platform): readonly [string, readonly string[]] {
  if (platform === "darwin") return ["open", []];
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler"]];
  return ["xdg-open", []];
}

async function listenLoopback(): Promise<Loopback> {
  const waiting: ((url: URL) => void)[] = [];
  const arrived: URL[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, { "content-type": "text/plain; charset=utf-8" })
      .end("Kiwi received the sign-in. Return to the terminal.\n");
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const full = new URL(`http://127.0.0.1:${port}${url.pathname}${url.search}`);
    const waiter = waiting.shift();
    if (waiter === undefined) {
      arrived.push(full);
    } else {
      waiter(full);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    next: (timeoutMs) =>
      new Promise<URL>((resolve, reject) => {
        const early = arrived.shift();
        if (early !== undefined) {
          resolve(early);
          return;
        }
        const waiter = (url: URL) => {
          clearTimeout(timer);
          resolve(url);
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(waiter), 1);
          reject(new Error("no sign-in arrived in time"));
        }, timeoutMs);
        waiting.push(waiter);
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The process's own `Io`: the terminal, the file system, child processes and the network. */
export function processIo(): Io {
  return {
    env: process.env,
    cwd: process.cwd(),
    interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    fetch: (input, init) => globalThis.fetch(input, init),
    run: (command, args, options = {}) => runProcess(command, args, options),
    readFile: async (path) => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    writeFile: async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    },
    writePrivateFile: async (path, text, owner) => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, text, { mode: 0o600 });
      await chmod(path, 0o600);
      if (owner !== undefined) {
        await chown(dirname(path), owner.uid, owner.gid);
        await chown(path, owner.uid, owner.gid);
      }
    },
    removeFile: (path) => rm(path, { force: true }),
    ownerOf: async (path) => {
      try {
        const info = await stat(path);
        return { uid: info.uid, gid: info.gid };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    uid: () => process.getuid?.() ?? null,
    ask: (prompt) => question(prompt, false),
    askSecret: (prompt) => question(prompt, true),
    readStdin: () => readAll(process.stdin),
    openBrowser: async (url) => {
      const [command, args] = browserCommand(process.platform);
      await runProcess(command, [...args, url], {});
    },
    listenLoopback,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}
