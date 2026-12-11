import { describe, expect, it } from "vitest";
import type { Clock, Random } from "../clock.js";
import { isPortError } from "../errors.js";
import type { OAuthKV, Secrets } from "../platform.js";
import { uniqueName } from "../testing/index.js";

/**
 * The Secrets contract. `make` gets the secrets to set; the adapter places them where it
 * reads them from (environment variables, Worker bindings) next to other, non-secret values.
 */
export function describeSecrets(
  name: string,
  make: (values: Readonly<Record<string, string>>) => Promise<Secrets> | Secrets,
): void {
  describe(`Secrets conformance: ${name}`, () => {
    it("returns set secrets and null for missing ones", async () => {
      const secrets = await make({ WEBHOOK_KEY: "s3cret", OPENAI_API_KEY: "sk-test" });
      expect(await secrets.get("WEBHOOK_KEY")).toBe("s3cret");
      expect(await secrets.require("OPENAI_API_KEY")).toBe("sk-test");
      expect(await secrets.get("MISSING")).toBeNull();
      await expect(secrets.require("MISSING")).rejects.toSatisfy((e) =>
        isPortError(e, "not_found"),
      );
    });

    it("treats an empty value as unset", async () => {
      const secrets = await make({ EMPTY: "" });
      expect(await secrets.get("EMPTY")).toBeNull();
    });

    it("refuses invalid names", async () => {
      const secrets = await make({});
      for (const bad of ["lower", "1ABC", "A-B", ""]) {
        await expect(secrets.get(bad)).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
      }
    });
  });
}

export interface OAuthKVHarness {
  readonly kv: OAuthKV;
  /** Moves the store's clock forward; absent when expiry cannot be simulated. */
  readonly advance?: (ms: number) => Promise<void>;
}

/** The OAuthKV contract (the Workers KV subset `@cloudflare/workers-oauth-provider` uses). */
export function describeOAuthKV(
  name: string,
  make: () => Promise<OAuthKVHarness> | OAuthKVHarness,
): void {
  describe(`OAuthKV conformance: ${name}`, () => {
    it("puts, gets as text or JSON, and deletes", async () => {
      const { kv } = await make();
      const key = `grant:${uniqueName("u")}:g1`;
      expect(await kv.get(key)).toBeNull();
      await kv.put(key, JSON.stringify({ scope: ["read"] }));
      expect(await kv.get(key)).toBe('{"scope":["read"]}');
      expect(await kv.get(key, { type: "text" })).toBe('{"scope":["read"]}');
      expect(await kv.get<{ scope: string[] }>(key, { type: "json" })).toEqual({ scope: ["read"] });
      await kv.put(key, "replaced");
      expect(await kv.get(key)).toBe("replaced");
      await kv.delete(key);
      expect(await kv.get(key)).toBeNull();
      await kv.delete(key);
    });

    it("lists by prefix in order, with metadata, expiration and pages", async () => {
      const { kv } = await make();
      const prefix = `client:${uniqueName("p")}:`;
      const expiration = Math.floor(Date.now() / 1000) + 3600;
      await kv.put(`${prefix}b`, "2", { metadata: { owner: "b" } });
      await kv.put(`${prefix}a`, "1", { expiration });
      await kv.put(`${prefix}c`, "3");
      await kv.put(`${prefix.slice(0, -1)}-other`, "x");
      const first = await kv.list<{ owner: string }>({ prefix, limit: 2 });
      expect(first.keys.map((k) => k.name)).toEqual([`${prefix}a`, `${prefix}b`]);
      expect(first.keys[0]?.expiration).toBe(expiration);
      expect(first.keys[1]?.metadata).toEqual({ owner: "b" });
      expect(first.list_complete).toBe(false);
      const rest = first.list_complete
        ? null
        : await kv.list({ prefix, limit: 2, cursor: first.cursor });
      expect(rest?.keys.map((k) => k.name)).toEqual([`${prefix}c`]);
      expect(rest?.list_complete).toBe(true);
    });

    it("expires values", async () => {
      const harness = await make();
      if (harness.advance === undefined) {
        return;
      }
      const key = `token:${uniqueName("t")}`;
      await harness.kv.put(key, "short", { expirationTtl: 60 });
      await harness.kv.put(`${key}:abs`, "abs", {
        expiration: Math.floor(Date.now() / 1000) + 120,
      });
      expect(await harness.kv.get(key)).toBe("short");
      await harness.advance(61_000);
      expect(await harness.kv.get(key)).toBeNull();
      expect(await harness.kv.get(`${key}:abs`)).toBe("abs");
      expect((await harness.kv.list({ prefix: key })).keys.map((k) => k.name)).toEqual([
        `${key}:abs`,
      ]);
    });
  });
}

/** The Clock and Random contract. */
export function describeClockAndRandom(
  name: string,
  make: () => { clock: Clock; random: Random },
): void {
  describe(`Clock and Random conformance: ${name}`, () => {
    it("tells epoch milliseconds that never go backwards", () => {
      const { clock } = make();
      const times = Array.from({ length: 1000 }, () => clock.now());
      expect(times.every((t, i) => i === 0 || t >= (times[i - 1] ?? 0))).toBe(true);
      expect(Math.abs((times[0] ?? 0) - Date.now())).toBeLessThan(60_000);
      expect(Number.isInteger(times[0])).toBe(true);
    });

    it("returns the requested number of fresh random bytes", () => {
      const { random } = make();
      expect(random.bytes(0)).toEqual(new Uint8Array(0));
      const a = random.bytes(32);
      const b = random.bytes(32);
      expect(a.length).toBe(32);
      expect(a).not.toEqual(b);
      const big = random.bytes(65_536);
      const distinct = new Set(big);
      expect(distinct.size).toBeGreaterThan(250);
      expect(() => random.bytes(-1)).toThrow();
      expect(() => random.bytes(65_537)).toThrow();
    });
  });
}
