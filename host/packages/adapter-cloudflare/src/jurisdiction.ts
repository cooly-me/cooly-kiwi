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

/**
 * Where the deployment's Durable Objects are created, as one of Cloudflare's location hints
 * (`KIWI_LOCATION_HINT`): near the people who read the knowledge base. A Durable Object is
 * created near the first request that names it, and a deployment's first requests come from
 * crons, queue consumers and Workflow steps that run anywhere, so without a hint one
 * deployment's coordinator, shards, job records and AI gate end up on different continents
 * and every request waits on each of them. A hint places all of them together. It applies
 * only to objects not yet created (an object never moves), so it is chosen before the first
 * deploy, with the R2 bucket created in the matching location. A jurisdiction
 * (`KIWI_JURISDICTION`) wins over it: objects then live in the jurisdiction, wherever in it
 * Cloudflare places them.
 */
export const LOCATION_HINTS = Object.freeze([
  "wnam",
  "enam",
  "sam",
  "weur",
  "eeur",
  "apac",
  "oc",
  "afr",
  "me",
] as const);

export type LocationHint = (typeof LOCATION_HINTS)[number];

function isLocationHint(value: string): value is LocationHint {
  return (LOCATION_HINTS as readonly string[]).includes(value);
}

/** The deployment's location hint, `null` for none; an unknown value fails closed. */
export function locationHintOf(env: KiwiEnv): LocationHint | null {
  const value = (env as unknown as Readonly<Record<string, unknown>>).KIWI_LOCATION_HINT;
  if (value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string" || !isLocationHint(value)) {
    throw new JurisdictionError(
      `KIWI_LOCATION_HINT is ${JSON.stringify(value)}; use ${LOCATION_HINTS.join(", ")} or leave it unset`,
    );
  }
  return value;
}

/** The namespace with every stub it makes carrying `hint`; everything else as it was. */
function hinted(namespace: DurableObjectNamespace, hint: LocationHint): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, property) {
      if (property === "get") {
        return (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions) =>
          target.get(id, { ...options, locationHint: hint });
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
}

function workersAiOn(env: KiwiEnv): boolean {
  return (env as unknown as Readonly<Record<string, unknown>>).KIWI_WORKERS_AI === "on";
}

/**
 * The bindings of one invocation with the jurisdiction applied: each Durable Object namespace
 * restricted to it, and Workers AI dropped unless `KIWI_WORKERS_AI` is `on`; without a
 * jurisdiction, each namespace's stubs carry the location hint, if there is one. Applied
 * once, to the bindings the runtime hands the Worker, wherever ports are built from them,
 * so every stub the server, jobs, crons and queue consumers make goes through it.
 */
export function residentEnv(env: KiwiEnv): KiwiEnv {
  const jurisdiction = jurisdictionOf(env);
  if (jurisdiction === null) {
    const hint = locationHintOf(env);
    if (hint === null) {
      return env;
    }
    return {
      ...env,
      KIWI_SHARD: hinted(env.KIWI_SHARD, hint),
      KIWI_CORPUS: hinted(env.KIWI_CORPUS, hint),
      KIWI_JOB_INDEX: hinted(env.KIWI_JOB_INDEX, hint),
      KIWI_AI_GATE: hinted(env.KIWI_AI_GATE, hint),
    };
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
