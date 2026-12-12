/**
 * The segments each shard of a corpus holds: the manifest's order, dealt round-robin over
 * `count` shards (at least one). Builds activate shards by it, and queries name shards by
 * it, so both must use this one function.
 */
export function shardLayout(segments: readonly string[], count: number): string[][] {
  const shards = Math.max(1, Math.floor(count));
  const out: string[][] = Array.from({ length: shards }, () => []);
  segments.forEach((segment, index) => out[index % shards]?.push(segment));
  return out;
}
