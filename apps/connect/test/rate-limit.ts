import type { Env } from "../src/env.js";

/** The rate-limit bindings Connect reads. */
export type RateLimitName = "RL_IP" | "RL_AUTH_FAIL" | "RL_LOGIN" | "RL_REGISTER";

/**
 * A deterministic stand-in for a Workers Rate Limiting binding: one window per key that
 * never rolls over within a test, so the request after `limit` is refused exactly and
 * every one before it passes, however slowly a loaded runner sends them. The real
 * binding's windows follow the wall clock and are Cloudflare's to keep.
 */
export class CountingRateLimit implements RateLimit {
  private readonly counts = new Map<string, number>();

  constructor(readonly limitPerWindow: number) {}

  limit({ key }: RateLimitOptions): Promise<RateLimitOutcome> {
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return Promise.resolve({ success: count <= this.limitPerWindow });
  }
}

/** One fresh limiter per binding, each with the limit wrangler.jsonc gives it. */
export function countingRateLimits(limitsJson: string): Pick<Env, RateLimitName> {
  const limits = JSON.parse(limitsJson) as Record<string, number>;
  const make = (name: RateLimitName): CountingRateLimit => {
    const limit = limits[name];
    if (limit === undefined) throw new Error(`wrangler.jsonc declares no ${name}`);
    return new CountingRateLimit(limit);
  };
  return {
    RL_IP: make("RL_IP"),
    RL_AUTH_FAIL: make("RL_AUTH_FAIL"),
    RL_LOGIN: make("RL_LOGIN"),
    RL_REGISTER: make("RL_REGISTER"),
  };
}
