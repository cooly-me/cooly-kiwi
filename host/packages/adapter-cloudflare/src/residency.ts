import type { KiwiEnv } from "./env.js";
import { jurisdictionOf } from "./jurisdiction.js";

/**
 * The deployment's data residency, recorded where it cannot silently change: in the R2 bucket
 * (`residency.json`, one for the deployment) and in each corpus coordinator's own storage.
 * A coordinator checks both against `KIWI_JURISDICTION` and its own id when it first serves a
 * call, and refuses every call on a mismatch, so a jurisdiction changed after data was
 * written, or a bucket swapped under a deployment, stops it instead of splitting its data
 * across places.
 */

/** The bucket's record of the deployment's jurisdiction. */
export const RESIDENCY_OBJECT = "residency.json";

/** The coordinator storage key of its corpus's jurisdiction. */
export const RESIDENCY_KEY = "kiwi.residency";

/** A jurisdiction as recorded: its name, or `none`. */
export type Residency = string;

export class ResidencyError extends Error {
  override readonly name = "ResidencyError";
}

export interface ResidencyFacts {
  /** `KIWI_JURISDICTION`, or `none`. */
  readonly configured: Residency;
  /** The coordinator's own id's jurisdiction, or `none`. */
  readonly object: Residency;
  /** What the bucket records, `null` when it records nothing. */
  readonly bucket: Residency | null;
  /** What the coordinator recorded, `null` before its first call. */
  readonly stored: Residency | null;
}

/** What to record, or why the deployment must not serve. */
export type ResidencyVerdict =
  | { readonly ok: true; readonly recordBucket: boolean; readonly recordStored: boolean }
  | { readonly ok: false; readonly reason: string };

/** Decides, from what is configured and recorded, whether a coordinator may serve. */
export function residencyVerdict(facts: ResidencyFacts): ResidencyVerdict {
  const { configured, object, bucket, stored } = facts;
  if (object !== configured) {
    return {
      ok: false,
      reason: `the coordinator lives in ${object} but KIWI_JURISDICTION is ${configured}`,
    };
  }
  if (stored !== null && stored !== configured) {
    return {
      ok: false,
      reason: `this corpus's data was written under the jurisdiction ${stored}, and KIWI_JURISDICTION is now ${configured}`,
    };
  }
  if (bucket !== null && bucket !== configured) {
    return {
      ok: false,
      reason: `the KIWI_BLOBS bucket holds the data of a deployment in ${bucket}, and KIWI_JURISDICTION is ${configured}`,
    };
  }
  if (stored !== null && bucket === null) {
    return {
      ok: false,
      reason:
        "this corpus has data but the KIWI_BLOBS bucket records no deployment: the bucket was replaced",
    };
  }
  return { ok: true, recordBucket: bucket === null, recordStored: stored === null };
}

/** The storage a coordinator records its residency in (a Durable Object's). */
export interface ResidencyStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

/**
 * Checks, and on a deployment's first call records, the residency of a coordinator; throws a
 * {@link ResidencyError} when it must not serve.
 */
export async function assertResidency(
  env: KiwiEnv,
  storage: ResidencyStorage,
  objectJurisdiction: string | undefined,
): Promise<void> {
  const configured = jurisdictionOf(env) ?? "none";
  const object = await env.KIWI_BLOBS.get(RESIDENCY_OBJECT);
  let bucket: Residency | null = null;
  if (object !== null) {
    const recorded = (await object.json()) as { jurisdiction?: unknown };
    bucket = typeof recorded.jurisdiction === "string" ? recorded.jurisdiction : "unknown";
  }
  const stored = (await storage.get<string>(RESIDENCY_KEY)) ?? null;
  const verdict = residencyVerdict({
    configured,
    object: objectJurisdiction ?? "none",
    bucket,
    stored,
  });
  if (!verdict.ok) {
    throw new ResidencyError(`Kiwi will not serve: ${verdict.reason}`);
  }
  if (verdict.recordBucket) {
    // Written once: a concurrent first call that wrote it first wins, and is checked next time.
    await env.KIWI_BLOBS.put(RESIDENCY_OBJECT, JSON.stringify({ jurisdiction: configured }), {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/json" },
    });
  }
  if (verdict.recordStored) {
    await storage.put(RESIDENCY_KEY, configured);
  }
}
