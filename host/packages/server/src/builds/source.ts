import type { ArchiveFile } from "./archive.js";

/** The largest blob a build reads as a document, from any source; a larger one fails the build. */
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

export interface TreeEntry {
  readonly path: string;
  readonly sha: string;
  readonly type: "blob" | "tree" | "commit";
  readonly mode: string;
}

export interface Commit {
  readonly sha: string;
  readonly tree: string;
  readonly parents: readonly string[];
}

export type CompareStatus = "ahead" | "behind" | "identical" | "diverged";

export interface Comparison {
  readonly status: CompareStatus;
  /** The commits from `base` (excluded) to `head`, oldest first (GitHub lists at most 250). */
  readonly commits: readonly string[];
  readonly files: readonly string[];
}

/**
 * What a build reads of the knowledge repository: commits, trees and blobs by their Git
 * ids, a comparison for a snapshot's lineage, and the commit to serve. GitHub's REST API
 * (`ForgeClient`) is one; a local Git repository the Node adapter reads (`KIWI_SOURCE`) is
 * another. Proposals and PR checks are GitHub's alone, and stay on the forge.
 */
export interface RepositorySource {
  commit(sha: string): Promise<Commit>;
  /** Every entry of a tree, recursively, paths relative to the repository's root. */
  tree(sha: string): Promise<readonly TreeEntry[]>;
  blob(sha: string): Promise<Uint8Array>;
  /** The files of `commit`'s tree that `want` accepts, in one pass. */
  archive(commit: string, want: (path: string) => boolean): AsyncIterable<ArchiveFile>;
  /** How `head` relates to `base`, with the commits between them, oldest first. */
  compare(base: string, head: string): Promise<Comparison>;
  /**
   * The commit to serve for the branch `name`, or `null` when there is none: the branch's
   * head on GitHub, the checked-out commit of a local repository.
   */
  branch(name: string): Promise<string | null>;
}
