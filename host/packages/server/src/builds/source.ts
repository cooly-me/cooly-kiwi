import type { ArchiveFile } from "./archive.js";
import type { Commit, Comparison, TreeEntry } from "./forge.js";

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
