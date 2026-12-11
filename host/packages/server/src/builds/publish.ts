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
import { BLOB_LAYOUT } from "../snapshots.js";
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

/** A manifest's bytes from the blob store. */
export async function manifestBytes(context: BuildContext, id: string): Promise<Uint8Array> {
  const bytes = await context.deps.blobs.get(BLOB_LAYOUT.manifest(id));
  if (bytes === null) {
    throw new PortError("not_found", `manifest ${id} is not in the blob store`);
  }
  return bytes;
}

/**
 * Stores an assembly's segment and manifest under their content ids, and the manifest's
 * governance files beside it so a request never reads a manifest to learn who may call.
 */
export async function storeSnapshot(
  context: BuildContext,
  out: {
    readonly segment: Uint8Array | null;
    readonly segmentId: string | null;
    readonly manifest: Uint8Array;
    readonly manifestId: string;
  },
): Promise<ManifestInfo> {
  const blobs = context.deps.blobs;
  if (out.segment !== null && out.segmentId !== null) {
    await blobs.put(BLOB_LAYOUT.segment(out.segmentId), out.segment, { ifAbsent: true });
  }
  await blobs.put(BLOB_LAYOUT.manifest(out.manifestId), out.manifest, { ifAbsent: true });
  const info = context.deps.engine.build.manifestInfo(out.manifest);
  await blobs.put(
    BLOB_LAYOUT.governance(out.manifestId),
    utf8(JSON.stringify(info.governanceFiles)),
    { ifAbsent: true },
  );
  return info;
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
 * Activates a published manifest on every shard at its pointer generation. A shard that
 * already serves a newer generation keeps it (`superseded`).
 */
export async function activate(
  context: BuildContext,
  corpus: string,
  manifest: string,
  generation: number,
  segments: readonly string[],
): Promise<void> {
  const layout = context.layout(segments);
  for (const [shard, share] of layout.entries()) {
    try {
      await context.deps.shards.shard({ corpus, shard }).activate(
        BLOB_LAYOUT.manifest(manifest),
        generation,
        share.map((id) => BLOB_LAYOUT.segment(id)),
      );
    } catch (error) {
      if (!isPortError(error, "superseded")) {
        throw error;
      }
    }
  }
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
 * served commit `from`: forward only to a descendant (its lineage from GitHub's comparison),
 * explicitly re-rooted when the branch was force-pushed to it, and never back to a commit
 * the branch has moved past.
 */
export async function publishCommit(
  context: BuildContext,
  lease: Lease,
  options: { readonly from: string | null; readonly commit: string; readonly manifest: string },
): Promise<Published> {
  const coordinator = context.coordinatorOf(context.corpus);
  const head = await coordinator.head();
  if ((head?.commit ?? null) !== options.from) {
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
  if (options.from === null || options.from === options.commit) {
    return finish(
      await coordinator.publish({
        lease,
        from: options.from,
        commit: options.commit,
        manifest: options.manifest,
        lineage: [],
      }),
      false,
    );
  }
  const forge = await context.forge();
  const comparison = await forge.compare(options.from, options.commit);
  if (comparison.status === "ahead") {
    const lineage = [
      ...comparison.commits.filter((sha) => sha !== options.commit).reverse(),
      options.from,
    ];
    return finish(
      await coordinator.publish({
        lease,
        from: options.from,
        commit: options.commit,
        manifest: options.manifest,
        lineage,
      }),
      false,
    );
  }
  if (comparison.status === "identical") {
    return { outcome: "superseded", head };
  }
  // Behind or diverged: only a branch force-pushed to this very commit moves back to it.
  if ((await forge.branch(context.branch)) !== options.commit) {
    return { outcome: "superseded", head };
  }
  return finish(
    await coordinator.reroot({
      lease,
      from: options.from,
      commit: options.commit,
      manifest: options.manifest,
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
): Promise<Pointer | null> {
  const result = await context.coordinatorOf(corpus).publish({
    lease,
    from: head.commit,
    commit: head.commit,
    manifest,
    lineage: [],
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
