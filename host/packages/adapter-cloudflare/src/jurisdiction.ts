import type { KiwiEnv } from "./env.js";

/**
 * Where a deployment keeps its data. `KIWI_JURISDICTION` (`eu`, `us` or `fedramp`) restricts
 * every Kiwi Durable Object (shards, corpus coordinators, job records, the AI gate) to that
 * jurisdiction, so they run and store their SQLite data only there. The R2 bucket's
 * jurisdiction is its binding's `jurisdiction` in the Worker's configuration (`eu` or
 * `fedramp`), set when the bucket is created; the two are chosen together, before the first
 * build, because objects and blobs written elsewhere are not moved.
 *
 * With a jurisdiction, Workers AI (which runs wherever Cloudflare places it) is off unless
 * `KIWI_WORKERS_AI` is `on`: without it Kiwi answers lexically and sends no text to a model.
 */
export const JURISDICTIONS = Object.freeze(["eu", "us", "fedramp"] as const);

export type Jurisdiction = (typeof JURISDICTIONS)[number];

export class JurisdictionError extends Error {
  override readonly name = "JurisdictionError";
}

function isJurisdiction(value: string): value is Jurisdiction {
  return (JURISDICTIONS as readonly string[]).includes(value);
}

/** The deployment's jurisdiction, `null` for none; an unknown value fails closed. */
export function jurisdictionOf(env: KiwiEnv): Jurisdiction | null {
  const value = (env as unknown as Readonly<Record<string, unknown>>).KIWI_JURISDICTION;
  if (value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string" || !isJurisdiction(value)) {
    throw new JurisdictionError(
      `KIWI_JURISDICTION is ${JSON.stringify(value)}; use ${JURISDICTIONS.join(", ")} or leave it unset`,
    );
  }
  return value;
}

function workersAiOn(env: KiwiEnv): boolean {
  return (env as unknown as Readonly<Record<string, unknown>>).KIWI_WORKERS_AI === "on";
}

/**
 * The bindings of one invocation with the jurisdiction applied: each Durable Object namespace
 * restricted to it, and Workers AI dropped unless `KIWI_WORKERS_AI` is `on`. Applied once, to
 * the bindings the runtime hands the Worker, wherever ports are built from them.
 */
export function residentEnv(env: KiwiEnv): KiwiEnv {
  const jurisdiction = jurisdictionOf(env);
  if (jurisdiction === null) {
    return env;
  }
  // The workers types predate the `us` jurisdiction, which Durable Objects accept.
  const restrict = (namespace: DurableObjectNamespace) =>
    namespace.jurisdiction(jurisdiction as DurableObjectJurisdiction);
  const { KIWI_AI: ai, ...rest } = env;
  return {
    ...rest,
    KIWI_SHARD: restrict(env.KIWI_SHARD),
    KIWI_CORPUS: restrict(env.KIWI_CORPUS),
    KIWI_JOB_INDEX: restrict(env.KIWI_JOB_INDEX),
    KIWI_AI_GATE: restrict(env.KIWI_AI_GATE),
    ...(ai !== undefined && workersAiOn(env) ? { KIWI_AI: ai } : {}),
  };
}
