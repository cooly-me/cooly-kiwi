import { concat, fromHex, sha256, toHex, u64 } from "./bytes.js";

/**
 * Audit records are hash-chained in batches. A shard appends a batch of records; the batch's
 * Merkle root covers its records, and its chain hash covers the previous batch's chain hash,
 * the root, the sequence number and the record count:
 *
 *     leaf  = SHA-256(0x00 ‖ record)
 *     node  = SHA-256(0x01 ‖ left ‖ right)       (RFC 6962 tree; an odd node is promoted)
 *     chain = SHA-256(prevChain ‖ root ‖ u64(seq) ‖ u64(count))
 *
 * The first batch of a shard has `seq = 1` and `prevChain` = 32 zero bytes. The corpus
 * coordinator anchors each batch's receipt and refuses a gap or a fork, so a shard cannot
 * rewrite a batch once it is anchored.
 */
export const GENESIS_CHAIN = "0000000000000000000000000000000000000000000000000000000000000000";

/** The receipt a shard returns for an appended batch and the coordinator anchors. */
export interface AuditReceipt {
  readonly seq: number;
  readonly count: number;
  /** Merkle root of the batch's records, hex. */
  readonly root: string;
  /** Chain hash of the previous batch, hex ({@link GENESIS_CHAIN} for the first). */
  readonly prevChain: string;
  /** Chain hash of this batch, hex. */
  readonly chain: string;
}

export interface AuditBatch extends AuditReceipt {
  readonly records: readonly Uint8Array[];
}

export function leafHash(record: Uint8Array): Uint8Array {
  return sha256(concat([Uint8Array.of(0), record]));
}

/** RFC 6962 Merkle tree hash over the records' leaf hashes. An empty batch is refused. */
export function merkleRoot(records: readonly Uint8Array[]): string {
  if (records.length === 0) {
    throw new RangeError("an audit batch has at least one record");
  }
  let level = records.map(leafHash);
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1];
      if (left === undefined) {
        break;
      }
      next.push(right === undefined ? left : sha256(concat([Uint8Array.of(1), left, right])));
    }
    level = next;
  }
  const [root] = level;
  if (root === undefined) {
    throw new RangeError("unreachable: empty Merkle level");
  }
  return toHex(root);
}

export function chainHash(prevChain: string, root: string, seq: number, count: number): string {
  return toHex(sha256(concat([fromHex(prevChain), fromHex(root), u64(seq), u64(count)])));
}

/** Builds the receipt of a batch appended after `prevChain` with sequence number `seq`. */
export function sealBatch(
  records: readonly Uint8Array[],
  seq: number,
  prevChain: string,
): AuditReceipt {
  const root = merkleRoot(records);
  return {
    seq,
    count: records.length,
    root,
    prevChain,
    chain: chainHash(prevChain, root, seq, records.length),
  };
}

/** Whether a receipt is internally consistent (its chain hash follows from its fields). */
export function receiptIsConsistent(receipt: AuditReceipt): boolean {
  return (
    Number.isSafeInteger(receipt.seq) &&
    receipt.seq >= 1 &&
    Number.isSafeInteger(receipt.count) &&
    receipt.count >= 1 &&
    /^[0-9a-f]{64}$/.test(receipt.root) &&
    /^[0-9a-f]{64}$/.test(receipt.prevChain) &&
    chainHash(receipt.prevChain, receipt.root, receipt.seq, receipt.count) === receipt.chain
  );
}

/**
 * Verifies a run of batches: each one's records hash to its root, its chain follows from
 * the previous batch, and sequence numbers have no gap. Returns the index of the first bad
 * batch, or `-1` when all are good.
 */
export function verifyAuditBatches(
  batches: readonly AuditBatch[],
  prevChain: string,
  firstSeq: number,
): number {
  let chain = prevChain;
  for (const [index, batch] of batches.entries()) {
    if (
      batch.seq !== firstSeq + index ||
      batch.prevChain !== chain ||
      batch.count !== batch.records.length ||
      merkleRoot(batch.records) !== batch.root ||
      !receiptIsConsistent(batch)
    ) {
      return index;
    }
    chain = batch.chain;
  }
  return -1;
}
