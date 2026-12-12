import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  AI_GATEWAY_CACHE_TTL_SECONDS,
  JurisdictionError,
  ModelChoiceError,
  jurisdictionOf,
  locationHintOf,
  modelChoiceOf,
  residentEnv,
  workerServer,
  workersAiFor,
  workersAiOf,
  type KiwiEnv,
} from "../src/index.js";
import { buildComponents, components } from "./worker.js";

/**
 * A namespace that records the jurisdiction it is restricted to and answers with the real
 * one (the test runtime keeps no jurisdictions).
 */
function namespace(
  name: string,
  real: DurableObjectNamespace,
  restricted: string[],
): DurableObjectNamespace {
  return {
    jurisdiction(value: string) {
      restricted.push(`${name}:${value}`);
      return real;
    },
  } as unknown as DurableObjectNamespace;
}

function bindings(vars: Record<string, string>, restricted: string[]): KiwiEnv {
  const real = env as KiwiEnv;
  return {
    ...real,
    KIWI_SHARD: namespace("shard", real.KIWI_SHARD, restricted),
    KIWI_CORPUS: namespace("corpus", real.KIWI_CORPUS, restricted),
    KIWI_JOB_INDEX: namespace("jobs", real.KIWI_JOB_INDEX, restricted),
    KIWI_AI_GATE: namespace("gate", real.KIWI_AI_GATE, restricted),
    KIWI_AI: {} as Ai,
    ...vars,
  } as KiwiEnv;
}

describe("the deployment's jurisdiction", () => {
  it("leaves the bindings as they are without one", () => {
    const restricted: string[] = [];
    const plain = bindings({}, restricted);
    expect(jurisdictionOf(plain)).toBeNull();
    expect(residentEnv(plain)).toBe(plain);
    expect(restricted).toEqual([]);
  });

  it("restricts every Durable Object namespace once, and turns Workers AI off", () => {
    const restricted: string[] = [];
    const scoped = residentEnv(bindings({ KIWI_JURISDICTION: "eu" }, restricted));
    expect(restricted.sort()).toEqual(["corpus:eu", "gate:eu", "jobs:eu", "shard:eu"]);
    expect(scoped.KIWI_SHARD).toBe((env as KiwiEnv).KIWI_SHARD);
    expect(scoped.KIWI_AI).toBeUndefined();
    expect(scoped.KIWI_BLOBS).toBe(env.KIWI_BLOBS);
  });

  it("keeps Workers AI only when KIWI_WORKERS_AI is on", () => {
    const scoped = residentEnv(bindings({ KIWI_JURISDICTION: "us", KIWI_WORKERS_AI: "on" }, []));
    expect(scoped.KIWI_AI).toBeDefined();
  });

  it("fails closed on a jurisdiction it does not know", () => {
    expect(() => jurisdictionOf(bindings({ KIWI_JURISDICTION: "mars" }, []))).toThrow(
      JurisdictionError,
    );
  });

  it("is applied where the ports are built", () => {
    const restricted: string[] = [];
    const scoped = bindings({ KIWI_JURISDICTION: "fedramp" }, restricted);
    workerServer(components(scoped), scoped);
    expect(restricted).toContain("shard:fedramp");
    expect(restricted).toContain("corpus:fedramp");
    expect(restricted).toContain("jobs:fedramp");
    expect(restricted).toContain("gate:fedramp");
  });
});

/** A namespace that records the location hint of every stub it makes, over the real one. */
function recording(name: string, real: DurableObjectNamespace, gets: string[]) {
  return new Proxy(real, {
    get(target, property) {
      if (property === "get") {
        return (id: DurableObjectId, options?: { locationHint?: string }) => {
          gets.push(`${name}:${options?.locationHint ?? "none"}`);
          return target.get(id);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
}

function hinted(vars: Record<string, string>, gets: string[]): KiwiEnv {
  const real = env as KiwiEnv;
  return {
    ...real,
    KIWI_SHARD: recording("shard", real.KIWI_SHARD, gets),
    KIWI_CORPUS: recording("corpus", real.KIWI_CORPUS, gets),
    KIWI_JOB_INDEX: recording("jobs", real.KIWI_JOB_INDEX, gets),
    KIWI_AI_GATE: recording("gate", real.KIWI_AI_GATE, gets),
    KIWI_AI: {} as Ai,
    ...vars,
  } as KiwiEnv;
}

describe("the deployment's location hint", () => {
  it("creates every Durable Object with it, wherever the stub is made", async () => {
    const gets: string[] = [];
    const scoped = hinted({ KIWI_LOCATION_HINT: "apac" }, gets);
    expect(locationHintOf(scoped)).toBe("apac");
    // The server's ports (requests, crons, queue consumers) and the components (jobs,
    // builds, queries, the shards' own engines) each make their stubs.
    const { ports } = workerServer(components(scoped), scoped);
    await ports.shards.shard({ corpus: "hinted", shard: 0 }).status();
    await ports.coordinator.corpus("hinted").head();
    await ports.jobs.status("hinted/job");
    const built = buildComponents(scoped).orchestration.context.deps;
    await built.coordinator.corpus("hinted").head();
    await built.shards.shard({ corpus: "hinted", shard: 1 }).status();
    for (const name of ["shard", "corpus", "jobs", "gate"]) {
      expect(gets.some((get) => get.startsWith(`${name}:`))).toBe(true);
    }
    expect(gets.filter((get) => !get.endsWith(":apac"))).toEqual([]);
  });

  it("is not applied without one, and a jurisdiction wins over it", () => {
    const gets: string[] = [];
    const plain = hinted({}, gets);
    expect(residentEnv(plain)).toBe(plain);
    const restricted: string[] = [];
    const scoped = residentEnv(
      bindings({ KIWI_JURISDICTION: "eu", KIWI_LOCATION_HINT: "apac" }, restricted),
    );
    expect(restricted.sort()).toEqual(["corpus:eu", "gate:eu", "jobs:eu", "shard:eu"]);
    expect(scoped.KIWI_SHARD).toBe((env as KiwiEnv).KIWI_SHARD);
  });

  it("fails closed on a hint it does not know", () => {
    expect(() => locationHintOf(hinted({ KIWI_LOCATION_HINT: "moon" }, []))).toThrow(
      JurisdictionError,
    );
  });
});

describe("the deployment's AI Gateway", () => {
  function ai(calls: unknown[]): Ai {
    return {
      run: async (_model: string, _inputs: unknown, options?: unknown) => {
        calls.push(options ?? null);
        return {};
      },
    } as unknown as Ai;
  }

  it("sends every Workers AI call through the gateway it names, cached", async () => {
    const calls: unknown[] = [];
    const binding = workersAiOf({
      ...(env as KiwiEnv),
      KIWI_AI: ai(calls),
      KIWI_AI_GATEWAY: "kiwi",
    } as KiwiEnv);
    await binding?.run("@cf/model", { input: ["a"] });
    expect(calls).toEqual([
      { gateway: { id: "kiwi", skipCache: false, cacheTtl: AI_GATEWAY_CACHE_TTL_SECONDS } },
    ]);
  });

  it("calls Workers AI directly without one, and refuses an id that is not one", async () => {
    const calls: unknown[] = [];
    await workersAiOf({ ...(env as KiwiEnv), KIWI_AI: ai(calls) } as KiwiEnv)?.run("@cf/m", {});
    expect(calls).toEqual([null]);
    expect(() =>
      workersAiOf({
        ...(env as KiwiEnv),
        KIWI_AI: ai([]),
        KIWI_AI_GATEWAY: "not a gateway!",
      } as KiwiEnv),
    ).toThrow(/KIWI_AI_GATEWAY/);
  });
});

describe("the deployment's models", () => {
  const binding = {} as Ai;
  const deployment = (vars: Record<string, string>): KiwiEnv =>
    ({ ...(env as KiwiEnv), KIWI_AI: binding, ...vars }) as KiwiEnv;

  it("uses Workers AI only for the plugins that choose it", () => {
    expect(workersAiFor(deployment({}), "KIWI_EMBEDDER")).toBeNull();
    expect(workersAiFor(deployment({ KIWI_EMBEDDER: "off" }), "KIWI_EMBEDDER")).toBeNull();
    expect(workersAiFor(deployment({ KIWI_EMBEDDER: "workers-ai" }), "KIWI_EMBEDDER")).toBe(
      binding,
    );
    expect(workersAiFor(deployment({ KIWI_EMBEDDER: "workers-ai" }), "KIWI_RERANKER")).toBeNull();
    const { ports } = workerServer(components(deployment({})), deployment({}));
    expect(ports.embedder).toBeNull();
    expect(ports.reranker).toBeNull();
    const chosen = deployment({ KIWI_EMBEDDER: "workers-ai", KIWI_RERANKER: "workers-ai" });
    const both = workerServer(components(chosen), chosen).ports;
    expect(both.embedder).not.toBeNull();
    expect(both.reranker).not.toBeNull();
  });

  it("keeps a jurisdiction's Workers AI off whatever is chosen, and refuses other models", () => {
    const scoped = residentEnv(
      bindings({ KIWI_JURISDICTION: "eu", KIWI_EMBEDDER: "workers-ai" }, []),
    );
    expect(workersAiFor(scoped, "KIWI_EMBEDDER")).toBeNull();
    expect(() => modelChoiceOf(deployment({ KIWI_EMBEDDER: "openai" }), "KIWI_EMBEDDER")).toThrow(
      ModelChoiceError,
    );
    expect(() => modelChoiceOf(deployment({ KIWI_RERANKER: "gpt" }), "KIWI_RERANKER")).toThrow(
      ModelChoiceError,
    );
  });
});
