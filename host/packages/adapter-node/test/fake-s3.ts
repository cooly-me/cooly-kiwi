/**
 * An in-memory S3 endpoint (path-style) as a `fetch` function: PUT with `If-None-Match: *`,
 * GET with `Range`, HEAD, DELETE and ListObjectsV2 with continuation tokens. It checks that
 * every request is SigV4-signed.
 */
export function fakeS3(bucket: string): { fetch: typeof fetch; objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  const xml = (text: string): string =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const auth = request.headers.get("authorization") ?? "";
    if (
      !auth.startsWith("AWS4-HMAC-SHA256 Credential=") ||
      request.headers.get("x-amz-date") === null
    ) {
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    }
    const url = new URL(request.url);
    const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
    if (parts[0] !== bucket) {
      return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
    }
    const key = parts.slice(1).join("/");
    switch (request.method) {
      case "PUT": {
        if (request.headers.get("if-none-match") === "*" && objects.has(key)) {
          return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
        }
        objects.set(key, new Uint8Array(await request.arrayBuffer()));
        return new Response(null, { status: 200, headers: { etag: '"x"' } });
      }
      case "HEAD": {
        const object = objects.get(key);
        return object === undefined
          ? new Response(null, { status: 404 })
          : new Response(null, {
              status: 200,
              headers: { "content-length": String(object.byteLength) },
            });
      }
      case "DELETE":
        objects.delete(key);
        return new Response(null, { status: 204 });
      case "GET": {
        if (url.searchParams.get("list-type") === "2") {
          const prefix = url.searchParams.get("prefix") ?? "";
          const max = Number(url.searchParams.get("max-keys") ?? "1000");
          const after = url.searchParams.get("continuation-token") ?? "";
          const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
          const page = keys.slice(0, max);
          const truncated = keys.length > max;
          const contents = page
            .map(
              (k) =>
                `<Contents><Key>${xml(k)}</Key><Size>${objects.get(k)?.byteLength ?? 0}</Size></Contents>`,
            )
            .join("");
          const next = truncated
            ? `<NextContinuationToken>${xml(page.at(-1) ?? "")}</NextContinuationToken>`
            : "";
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${contents}${next}</ListBucketResult>`,
            { status: 200, headers: { "content-type": "application/xml" } },
          );
        }
        const object = objects.get(key);
        if (object === undefined) {
          return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
        }
        const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
        if (range === null) {
          return new Response(object, { status: 200 });
        }
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), object.byteLength - 1);
        if (start >= object.byteLength) {
          return new Response("<Error><Code>InvalidRange</Code></Error>", { status: 416 });
        }
        return new Response(object.slice(start, end + 1), { status: 206 });
      }
      default:
        return new Response(null, { status: 405 });
    }
  };
  return { fetch: handler as typeof fetch, objects };
}
