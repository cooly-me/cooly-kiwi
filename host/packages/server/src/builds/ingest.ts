import { encodeVectors } from "@kiwi/engine";
import {
  NonRetryableError,
  PortError,
  isPortError,
  randomId,
  sha256Hex,
  utf8,
  type JobContext,
  type JobDefinition,
  type JsonValue,
  type MemtableRow,
  type MemtableWrite,
} from "@kiwi/ports";
import { z } from "zod";
import type { IngestRequest, IngestService } from "../orchestration.js";
import { BLOB_LAYOUT } from "../snapshots.js";
import { BlockCache } from "./blocks.js";
import { releaseHeld } from "./build-job.js";
import { JOB_KINDS, type BuildContext } from "./deps.js";
import {
  activate,
  hydrate,
  manifestBytes,
  readJson,
  stepJson,
  storeSnapshot,
  writeJson,
} from "./publish.js";
import {
  compileRecord,
  compileStamp,
  packSource,
  recordCorpus,
  servedGovernance,
  unpackSource,
  type RecordCorpus,
  type ServedGovernance,
} from "./records.js";

/**
 * Record ingest (`POST /ingest/<corpus>` with a Kiwi token holding `kiwi:ingest:<corpus>`,
 * or the same calls through an RPC binding on the platform account). A body is one call:
 *
 * - `{"op": "write", "records": [{path, version, content} | {path, version, delete: true}]}`
 *   upserts and deletes records with monotonic versions (a replay or an older version is a
 *   no-op). Each record compiles into the shard's memtable, where it is searchable once
 *   embedded; a flush job turns the memtable into a segment.
 * - `{"op": "begin"}` opens a reconcile session and answers its id; `{"op": "put", session,
 *   records}` writes like `write` and counts the paths; `{"op": "commit", session, count,
 *   version}` deletes every record the session did not put, only when the session counted
 *   exactly `count` records, at least one and at most `max_rows`; `{"op": "abort", session}`.
 *
 * Paths fall under the corpus's prefixes; frontmatter `access:` is refused (a record's access
 * comes from `KIWIOWNERS`). Every refused record emits `kiwi.ingest.rejected`; a committed
 * session emits `kiwi.reconcile.done`.
 */

/** Records per call. */
export const MAX_RECORDS = 500;
/** Bytes of a request body. */
export const MAX_BODY = 8 * 1024 * 1024;
/** How long a reconcile session stays open. */
export const SESSION_TTL_MS = 24 * 3_600_000;
/** The shard of a record corpus whose memtable takes its records. */
export const MEMTABLE_SHARD = 0;
/** Memtable rows read per call. */
const MEMTABLE_PAGE = 500;
/** How long a writer refused by a full memtable waits, in seconds. */
export const BUSY_RETRY_SECONDS = 60;
/** Rows one flush writes into a segment; the next flush takes the rest. */
export const FLUSH_ROWS = 2_000;

const path = z.string().min(4).max(512);
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const record = z.union([
  z.object({ path, version, content: z.string().max(1024 * 1024) }).strict(),
  z.object({ path, version, delete: z.literal(true) }).strict(),
]);
const records = z.array(record).min(1).max(MAX_RECORDS);
const session = z.string().regex(/^[0-9a-f]{32}$/);

export const ingestBodySchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("write"), records }).strict(),
  z.object({ op: z.literal("begin") }).strict(),
  z.object({ op: z.literal("put"), session, records }).strict(),
  z.object({ op: z.literal("commit"), session, count: z.number().int().min(0), version }).strict(),
  z.object({ op: z.literal("abort"), session }).strict(),
]);

export type IngestBody = z.infer<typeof ingestBodySchema>;
type IngestRecord = z.infer<typeof record>;

export interface Rejection {
  readonly path: string;
  readonly reason: "path" | "access" | "compile" | "id";
  readonly message: string;
}

/** What an ingest call answers. */
export type IngestAnswer =
  | {
      readonly ok: true;
      readonly applied?: number;
      readonly ignored?: number;
      readonly rejected?: readonly Rejection[];
      readonly session?: string;
      readonly deleted?: number;
      /** The flush job the call started. */
      readonly flush?: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly message: string;
    };

function refuse(status: number, error: string, message: string): IngestAnswer {
  return { ok: false, status, error, message };
}

interface SessionMeta {
  readonly principal: string;
  readonly started: number;
}

function documentPath(file: string): string {
  return file.endsWith(".md") ? file.slice(0, -3) : file;
}

/** Whether a record path is a document path under one of the corpus's prefixes. */
export function recordPathAllowed(corpus: RecordCorpus, file: string): boolean {
  const parts = file.split("/");
  return (
    file.endsWith(".md") &&
    parts.every((part) => part !== "" && part !== "." && part !== ".." && !part.startsWith(".")) &&
    corpus.prefixes.some((prefix) => file.startsWith(prefix))
  );
}

export class RecordIngest implements IngestService {
  readonly #context: BuildContext;

  constructor(context: BuildContext) {
    this.#context = context;
  }

  /** The HTTP entry: the server authenticated the token and checked its scope. */
  async handle(ingest: IngestRequest): Promise<Response> {
    if (ingest.request.method !== "POST") {
      return Response.json(
        { error: "method_not_allowed" },
        { status: 405, headers: { allow: "POST" } },
      );
    }
    const length = Number(ingest.request.headers.get("content-length") ?? "0");
    if (length > MAX_BODY) {
      return Response.json({ error: "too_large" }, { status: 413 });
    }
    const text = await ingest.request.text();
    if (utf8(text).byteLength > MAX_BODY) {
      return Response.json({ error: "too_large" }, { status: 413 });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return Response.json(
        { error: "invalid_request", message: "the body is not JSON" },
        { status: 400 },
      );
    }
    const answer = await this.ingest(ingest.corpus, ingest.principal, body);
    if (!answer.ok) {
      return Response.json(
        { error: answer.error, message: answer.message },
        {
          status: answer.status,
          ...(answer.status === 503
            ? { headers: { "retry-after": String(BUSY_RETRY_SECONDS) } }
            : {}),
        },
      );
    }
    return Response.json(
      {
        ...(answer.applied === undefined ? {} : { applied: answer.applied }),
        ...(answer.ignored === undefined ? {} : { ignored: answer.ignored }),
        ...(answer.rejected === undefined ? {} : { rejected: answer.rejected }),
        ...(answer.session === undefined ? {} : { session: answer.session }),
        ...(answer.deleted === undefined ? {} : { deleted: answer.deleted }),
        ...(answer.flush === undefined ? {} : { flush: answer.flush }),
      },
      { status: 200 },
    );
  }

  /**
   * The RPC entry for a binding on the same platform account: the binding is the credential,
   * and the caller names who writes, a principal of the served directory.
   */
  async rpc(corpusName: string, principal: string, raw: unknown): Promise<IngestAnswer> {
    const governance = await servedGovernance(this.#context);
    if (governance === null) {
      return refuse(404, "not_found", `${corpusName} is not a record corpus`);
    }
    const directory = this.#context.deps.engine.governance(governance.files).directory;
    if (!directory.principals.some((entry) => entry.id === principal)) {
      return refuse(403, "unknown_principal", `${principal} is not in principals.yaml`);
    }
    // The deny-list holds for a binding's caller as for a token's.
    const denied = await this.#context
      .coordinatorOf(this.#context.corpus)
      .denied([`principal:${principal}`]);
    if (denied.length > 0) {
      return refuse(403, "denied", `${principal} is denied`);
    }
    return this.ingest(corpusName, principal, raw);
  }

  /** The ingest calls, once the caller is known. */
  async ingest(corpusName: string, principal: string, raw: unknown): Promise<IngestAnswer> {
    const parsed = ingestBodySchema.safeParse(raw);
    if (!parsed.success) {
      return refuse(400, "invalid_request", z.prettifyError(parsed.error));
    }
    let target: { governance: ServedGovernance; corpus: RecordCorpus };
    try {
      target = await recordCorpus(this.#context, corpusName);
    } catch (error) {
      if (isPortError(error, "not_found")) {
        return refuse(404, "not_found", `${corpusName} is not a record corpus`);
      }
      throw error;
    }
    const body = parsed.data;
    switch (body.op) {
      case "write":
        return this.#write(target, principal, body.records);
      case "begin":
        return this.#begin(target.corpus, principal);
      case "put": {
        const meta = await this.#session(target.corpus, body.session);
        if (meta === null) {
          return refuse(404, "unknown_session", "the session is unknown or expired");
        }
        if (meta.principal !== principal) {
          return refuse(403, "not_your_session", "a session takes calls from who began it");
        }
        const paths = new Set(await this.#sessionPaths(target.corpus, body.session));
        for (const r of body.records) {
          paths.add(r.path);
        }
        if (paths.size > target.corpus.maxRows) {
          return refuse(
            413,
            "too_many_rows",
            `a session counts at most ${target.corpus.maxRows} records`,
          );
        }
        const answer = await this.#write(target, principal, body.records);
        if (answer.ok) {
          const accepted = body.records
            .filter((r) => !(answer.rejected ?? []).some((x) => x.path === r.path))
            .map((r) => r.path);
          await writeJson(
            this.#context,
            `${BLOB_LAYOUT.ingestSession(target.corpus.name, body.session)}puts/${randomId(this.#context.deps.random)}`,
            accepted,
          );
        }
        return answer;
      }
      case "commit":
      case "abort": {
        const meta = await this.#session(target.corpus, body.session);
        if (meta === null) {
          return refuse(404, "unknown_session", "the session is unknown or expired");
        }
        if (meta.principal !== principal) {
          return refuse(403, "not_your_session", "a session takes calls from who began it");
        }
        if (body.op === "abort") {
          await this.#drop(target.corpus, body.session);
          return { ok: true };
        }
        return this.#commit(target, body.session, body.count, body.version);
      }
    }
  }

  async #write(
    target: { governance: ServedGovernance; corpus: RecordCorpus },
    principal: string,
    batch: readonly IngestRecord[],
  ): Promise<IngestAnswer> {
    const { engine } = this.#context.deps;
    const governance = target.governance.files;
    const kiwiToml = governance[".kiwi/kiwi.toml"] ?? null;
    const rejected: Rejection[] = [];
    const writes: MemtableWrite[] = [];
    const embeds: { path: string; version: number; doc: Uint8Array; source: Uint8Array }[] = [];
    const stamp = compileStamp(governance);
    for (const r of batch) {
      if (!recordPathAllowed(target.corpus, r.path)) {
        rejected.push({
          path: r.path,
          reason: "path",
          message: `a record path is a .md path under ${target.corpus.prefixes.join(", ")}`,
        });
        continue;
      }
      if ("delete" in r) {
        writes.push({ op: "delete", path: r.path, version: r.version });
        continue;
      }
      let doc: Uint8Array;
      try {
        const bytes = utf8(r.content);
        const plan = engine.build.plan(null, {
          tree: [[r.path, sha256Hex(bytes)]],
          governance,
        });
        const entry = plan.compile[0];
        if (entry === undefined) {
          throw new Error("the record is not a document");
        }
        const key = BLOB_LAYOUT.compiled(entry.key);
        const cached = await this.#context.deps.blobs.get(key);
        doc = cached ?? engine.build.compile(r.path, bytes, entry.defaults, kiwiToml);
        if (cached === null) {
          await this.#context.deps.blobs.put(key, doc, { ifAbsent: true });
        }
      } catch (error) {
        rejected.push({
          path: r.path,
          reason: "compile",
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (engine.build.docFacts(doc).declaresAccess) {
        rejected.push({
          path: r.path,
          reason: "access",
          message: "a record's access comes from KIWIOWNERS; frontmatter access: is refused",
        });
        continue;
      }
      embeds.push({
        path: r.path,
        version: r.version,
        doc,
        source: await packSource(utf8(r.content)),
      });
    }
    // Ids a record would share with another record (served, or earlier in this call) are
    // refused here; the flush checks again what arrived concurrently.
    const head = await this.#context.coordinatorOf(target.corpus.name).head();
    const served = head === null ? null : await manifestBytes(this.#context, head.manifest);
    const claims = await new BlockCache(this.#context.deps.blobs).run((read) =>
      engine.build.claims(
        served,
        embeds.map((e) => e.doc),
        read,
      ),
    );
    const claiming = new Map(claims.map((claim) => [claim.doc, claim]));
    const accepted = embeds.filter((entry, index) => {
      const claim = claiming.get(index);
      if (claim !== undefined) {
        rejected.push({
          path: entry.path,
          reason: "id",
          message: `the id \`${claim.key}\` is already used by \`${claim.holder}\``,
        });
      }
      return claim === undefined;
    });
    embeds.splice(0, embeds.length, ...accepted);
    for (const entry of accepted) {
      writes.push({
        op: "upsert",
        path: entry.path,
        version: entry.version,
        body: entry.doc,
        stamp,
        source: entry.source,
      });
    }
    for (const rejection of rejected) {
      await this.#context.emit("kiwi.ingest.rejected", {
        corpus: target.corpus.name,
        principal,
        path: rejection.path,
        reason: rejection.reason,
        message: rejection.message.slice(0, 500),
      });
    }
    const shard = this.#context.deps.shards.shard({
      corpus: target.corpus.name,
      shard: MEMTABLE_SHARD,
    });
    let report: { applied: number; ignored: number };
    try {
      report = writes.length === 0 ? { applied: 0, ignored: 0 } : await shard.ingest(writes);
    } catch (error) {
      if (isPortError(error, "busy")) {
        // The memtable is full: it drains through a flush, and the caller writes again.
        await startFlush(this.#context, target.corpus.name);
        return refuse(503, "memtable_full", `${error.message} (retry in a minute)`);
      }
      throw error;
    }
    await this.#embed(target, embeds);
    const flush =
      report.applied > 0 ? await startFlush(this.#context, target.corpus.name) : undefined;
    return {
      ok: true,
      applied: report.applied,
      ignored: report.ignored,
      rejected,
      ...(flush === undefined ? {} : { flush }),
    };
  }

  /** Embeds written records now, so they are searchable before the next flush. */
  async #embed(
    target: { governance: ServedGovernance; corpus: RecordCorpus },
    docs: readonly { path: string; version: number; doc: Uint8Array }[],
  ): Promise<void> {
    const spec = this.#context.embedderSpec();
    const embedder = this.#context.deps.embedder;
    if (spec === null || embedder === null || docs.length === 0) {
      return;
    }
    const passages = docs.map((d) => ({
      ...d,
      passages: this.#context.deps.engine.build.passages(d.doc, target.governance.files, spec),
    }));
    const texts = passages.flatMap((p) => p.passages.map((x) => x.text));
    if (texts.length === 0) {
      return;
    }
    const result = await embedder.port.embed(texts, { kind: "document", lane: "backfill" });
    if (result.status !== "ok") {
      // Left unembedded: the flush counts them missing and a backfill writes them.
      return;
    }
    let at = 0;
    const writes: MemtableWrite[] = passages.map((p) => {
      const vectors = p.passages.map((x) => ({ hash: x.hash, vector: result.vectors[at++] ?? [] }));
      return { op: "vector", path: p.path, version: p.version, vector: encodeVectors(vectors) };
    });
    await this.#context.deps.shards
      .shard({ corpus: target.corpus.name, shard: MEMTABLE_SHARD })
      .ingest(writes);
  }

  async #begin(corpus: RecordCorpus, principal: string): Promise<IngestAnswer> {
    const id = randomId(this.#context.deps.random);
    const meta: SessionMeta = { principal, started: this.#context.deps.clock.now() };
    await writeJson(this.#context, `${BLOB_LAYOUT.ingestSession(corpus.name, id)}meta.json`, meta);
    return { ok: true, session: id };
  }

  async #session(corpus: RecordCorpus, id: string): Promise<SessionMeta | null> {
    try {
      const meta = await readJson<SessionMeta>(
        this.#context,
        `${BLOB_LAYOUT.ingestSession(corpus.name, id)}meta.json`,
      );
      return this.#context.deps.clock.now() - meta.started > SESSION_TTL_MS ? null : meta;
    } catch (error) {
      if (isPortError(error, "not_found")) {
        return null;
      }
      throw error;
    }
  }

  async #sessionPaths(corpus: RecordCorpus, id: string): Promise<string[]> {
    const out: string[] = [];
    const prefix = `${BLOB_LAYOUT.ingestSession(corpus.name, id)}puts/`;
    let cursor: string | undefined;
    do {
      const page = await this.#context.deps.blobs.list(prefix, {
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const entry of page.keys) {
        out.push(...(await readJson<string[]>(this.#context, entry.key)));
      }
      cursor = page.cursor;
    } while (cursor !== undefined);
    return out;
  }

  async #drop(corpus: RecordCorpus, id: string): Promise<void> {
    const prefix = BLOB_LAYOUT.ingestSession(corpus.name, id);
    let cursor: string | undefined;
    do {
      const page = await this.#context.deps.blobs.list(prefix, {
        ...(cursor === undefined ? {} : { cursor }),
      });
      await this.#context.deps.blobs.delete(page.keys.map((entry) => entry.key));
      cursor = page.cursor;
    } while (cursor !== undefined);
  }

  async #commit(
    target: { governance: ServedGovernance; corpus: RecordCorpus },
    id: string,
    count: number,
    deleteVersion: number,
  ): Promise<IngestAnswer> {
    const { corpus } = target;
    if ((await this.#session(corpus, id)) === null) {
      return refuse(404, "unknown_session", "the session is unknown or expired");
    }
    const seen = new Set(await this.#sessionPaths(corpus, id));
    if (seen.size === 0) {
      return refuse(409, "empty_session", "a session that put no record deletes nothing");
    }
    if (seen.size > corpus.maxRows) {
      return refuse(413, "too_many_rows", `a session counts at most ${corpus.maxRows} records`);
    }
    if (seen.size !== count) {
      return refuse(
        409,
        "count_mismatch",
        `the session put ${seen.size} records, not ${count}: nothing was deleted`,
      );
    }
    const existing = new Set<string>();
    const head = await this.#context.coordinatorOf(corpus.name).head();
    if (head !== null) {
      const info = this.#context.deps.engine.build.manifestInfo(
        await manifestBytes(this.#context, head.manifest),
      );
      for (const [docPath] of info.docs) {
        existing.add(`${docPath}.md`);
      }
    }
    const shard = this.#context.deps.shards.shard({ corpus: corpus.name, shard: MEMTABLE_SHARD });
    for await (const page of memtablePages(shard)) {
      for (const row of page) {
        if (row.deleted) {
          existing.delete(row.path);
        } else {
          existing.add(row.path);
        }
      }
    }
    const absent = [...existing].filter((p) => !seen.has(p)).sort();
    let applied = 0;
    let ignored = 0;
    for (let at = 0; at < absent.length; at += MAX_RECORDS) {
      const report = await shard.ingest(
        absent
          .slice(at, at + MAX_RECORDS)
          .map((p): MemtableWrite => ({ op: "delete", path: p, version: deleteVersion })),
      );
      applied += report.applied;
      ignored += report.ignored;
    }
    await this.#drop(corpus, id);
    await this.#context.emit("kiwi.reconcile.done", {
      corpus: corpus.name,
      counted: seen.size,
      deleted: applied,
      ignored,
    });
    const flush = applied > 0 ? await startFlush(this.#context, corpus.name) : undefined;
    return { ok: true, deleted: applied, ignored, ...(flush === undefined ? {} : { flush }) };
  }
}

/**
 * Starts the flush of a record corpus's memtable. Flushes are batched by minute and keyed by
 * the corpus's pointer generation, so records written after a flush published start another.
 */
export async function startFlush(context: BuildContext, corpus: string): Promise<string> {
  const head = await context.coordinatorOf(corpus).head();
  const minute = new Date(context.deps.clock.now())
    .toISOString()
    .slice(0, 16)
    .replace(/[-:T]/g, "");
  const id = `flush/${corpus}/${head?.generation ?? 0}/${minute}`;
  await context.deps.jobs.start(JOB_KINDS.flush, id, { corpus });
  return id;
}

/** Memtable rows page by page, in path order: never the whole memtable at once. */
export async function* memtablePages(shard: {
  memtable(after: string | null, limit: number): Promise<readonly MemtableRow[]>;
}): AsyncGenerator<readonly MemtableRow[]> {
  let after: string | null = null;
  for (;;) {
    const page = await shard.memtable(after, MEMTABLE_PAGE);
    if (page.length > 0) {
      yield page;
    }
    const last = page.at(-1);
    if (page.length < MEMTABLE_PAGE || last === undefined) {
      return;
    }
    after = last.path;
  }
}

/** The first rows of the memtable, at most `limit`: what one flush takes. */
async function firstRows(
  shard: { memtable(after: string | null, limit: number): Promise<readonly MemtableRow[]> },
  limit: number,
): Promise<MemtableRow[]> {
  const out: MemtableRow[] = [];
  for await (const page of memtablePages(shard)) {
    out.push(...page.slice(0, limit - out.length));
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Flushes: the memtable becomes a segment of the record corpus.
// ---------------------------------------------------------------------------------------

const flushInput = z.object({ corpus: z.string().min(1) });

interface FlushState {
  /** The new manifest; `null` when every row was refused (they are only dropped). */
  readonly manifest: string | null;
  readonly governance: string | null;
  readonly commit: string | null;
  readonly from: string | null;
  readonly base: string | null;
  /** With no new manifest, the served generation the rows are dropped under. */
  readonly generation: number | null;
  readonly rows: readonly { readonly path: string; readonly version: number }[];
  readonly mergeDue: boolean;
}

async function runFlush(context: BuildContext, input: JsonValue, job: JobContext): Promise<string> {
  const parsed = flushInput.safeParse(input);
  if (!parsed.success) {
    throw new NonRetryableError("a flush's input is {corpus}");
  }
  const name = parsed.data.corpus;
  const stateKey = `${context.scratch(job.id)}state.json`;
  const { blobs, engine } = context.deps;
  const shard = context.deps.shards.shard({ corpus: name, shard: MEMTABLE_SHARD });
  const flushed = await job.step("flush", () =>
    context.holding(
      name,
      job.id,
      async (beat) => {
        const governance = await servedGovernance(context);
        const corpus = governance?.records.get(name);
        if (governance === null || corpus === undefined) {
          throw new NonRetryableError(`${name} is not a record corpus`);
        }
        const taken = await firstRows(shard, FLUSH_ROWS);
        if (taken.length === 0) {
          return "empty";
        }
        // A record compiled under another governance than the one served is compiled again
        // from its source; one with no source is dropped, never flushed with stale access.
        const stamp = compileStamp(governance.files);
        const rows: MemtableRow[] = [];
        for (const row of taken) {
          if (row.deleted || row.body === null || row.stamp === stamp) {
            rows.push(row);
            continue;
          }
          let body: Uint8Array | null = null;
          if (row.source !== null) {
            try {
              body = (
                await compileRecord(
                  context,
                  governance.files,
                  row.path,
                  await unpackSource(row.source),
                )
              ).doc;
            } catch {
              body = null;
            }
          }
          if (body === null) {
            await context.emit("kiwi.ingest.rejected", {
              corpus: name,
              principal: null,
              path: row.path,
              reason: "compile",
              message:
                "the record was compiled under another governance and has no source to compile again",
            });
            rows.push({ ...row, deleted: true, body: null });
            continue;
          }
          rows.push({ ...row, body, stamp });
        }
        beat.check();
        const head = await context.coordinatorOf(name).head();
        const previous = head === null ? null : await manifestBytes(context, head.manifest);
        const known = new Set(
          previous === null ? [] : engine.build.manifestInfo(previous).docs.map(([p]) => p),
        );
        const written = rows.filter((row) => !row.deleted && row.body !== null);
        // A record whose ids another record holds is refused and dropped, never the flush.
        const cache = new BlockCache(blobs);
        const claims = await cache.run((read) =>
          engine.build.claims(
            previous,
            written.map((row) => row.body ?? new Uint8Array()),
            read,
          ),
        );
        const claiming = new Map(claims.map((claim) => [claim.doc, claim]));
        for (const [index, claim] of claiming) {
          const row = written[index];
          if (row !== undefined) {
            await context.emit("kiwi.ingest.rejected", {
              corpus: name,
              principal: null,
              path: row.path,
              reason: "id",
              message: `the id \`${claim.key}\` is already used by \`${claim.holder}\``,
            });
          }
        }
        const upserts = written.filter((_, index) => !claiming.has(index));
        const removed = rows
          .filter((row) => row.deleted && known.has(documentPath(row.path)))
          .map((row) => documentPath(row.path));
        const marks = rows.map((row) => ({ path: row.path, version: row.version }));
        // Each flushed record keeps its source, so a governance change compiles it again.
        for (const row of upserts) {
          if (row.source !== null) {
            await blobs.put(BLOB_LAYOUT.recordSource(name, row.path), row.source);
          }
        }
        const gone = rows
          .filter((row) => row.deleted)
          .map((row) => BLOB_LAYOUT.recordSource(name, row.path));
        if (gone.length > 0) {
          await blobs.delete(gone);
        }
        if (upserts.length === 0 && removed.length === 0) {
          const state: FlushState = {
            manifest: null,
            governance: null,
            commit: head?.commit ?? null,
            from: head?.commit ?? null,
            base: head?.manifest ?? null,
            generation: head?.generation ?? 0,
            rows: marks,
            mergeDue: false,
          };
          await writeJson(context, stateKey, state);
          return stepJson({ manifest: null, rows: rows.length });
        }
        const vectors = new Uint8Array(
          upserts.reduce((sum, row) => sum + (row.vector?.byteLength ?? 0), 0),
        );
        let at = 0;
        for (const row of upserts) {
          if (row.vector !== null) {
            vectors.set(row.vector, at);
            at += row.vector.byteLength;
          }
        }
        const commit = sha256Hex(
          `${name}\n${head?.commit ?? ""}\n${rows.map((row) => `${row.path}@${row.version}`).join("\n")}`,
        ).slice(0, 40);
        const out = await cache.run((read) =>
          engine.build.assemble(
            {
              source: "records",
              commit,
              asOf: context.today(),
              full: previous === null,
              governance: governance.files,
              files: [],
              docs: upserts.map((row) => ({
                blob: `v${row.version}`,
                key: sha256Hex(row.body ?? new Uint8Array()),
              })),
              removed,
              recordPrefixes: corpus.prefixes,
              embedder: context.embedderSpec(),
            },
            previous,
            upserts.map((row) => row.body ?? new Uint8Array()),
            vectors,
            read,
          ),
        );
        if (out.manifest === null || out.manifestId === null) {
          throw new NonRetryableError(`duplicate ids in ${name}: ${out.keyConflicts.join("; ")}`);
        }
        const stored = await storeSnapshot(context, {
          segment: out.segment,
          segmentId: out.segmentId,
          manifest: out.manifest,
          manifestId: out.manifestId,
        });
        const state: FlushState = {
          manifest: out.manifestId,
          governance: stored.governance,
          commit,
          from: head?.commit ?? null,
          base: head?.manifest ?? null,
          generation: null,
          rows: marks,
          mergeDue: out.mergeDue,
        };
        await writeJson(context, stateKey, state);
        return stepJson({ manifest: out.manifestId, rows: rows.length });
      },
      { release: (outcome) => outcome === "empty" },
    ),
  );
  if (flushed === "empty") {
    return "nothing to flush";
  }
  const state = await readJson<FlushState>(context, stateKey);
  let generation = state.generation ?? 0;
  const manifest = state.manifest;
  if (manifest !== null) {
    const segments = engine.build
      .manifestInfo(await manifestBytes(context, manifest))
      .segments.map((s) => s.id);
    await job.step("hydrate", async () =>
      stepJson({ bytes: await hydrate(context, name, segments) }),
    );
    const published = await job.step("publish", () =>
      context.holding(
        name,
        job.id,
        async (beat) => {
          const coordinator = context.coordinatorOf(name);
          const head = await coordinator.head();
          if ((head?.manifest ?? null) !== state.base) {
            throw new PortError("superseded", `the flush of ${name} lost its base`);
          }
          const result = await coordinator.publish({
            lease: beat.lease,
            from: state.from,
            commit: state.commit ?? "",
            manifest,
            lineage: state.from === null ? [] : [state.from],
            governance: state.governance,
          });
          if (!result.ok) {
            throw new PortError(
              "superseded",
              `the flush of ${name} lost its base (${result.reason})`,
            );
          }
          // Calls read the record corpus from now on (Session.published).
          await context.coordinatorOf(context.corpus).notePublished([name], false);
          return String(result.pointer.generation);
        },
        { release: true },
      ),
    );
    generation = Number(published);
    await job.step("activate", async () => {
      await activate(context, name, manifest, generation, segments);
      return "activated";
    });
  } else {
    await job.step("release", async () => {
      await releaseHeld(context, name, job.id);
      return "released";
    });
  }
  await job.step("mark", async () => {
    const dropped = await shard.markFlushed(generation, state.rows);
    // Records written while this flush ran, or past what it took, start the next one.
    if ((await shard.status()).memtableRows > 0) {
      await startFlush(context, name);
    }
    if (state.mergeDue && manifest !== null) {
      await context.deps.jobs.start(JOB_KINDS.merge, `merge/${name}/${manifest}`, {
        corpus: name,
      });
    }
    await blobs.delete([stateKey]);
    return stepJson({ dropped });
  });
  return manifest === null ? "nothing to flush" : `flushed ${manifest}`;
}

export function flushJob(context: BuildContext): JobDefinition {
  return {
    kind: JOB_KINDS.flush,
    retries: { limit: 10, delayMs: 2_000, backoff: "exponential" },
    run: async (input, job) => {
      try {
        return await runFlush(context, input, job);
      } catch (error) {
        const corpus = flushInput.safeParse(input).data?.corpus;
        if (corpus !== undefined) {
          await job.step("release", async () => {
            await releaseHeld(context, corpus, job.id);
            return "released";
          });
        }
        throw error;
      }
    },
  };
}
