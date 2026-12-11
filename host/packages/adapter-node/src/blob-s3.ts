import { AwsClient } from "aws4fetch";
import {
  assertBlobKey,
  assertBlobPrefix,
  assertBlobRange,
  listLimit,
  type BlobHead,
  type BlobListEntry,
  type BlobListOptions,
  type BlobListPage,
  type BlobPutOptions,
  type BlobPutResult,
  type BlobRange,
  type BlobStore,
} from "@kiwi/ports";

export interface S3BlobStoreOptions {
  /** The S3 endpoint, e.g. `https://s3.eu-west-1.amazonaws.com` or a MinIO/R2 URL. */
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  /** Keys under this prefix in the bucket (ending in `/`), so a bucket can be shared. */
  readonly prefix?: string;
  /** Path-style addressing (`endpoint/bucket/key`), the default; virtual-hosted otherwise. */
  readonly pathStyle?: boolean;
  readonly fetch?: typeof fetch;
}

/**
 * The blob store on any S3-compatible service, signed with SigV4 by `aws4fetch`. Create-only
 * writes use `If-None-Match: *`, which S3, R2 and MinIO honour atomically.
 */
export class S3BlobStore implements BlobStore {
  readonly #client: AwsClient;
  readonly #base: string;
  readonly #prefix: string;

  constructor(readonly options: S3BlobStoreOptions) {
    this.#client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken === undefined ? {} : { sessionToken: options.sessionToken }),
      region: options.region,
      service: "s3",
    });
    const endpoint = new URL(options.endpoint);
    if (options.pathStyle === false) {
      endpoint.hostname = `${options.bucket}.${endpoint.hostname}`;
      this.#base = endpoint.origin;
    } else {
      this.#base = `${endpoint.origin}/${encodeURIComponent(options.bucket)}`;
    }
    this.#prefix = options.prefix ?? "";
    if (this.#prefix !== "") {
      assertBlobPrefix(this.#prefix);
    }
  }

  /** Signs and sends a request, retrying throttling and server errors with backoff. */
  async #send(url: string, init: RequestInit): Promise<Response> {
    const doFetch = this.options.fetch ?? fetch;
    for (let attempt = 0; ; attempt++) {
      const response = await doFetch(await this.#client.sign(url, init));
      if ((response.status !== 429 && response.status < 500) || attempt >= 3) {
        return response;
      }
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }

  #url(key: string): string {
    return `${this.#base}/${`${this.#prefix}${key}`.split("/").map(encodeURIComponent).join("/")}`;
  }

  async put(key: string, bytes: Uint8Array, options?: BlobPutOptions): Promise<BlobPutResult> {
    assertBlobKey(key);
    const headers: Record<string, string> = { "content-type": "application/octet-stream" };
    if (options?.ifAbsent === true) {
      headers["if-none-match"] = "*";
    }
    for (let attempt = 1; ; attempt++) {
      const response = await this.#send(this.#url(key), {
        method: "PUT",
        headers,
        body: bytes,
      });
      if (response.ok) {
        await response.body?.cancel();
        return { written: true };
      }
      if (response.status === 412) {
        await response.body?.cancel();
        return { written: false };
      }
      // 409: a concurrent conditional write to the key is in flight; S3 asks for a retry.
      if (response.status === 409 && attempt < 5) {
        await response.body?.cancel();
        continue;
      }
      throw await s3Error("PUT", key, response);
    }
  }

  async get(key: string, range?: BlobRange): Promise<Uint8Array | null> {
    assertBlobKey(key);
    if (range !== undefined) {
      assertBlobRange(range);
      if (range.length === 0) {
        return (await this.head(key)) === null ? null : new Uint8Array(0);
      }
    }
    const headers: Record<string, string> = {};
    if (range !== undefined) {
      headers.range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    }
    const response = await this.#send(this.#url(key), { method: "GET", headers });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (response.status === 416) {
      await response.body?.cancel();
      return (await this.head(key)) === null ? null : new Uint8Array(0);
    }
    if (!response.ok) {
      throw await s3Error("GET", key, response);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async head(key: string): Promise<BlobHead | null> {
    assertBlobKey(key);
    const response = await this.#send(this.#url(key), { method: "HEAD" });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await s3Error("HEAD", key, response);
    }
    return { size: Number(response.headers.get("content-length") ?? "0") };
  }

  async list(prefix: string, options?: BlobListOptions): Promise<BlobListPage> {
    assertBlobPrefix(prefix);
    const limit = listLimit(options);
    const url = new URL(`${this.#base}/`);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("prefix", `${this.#prefix}${prefix}`);
    url.searchParams.set("max-keys", String(limit));
    if (options?.cursor !== undefined) {
      url.searchParams.set("continuation-token", options.cursor);
    }
    const response = await this.#send(url.toString(), { method: "GET" });
    if (!response.ok) {
      throw await s3Error("LIST", prefix, response);
    }
    const xml = await response.text();
    const keys: BlobListEntry[] = [];
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const body = match[1] ?? "";
      const key = unescapeXml(/<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1] ?? "");
      const size = Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? "0");
      if (key.startsWith(this.#prefix)) {
        keys.push({ key: key.slice(this.#prefix.length), size });
      }
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
    return truncated && token !== undefined ? { keys, cursor: unescapeXml(token) } : { keys };
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      assertBlobKey(key);
    }
    // Single deletes: DeleteObjects needs a Content-MD5 some S3-compatible services check
    // differently, and GC deletes are rare enough not to need batching.
    const queue = [...keys];
    const worker = async (): Promise<void> => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        const response = await this.#send(this.#url(key), { method: "DELETE" });
        await response.body?.cancel();
        if (!response.ok && response.status !== 404) {
          throw await s3Error("DELETE", key, response);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, keys.length) }, worker));
  }
}

async function s3Error(operation: string, key: string, response: Response): Promise<Error> {
  const body = (await response.text().catch(() => "")).slice(0, 300);
  const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1] ?? "unknown";
  return new Error(`S3 ${operation} ${key} failed: ${response.status} ${code}`);
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
