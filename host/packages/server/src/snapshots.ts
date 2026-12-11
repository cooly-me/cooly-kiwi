import type { Governance, KiwiEngine } from "@kiwi/engine";
import {
  PortError,
  fromUtf8,
  utf8,
  type BlobStore,
  type CorpusCoordinator,
  type Pointer,
} from "@kiwi/ports";
import { z } from "zod";
import type { CorpusSnapshot } from "./orchestration.js";
import { readSettings, type ServerSettings } from "./settings.js";

/**
 * Where snapshots live in the blob store. Builds write manifests and segments under these
 * keys; the server and the shards read them. Content ids are lower-case hex.
 */
export const BLOB_LAYOUT = Object.freeze({
  manifest: (id: string): string => `manifests/${id}`,
  segment: (id: string): string => `segments/${id}`,
  /** The governance files of a manifest, extracted once, so a request never reads a manifest. */
  governance: (manifest: string): string => `governance/${manifest}.json`,
  /** The NDJSON archive of a corpus's audit and event batches, by sequence number. */
  archive: (corpus: string, shard: number, seq: number): string =>
    `telemetry/${corpus}/${shard}/${String(seq).padStart(12, "0")}.ndjson`,
  archivePrefix: (corpus: string, shard: number): string => `telemetry/${corpus}/${shard}/`,
});

const filesSchema = z.record(z.string(), z.string());

/** A corpus's served snapshot with the server's settings from its governance. */
export interface ServedSnapshot extends CorpusSnapshot {
  readonly settings: ServerSettings;
}

/**
 * Resolves a corpus's served snapshot: the coordinator's pointer, then the governance of
 * the manifest it names. Every request resolves it again, so a governance change applies to
 * the next request; the parsed governance of a manifest is remembered by this instance (one
 * request on Cloudflare, the process on Node), and its files are kept beside the manifest so
 * a request never reads a whole manifest to learn who may call.
 */
export class Snapshots {
  readonly #coordinator: CorpusCoordinator;
  readonly #blobs: BlobStore;
  readonly #engine: KiwiEngine;
  readonly #parsed = new Map<string, { governance: Governance; settings: ServerSettings }>();

  constructor(coordinator: CorpusCoordinator, blobs: BlobStore, engine: KiwiEngine) {
    this.#coordinator = coordinator;
    this.#blobs = blobs;
    this.#engine = engine;
  }

  /** The served snapshot of `corpus`, or `null` before its first publish. */
  async current(corpus: string): Promise<ServedSnapshot | null> {
    const pointer = await this.#coordinator.corpus(corpus).head();
    return pointer === null ? null : this.at(corpus, pointer);
  }

  async at(corpus: string, pointer: Pointer): Promise<ServedSnapshot> {
    const parsed = await this.#governanceOf(pointer.manifest);
    const blobs = this.#blobs;
    let manifest: Uint8Array | null = null;
    return {
      corpus,
      pointer,
      governance: parsed.governance,
      settings: parsed.settings,
      async manifest(): Promise<Uint8Array> {
        manifest ??= await readManifest(blobs, pointer.manifest);
        return manifest;
      },
    };
  }

  async #governanceOf(
    manifest: string,
  ): Promise<{ governance: Governance; settings: ServerSettings }> {
    const known = this.#parsed.get(manifest);
    if (known !== undefined) {
      return known;
    }
    const files = await this.#filesOf(manifest);
    const governance = this.#engine.governance(files);
    const parsed = { governance, settings: readSettings(governance.kiwiToml) };
    this.#parsed.set(manifest, parsed);
    return parsed;
  }

  async #filesOf(manifest: string): Promise<Readonly<Record<string, string>>> {
    const key = BLOB_LAYOUT.governance(manifest);
    const cached = await this.#blobs.get(key);
    if (cached !== null) {
      const parsed = filesSchema.safeParse(JSON.parse(fromUtf8(cached)));
      if (parsed.success) {
        return parsed.data;
      }
    }
    const summary = this.#engine.manifestSummary(await readManifest(this.#blobs, manifest));
    await this.#blobs.put(key, utf8(JSON.stringify(summary.governanceFiles)), { ifAbsent: true });
    return summary.governanceFiles;
  }
}

async function readManifest(blobs: BlobStore, id: string): Promise<Uint8Array> {
  const bytes = await blobs.get(BLOB_LAYOUT.manifest(id));
  if (bytes === null) {
    throw new PortError("not_found", `manifest ${id} is not in the blob store`);
  }
  return bytes;
}
