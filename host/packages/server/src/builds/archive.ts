/**
 * Reading a repository archive (GitHub's tarball of a commit, gzipped tar) as a stream:
 * only the files a build wants are kept in memory, one at a time; everything else is
 * skipped as it passes. Paths lose the archive's top directory (`owner-repo-sha/`).
 */

const BLOCK = 512;

/** A file of an archive. */
export interface ArchiveFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Exact reads over a byte stream. */
class StreamReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #buffer: Uint8Array = new Uint8Array(0);
  #done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  async #fill(length: number): Promise<void> {
    const parts = [this.#buffer];
    let have = this.#buffer.byteLength;
    while (have < length && !this.#done) {
      const { value, done } = await this.#reader.read();
      if (done) {
        this.#done = true;
      } else {
        parts.push(value);
        have += value.byteLength;
      }
    }
    if (parts.length > 1) {
      const joined = new Uint8Array(have);
      let at = 0;
      for (const part of parts) {
        joined.set(part, at);
        at += part.byteLength;
      }
      this.#buffer = joined;
    }
  }

  /** Exactly `length` bytes, or `null` at the end of the stream. */
  async read(length: number): Promise<Uint8Array | null> {
    await this.#fill(length);
    if (this.#buffer.byteLength < length) {
      if (this.#buffer.byteLength === 0) {
        return null;
      }
      throw new Error("the archive ends inside an entry");
    }
    const out = this.#buffer.slice(0, length);
    this.#buffer = this.#buffer.subarray(length);
    return out;
  }

  async skip(length: number): Promise<void> {
    let left = length;
    while (left > 0) {
      const step = Math.min(left, 1024 * 1024);
      if ((await this.read(step)) === null) {
        throw new Error("the archive ends inside an entry");
      }
      left -= step;
    }
  }

  async cancel(): Promise<void> {
    await this.#reader.cancel();
  }
}

function text(bytes: Uint8Array, from: number, length: number): string {
  const field = bytes.subarray(from, from + length);
  const end = field.indexOf(0);
  return new TextDecoder().decode(end < 0 ? field : field.subarray(0, end));
}

function octal(bytes: Uint8Array, from: number, length: number): number {
  const value = text(bytes, from, length).trim();
  if (!/^[0-7]*$/.test(value)) {
    throw new Error("an archive entry's size is not octal");
  }
  return value === "" ? 0 : Number.parseInt(value, 8);
}

/** The `path` record of a PAX extended header, if any. */
function paxPath(bytes: Uint8Array): string | null {
  const records = new TextDecoder().decode(bytes);
  let at = 0;
  while (at < records.length) {
    const space = records.indexOf(" ", at);
    const length = Number.parseInt(records.slice(at, space), 10);
    if (space < 0 || !Number.isFinite(length) || length <= 0) {
      return null;
    }
    const record = records.slice(space + 1, at + length - 1);
    if (record.startsWith("path=")) {
      return record.slice("path=".length);
    }
    at += length;
  }
  return null;
}

/**
 * The regular files of a gzipped tar stream whose path (top directory removed) `want`
 * accepts, in archive order.
 */
export async function* extractArchive(
  gzipped: ReadableStream<Uint8Array>,
  want: (path: string) => boolean,
): AsyncGenerator<ArchiveFile> {
  const reader = new StreamReader(
    gzipped.pipeThrough(
      new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>,
    ),
  );
  let longName: string | null = null;
  try {
    for (;;) {
      const header = await reader.read(BLOCK);
      if (header === null || header.every((byte) => byte === 0)) {
        return;
      }
      const size = octal(header, 124, 12);
      const type = String.fromCharCode(header[156] ?? 0);
      const padded = Math.ceil(size / BLOCK) * BLOCK;
      if (type === "x" || type === "L") {
        const body = await reader.read(padded);
        if (body === null) {
          throw new Error("the archive ends inside an entry");
        }
        longName =
          type === "x" ? paxPath(body.subarray(0, size)) : text(body, 0, size).replace(/\0+$/, "");
        continue;
      }
      const prefix = text(header, 345, 155);
      const name =
        longName ?? (prefix === "" ? text(header, 0, 100) : `${prefix}/${text(header, 0, 100)}`);
      longName = null;
      const slash = name.indexOf("/");
      const path = slash < 0 ? "" : name.slice(slash + 1);
      const regular = type === "0" || type === "\0";
      if (!regular || path === "" || !want(path)) {
        await reader.skip(padded);
        continue;
      }
      const body = await reader.read(padded);
      if (body === null) {
        throw new Error("the archive ends inside an entry");
      }
      yield { path, bytes: body.slice(0, size) };
    }
  } finally {
    await reader.cancel();
  }
}
