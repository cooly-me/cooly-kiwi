import type { KiwiQueueMessage } from "./events.js";

/**
 * The bindings a Kiwi Worker declares. One Worker holds the server and every class, so a
 * deployment is one `wrangler deploy` (wrangler.jsonc at the repository root lists them).
 */
export interface KiwiEnv {
  /** Segments, manifests, compile cache, archives, dead letters. */
  readonly KIWI_BLOBS: R2Bucket;
  readonly KIWI_SHARD: DurableObjectNamespace;
  readonly KIWI_CORPUS: DurableObjectNamespace;
  readonly KIWI_JOBS: Workflow;
  /** Durable job records (`JobIndexDO`), one object per job id. */
  readonly KIWI_JOB_INDEX: DurableObjectNamespace;
  /** The account-wide AI lane gate (`AiGateDO`), one object. */
  readonly KIWI_AI_GATE: DurableObjectNamespace;
  readonly KIWI_EVENTS: Queue<KiwiQueueMessage>;
  /** The OAuth library's storage. */
  readonly KIWI_OAUTH_KV: KVNamespace;
  /** Workers AI; absent when a jurisdiction turns it off. */
  readonly KIWI_AI?: Ai;
  /** Analytics Engine: the metrics, for its SQL API and dashboards. */
  readonly KIWI_METRICS?: AnalyticsEngineDataset;
}
