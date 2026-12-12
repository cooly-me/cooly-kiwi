import type { ManifestInfo } from "@kiwi/engine";
import {
  PortError,
  isPortError,
  utf8,
  fromUtf8,
  type JsonValue,
  type Lease,
  type Pointer,
  type PublishResult,
} from "@kiwi/ports";
import { BLOB_LAYOUT, governanceBlob, readManifest } from "../snapshots.js";
import { compileStamp } from "./records.js";
import type { BuildContext } from "./deps.js";

/** Reads a JSON blob written by a job. */
export async function readJson<T>(context: BuildContext, key: string): Promise<T> {
  const bytes = await context.deps.blobs.get(key);
  if (bytes === null) {
    throw new PortError("not_found", `no blob ${key}`);
  }
  return JSON.parse(fromUtf8(bytes)) as T;
}

export async function writeJson(context: BuildContext, key: string, value: unknown): Promise<void> {
  await context.deps.blobs.put(key, utf8(JSON.stringify(value)));
}

/** A manifest's bytes from the blob store, checked against its id. */
export function manifestBytes(context: BuildContext, id: string): Promise<Uint8Array> {
  return readManifest(context.deps.blobs, id);
}

/** A stored snapshot: its manifest's facts and the hash its governance files are kept under. */
export interface StoredSnapshot {
  readonly info: ManifestInfo;
  readonly governance: string;
}

/**
 * Stores an assembly's segment and manifest under their content ids, and the manifest's
 * governance files under the hash of their JSON, which the pointer will name.
 */
export async function storeSnapshot(
  context: BuildContext,
  out: {
    readonly segment: Uint8Array | null;
    readonly segmentId: string | null;
    readonly manifest: Uint8Array;
    readonly manifestId: string;
  },
): Promise<StoredSnapshot> {
  const blobs = context.deps.blobs;
  if (out.segment !== null && out.segmentId !== null) {
    await blobs.put(BLOB_LAYOUT.segment(out.segmentId), out.segment, { ifAbsent: true });
  }
  await blobs.put(BLOB_LAYOUT.manifest(out.manifestId), out.manifest, { ifAbsent: true });
  const info = context.deps.engine.build.manifestInfo(out.manifest);
  const governance = governanceBlob(info.governanceFiles);
  // Written whatever is there: the same bytes, or a damaged copy repaired.
  await blobs.put(BLOB_LAYOUT.governance(governance.hash), governance.bytes);
  return { info, governance: governance.hash };
}

/** Hydrates every shard of a corpus with its share of a manifest's segments. */
export async function hydrate(
  context: BuildContext,
  corpus: string,
  segments: readonly string[],
): Promise<number> {
  let bytes = 0;
  const layout = context.layout(segments);
  for (const [shard, share] of layout.entries()) {
    const report = await context.deps.shards
      .shard({ corpus, shard })
      .hydrate(share.map((id) => BLOB_LAYOUT.segment(id)));
    bytes += report.bytes;
  }
  return bytes;
}

/**
 * Makes a published manifest the one every shard of a corpus serves, at its pointer
 * generation: each shard hydrates whatever of its share it lacks (another activation may
 * have dropped blocks hydrated earlier), then activates. Idempotent; a shard that already
 * serves a newer generation keeps it (`superseded`).
 */
export async function activate(
  context: BuildContext,
  corpus: string,
  manifest: string,
  generation: number,
  segments: readonly string[],
): Promise<void> {
  // Shards show memtable records compiled under this manifest's governance only.
  const stamp = compileStamp(
    context.deps.engine.build.manifestInfo(await manifestBytes(context, manifest)).governanceFiles,
  );
  const layout = context.layout(segments);
  for (const [shard, share] of layout.entries()) {
    const client = context.deps.shards.shard({ corpus, shard });
    const keys = share.map((id) => BLOB_LAYOUT.segment(id));
    try {
      await client.hydrate(keys);
      await client.activate(BLOB_LAYOUT.manifest(manifest), generation, keys, stamp);
    } catch (error) {
      if (!isPortError(error, "superseded")) {
        throw error;
      }
    }
  }
}

/**
 * Brings every shard of a corpus to the manifest its pointer serves, when one serves an
 * older generation (an activation that never ran, a shard that lost its storage). Answers
 * how many shards it moved.
 */
export async function repairActivation(context: BuildContext, corpus: string): Promise<number> {
  const head = await context.coordinatorOf(corpus).head();
  if (head === null) {
    return 0;
  }
  const info = context.deps.engine.build.manifestInfo(await manifestBytes(context, head.manifest));
  const segments = info.segments.map((s) => s.id);
  let behind = 0;
  for (const shard of context.layout(segments).keys()) {
    const status = await context.deps.shards.shard({ corpus, shard }).status();
    if (status.generation < head.generation) {
      behind += 1;
    }
  }
  if (behind > 0) {
    await activate(context, corpus, head.manifest, head.generation, segments);
  }
  return behind;
}

/** What publishing a commit did. */
export type Published =
  | { readonly outcome: "published"; readonly pointer: Pointer; readonly rerooted: boolean }
  /** The served snapshot already is this commit, or a descendant of it. */
  | { readonly outcome: "superseded"; readonly head: Pointer | null }
  /** The served snapshot moved since the job planned on it. */
  | { readonly outcome: "moved"; readonly head: Pointer | null };

/**
 * Moves the pointer of the primary corpus to `commit` (manifest `manifest`), built on the
 * served snapshot `from` (commit) and `base` (manifest): forward only to a descendant (its
 * lineage from GitHub's comparison), explicitly re-rooted when the branch was force-pushed
 * to it, and never back to a commit the branch has moved past. A served snapshot that is no
 * longer the one the build planned on (another commit, or the same commit rebuilt by a
 * merge or a backfill) is `moved`: the build starts again on it.
 */
export async function publishCommit(
  context: BuildContext,
  lease: Lease,
  options: {
    readonly from: string | null;
    readonly base: string | null;
    readonly commit: string;
    readonly manifest: string;
    readonly governance: string;
  },
): Promise<Published> {
  const coordinator = context.coordinatorOf(context.corpus);
  const head = await coordinator.head();
  if ((head?.commit ?? null) !== options.from || (head?.manifest ?? null) !== options.base) {
    return head?.commit === options.commit
      ? { outcome: "superseded", head }
      : { outcome: "moved", head };
  }
  const finish = (result: PublishResult, rerooted: boolean): Published => {
    if (result.ok) {
      return { outcome: "published", pointer: result.pointer, rerooted };
    }
    if (result.reason === "lease") {
      throw new PortError("superseded", "the corpus lease was lost before publishing");
    }
    return { outcome: "moved", head: result.head };
  };
  const request = {
    lease,
    from: options.from,
    commit: options.commit,
    manifest: options.manifest,
    governance: options.governance,
  };
  if (options.from === null || options.from === options.commit) {
    return finish(await coordinator.publish({ ...request, lineage: [] }), false);
  }
  const source = await context.source();
  const comparison = await source.compare(options.from, options.commit);
  if (comparison.status === "ahead") {
    const lineage = [
      ...comparison.commits.filter((sha) => sha !== options.commit).reverse(),
      options.from,
    ];
    return finish(await coordinator.publish({ ...request, lineage }), false);
  }
  if (comparison.status === "identical") {
    return { outcome: "superseded", head };
  }
  // Behind or diverged (or with no common ancestor): only a branch force-pushed to this very
  // commit moves back to it.
  if ((await source.branch(context.branch)) !== options.commit) {
    return { outcome: "superseded", head };
  }
  return finish(
    await coordinator.reroot({
      ...request,
      reason: `force-push of ${context.branch} to ${options.commit}`,
    }),
    true,
  );
}

/** Publishes a rebuilt manifest of the served commit (a merge, a backfill). */
export async function republish(
  context: BuildContext,
  corpus: string,
  lease: Lease,
  head: Pointer,
  manifest: string,
  governance: string,
): Promise<Pointer | null> {
  const result = await context.coordinatorOf(corpus).publish({
    lease,
    from: head.commit,
    commit: head.commit,
    manifest,
    lineage: [],
    governance,
  });
  return result.ok ? result.pointer : null;
}

/** A step output naming a JSON value, within the 1 KiB step limit. */
export function stepJson(value: JsonValue): string {
  const text = JSON.stringify(value);
  if (text.length > 1024) {
    throw new Error("a step output is at most 1 KiB");
  }
  return text;
}
