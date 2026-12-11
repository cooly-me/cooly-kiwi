import {
  NonRetryableError,
  PortError,
  sha256Hex,
  type JobContext,
  type JobDefinition,
  type JsonValue,
} from "@kiwi/ports";
import { z } from "zod";
import { BLOB_LAYOUT } from "../snapshots.js";
import { releaseHeld } from "./build-job.js";
import { JOB_KINDS, type BuildContext } from "./deps.js";
import { MEMTABLE_SHARD, memtablePages } from "./ingest.js";
import {
  activate,
  hydrate,
  manifestBytes,
  readJson,
  stepJson,
  storeSnapshot,
  writeJson,
} from "./publish.js";
import { compileRecord, compileStamp, servedGovernance, unpackSource } from "./records.js";

/**
 * Rewrites a record corpus when its repository's governance changes what records compile
 * to (`KIWIOWNERS`, `kiwi.toml`): every memtable record compiled under another governance
 * is compiled again from its source (until then no shard shows it), and the corpus's
 * snapshot is built again from every record's kept source and published, so the server
 * reads the corpus again (it reads none built under another governance). A record with no
 * source left is dropped, and said so. Keyed by the corpus and the governance's stamp, so
 * a change starts one rewrite, which a retry runs again idempotently; ends with
 * `kiwi.reconcile.done`.
 */

const rewriteInput = z.object({ corpus: z.string().min(1) });

/** Starts the rewrite of every record corpus not built under the served governance. */
export async function scheduleRewrites(context: BuildContext): Promise<readonly string[]> {
  const governance = await servedGovernance(context);
  if (governance === null) {
    return [];
  }
  const stamp = compileStamp(governance.files);
  const started: string[] = [];
  for (const name of governance.records.keys()) {
    const head = await context.coordinatorOf(name).head();
    const status = await context.deps.shards
      .shard({ corpus: name, shard: MEMTABLE_SHARD })
      .status();
    const builtUnder =
      head === null
        ? stamp
        : compileStamp(
            context.deps.engine.build.manifestInfo(await manifestBytes(context, head.manifest))
              .governanceFiles,
          );
    if (builtUnder !== stamp || status.memtableStale > 0) {
      const id = `rewrite/${name}/${stamp}`;
      await context.deps.jobs.start(JOB_KINDS.rewrite, id, { corpus: name });
      started.push(id);
    }
  }
  return started;
}

interface RebuildState {
  readonly manifest: string;
  readonly governance: string;
  readonly commit: string;
  readonly from: string;
  readonly base: string;
  readonly rewritten: number;
  readonly dropped: number;
}

async function runRewrite(
  context: BuildContext,
  input: JsonValue,
  job: JobContext,
): Promise<string> {
  const parsed = rewriteInput.safeParse(input);
  if (!parsed.success) {
    throw new NonRetryableError("a rewrite's input is {corpus}");
  }
  const name = parsed.data.corpus;
  const { blobs, engine } = context.deps;
  const stateKey = `${context.scratch(job.id)}state.json`;
  const shard = context.deps.shards.shard({ corpus: name, shard: MEMTABLE_SHARD });

  // The memtable's records compiled under another governance, compiled again.
  const restamped = await job.step("restamp", async () => {
    const governance = await servedGovernance(context);
    if (governance?.records.get(name) === undefined) {
      throw new NonRetryableError(`${name} is not a record corpus`);
    }
    const stamp = compileStamp(governance.files);
    let count = 0;
    for await (const page of memtablePages(shard)) {
      for (const row of page) {
        if (row.deleted || row.stamp === stamp || row.source === null) {
          continue;
        }
        const body = await compileRecord(
          context,
          governance.files,
          row.path,
          await unpackSource(row.source),
        );
        const report = await shard.ingest([
          { op: "restamp", path: row.path, version: row.version, body, stamp },
        ]);
        count += report.applied;
      }
    }
    return String(count);
  });

  // The snapshot built again from the records' kept sources.
  const rebuilt = await job.step("rebuild", () =>
    context.holding(
      name,
      job.id,
      async () => {
        const governance = await servedGovernance(context);
        const corpus = governance?.records.get(name);
        if (governance === null || corpus === undefined) {
          throw new NonRetryableError(`${name} is not a record corpus`);
        }
        const stamp = compileStamp(governance.files);
        const head = await context.coordinatorOf(name).head();
        if (head === null) {
          return "none";
        }
        const info = engine.build.manifestInfo(await manifestBytes(context, head.manifest));
        if (compileStamp(info.governanceFiles) === stamp) {
          return "current";
        }
        const docs: Uint8Array[] = [];
        const refs: { blob: string; key: string }[] = [];
        let dropped = 0;
        for (const [path] of info.docs) {
          const file = `${path}.md`;
          const source = await blobs.get(BLOB_LAYOUT.recordSource(name, file));
          let body: Uint8Array | null = null;
          if (source !== null) {
            try {
              body = await compileRecord(
                context,
                governance.files,
                file,
                await unpackSource(source),
              );
            } catch {
              body = null;
            }
          }
          if (body === null) {
            dropped += 1;
            await context.emit("kiwi.ingest.rejected", {
              corpus: name,
              principal: null,
              path: file,
              reason: "compile",
              message: "the governance changed and the record has no source to compile again",
            });
            continue;
          }
          docs.push(body);
          refs.push({ blob: "rewrite", key: sha256Hex(body) });
        }
        const commit = sha256Hex(`${name}\nrewrite\n${stamp}\n${head.commit}`).slice(0, 40);
        const out = engine.build.assemble(
          {
            source: "records",
            commit,
            asOf: context.today(),
            full: true,
            governance: governance.files,
            files: [],
            docs: refs,
            removed: [],
            recordPrefixes: corpus.prefixes,
            embedder: context.embedderSpec(),
          },
          null,
          docs,
          new Uint8Array(),
          () => new Uint8Array(),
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
        const state: RebuildState = {
          manifest: out.manifestId,
          governance: stored.governance,
          commit,
          from: head.commit,
          base: head.manifest,
          rewritten: docs.length,
          dropped,
        };
        await writeJson(context, stateKey, state);
        return "rebuilt";
      },
      { release: (outcome) => outcome !== "rebuilt" },
    ),
  );
  let rewritten = 0;
  let dropped = 0;
  if (rebuilt === "rebuilt") {
    const state = await readJson<RebuildState>(context, stateKey);
    rewritten = state.rewritten;
    dropped = state.dropped;
    const segments = engine.build
      .manifestInfo(await manifestBytes(context, state.manifest))
      .segments.map((s) => s.id);
    await job.step("hydrate", async () =>
      stepJson({ bytes: await hydrate(context, name, segments) }),
    );
    const generation = await job.step("publish", () =>
      context.holding(
        name,
        job.id,
        async (beat) => {
          const coordinator = context.coordinatorOf(name);
          const head = await coordinator.head();
          if (head?.manifest !== state.base) {
            throw new PortError("superseded", `the rewrite of ${name} lost its base`);
          }
          const result = await coordinator.publish({
            lease: beat.lease,
            from: state.from,
            commit: state.commit,
            manifest: state.manifest,
            lineage: [state.from],
            governance: state.governance,
          });
          if (!result.ok) {
            throw new PortError(
              "superseded",
              `the rewrite of ${name} lost its base (${result.reason})`,
            );
          }
          return String(result.pointer.generation);
        },
        { release: true },
      ),
    );
    await job.step("activate", async () => {
      await activate(context, name, state.manifest, Number(generation), segments);
      return "activated";
    });
  }
  await job.step("done", async () => {
    await context.emit("kiwi.reconcile.done", {
      corpus: name,
      rewrite: true,
      restamped: Number(restamped),
      rewritten,
      dropped,
    });
    await blobs.delete([stateKey]);
    return "done";
  });
  return rebuilt === "rebuilt" ? `rewrote ${name}` : `restamped ${restamped}`;
}

export function rewriteJob(context: BuildContext): JobDefinition {
  return {
    kind: JOB_KINDS.rewrite,
    retries: { limit: 10, delayMs: 2_000, backoff: "exponential" },
    run: async (input, job) => {
      try {
        return await runRewrite(context, input, job);
      } catch (error) {
        const corpus = rewriteInput.safeParse(input).data?.corpus;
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
