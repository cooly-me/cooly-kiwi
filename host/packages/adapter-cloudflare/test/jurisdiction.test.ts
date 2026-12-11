import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  JurisdictionError,
  jurisdictionOf,
  residentEnv,
  workerServer,
  type KiwiEnv,
} from "../src/index.js";
import { components } from "./worker.js";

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
