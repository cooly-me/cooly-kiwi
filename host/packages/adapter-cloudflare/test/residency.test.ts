import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DurableCorpusCoordinator,
  RESIDENCY_KEY,
  RESIDENCY_OBJECT,
  ResidencyError,
  assertResidency,
  residencyVerdict,
  type KiwiEnv,
} from "../src/index.js";
import { uniqueName } from "@kiwi/ports/testing";

const facts = (
  configured: string,
  bucket: string | null,
  stored: string | null,
  object = configured,
) => residencyVerdict({ configured, object, bucket, stored });

/** A coordinator's storage in memory. */
function memory(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => void values.set(key, String(value)),
  };
}

/** The bindings with a bucket of their own (the test bucket is shared). */
function withBucket(vars: Record<string, string> = {}): KiwiEnv {
  const prefix = `${uniqueName("residency")}/`;
  const real = (env as KiwiEnv).KIWI_BLOBS;
  const bucket = {
    get: (key: string) => real.get(prefix + key),
    put: (key: string, value: string, options?: R2PutOptions) =>
      real.put(prefix + key, value, options),
  } as unknown as R2Bucket;
  return { ...(env as KiwiEnv), KIWI_BLOBS: bucket, ...vars } as KiwiEnv;
}

describe("the deployment's residency", () => {
  it("is recorded on the first call and must then stay the same", () => {
    expect(facts("none", null, null)).toEqual({ ok: true, recordBucket: true, recordStored: true });
    expect(facts("eu", "eu", null)).toEqual({ ok: true, recordBucket: false, recordStored: true });
    expect(facts("eu", "eu", "eu")).toEqual({ ok: true, recordBucket: false, recordStored: false });
  });

  it("refuses a changed jurisdiction, a replaced bucket and a misplaced object", () => {
    // KIWI_JURISDICTION changed after data was written under another.
    expect(facts("eu", "none", "none").ok).toBe(false);
    expect(facts("eu", "none", null).ok).toBe(false);
    // The corpus has data but the bucket records no deployment.
    expect(facts("eu", null, "eu")).toMatchObject({ ok: false, reason: /bucket was replaced/ });
    // The object does not live where the configuration says.
    expect(facts("eu", null, null, "none").ok).toBe(false);
  });

  it("writes both records once, and stops a deployment whose jurisdiction moved", async () => {
    const bindings = withBucket();
    const storage = memory();
    await assertResidency(bindings, storage, undefined);
    expect(storage.values.get(RESIDENCY_KEY)).toBe("none");
    expect(await (await bindings.KIWI_BLOBS.get(RESIDENCY_OBJECT))?.json()).toEqual({
      jurisdiction: "none",
    });
    await assertResidency(bindings, storage, undefined);
    const moved = { ...bindings, KIWI_JURISDICTION: "eu" } as KiwiEnv;
    await expect(assertResidency(moved, memory(), "eu")).rejects.toThrow(ResidencyError);
  });

  it("lets the coordinator serve under the configured jurisdiction", async () => {
    const corpus = uniqueName("corpus");
    const client = new DurableCorpusCoordinator((env as KiwiEnv).KIWI_CORPUS).corpus(corpus);
    await expect(client.head()).resolves.toBeNull();
  });
});
