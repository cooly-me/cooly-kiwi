import { describe, expect, it } from "vitest";
import {
  KIWI_TOKEN_PERMISSIONS,
  MemoryReplayGuard,
  isValidRedirectUri,
  narrowPermissions,
  parseDeploymentOrigin,
  permissionsSchema,
  timingSafeEqual,
} from "../src/index.js";

describe("parseDeploymentOrigin", () => {
  it("accepts an https origin on a DNS name", () => {
    expect(parseDeploymentOrigin("https://kiwi.example.com")).toBe("https://kiwi.example.com");
    expect(parseDeploymentOrigin("https://kiwi.example.com/")).toBe("https://kiwi.example.com");
    expect(parseDeploymentOrigin("https://kiwi.example.com:443")).toBe("https://kiwi.example.com");
  });

  it.each([
    "http://kiwi.example.com",
    "https://user:pw@kiwi.example.com",
    "https://kiwi.example.com/path",
    "https://kiwi.example.com/?q=1",
    "https://kiwi.example.com/#f",
    "https://127.0.0.1",
    "https://[::1]",
    "https://localhost",
    "https://localhost.",
    "https://kiwi.example.com.",
    "https://kiwi.example.com:8443",
    "https://intranet",
    "not a url",
  ])("refuses %s", (value) => {
    expect(parseDeploymentOrigin(value)).toBeNull();
  });
});

describe("isValidRedirectUri", () => {
  const origin = "https://kiwi.example.com";
  it("accepts an https URL on the origin, with a query", () => {
    expect(isValidRedirectUri("https://kiwi.example.com/oauth/callback", origin)).toBe(true);
    expect(isValidRedirectUri("https://kiwi.example.com/cb?x=1", origin)).toBe(true);
  });
  it.each([
    "https://evil.example.com/cb",
    "https://kiwi.example.com.evil.net/cb",
    "http://kiwi.example.com/cb",
    "https://kiwi.example.com/cb#frag",
    "https://a@kiwi.example.com/cb",
    "https://kiwi.example.com/a/../cb",
  ])("refuses %s", (value) => {
    expect(isValidRedirectUri(value, origin)).toBe(false);
  });
});

describe("narrowPermissions", () => {
  it("gives the App's set when nothing is asked", () => {
    expect(narrowPermissions(undefined)).toEqual(KIWI_TOKEN_PERMISSIONS);
  });
  it("keeps exactly what is asked within the App's set", () => {
    expect(narrowPermissions({ contents: "read" })).toEqual({ contents: "read" });
  });
  it("refuses an empty set, and the schema refuses anything beyond the App's", () => {
    expect(() => narrowPermissions({})).toThrow(/at least one/);
    expect(permissionsSchema.safeParse({ administration: "write" }).success).toBe(false);
    expect(permissionsSchema.safeParse({ metadata: "write" }).success).toBe(false);
  });
});

describe("timingSafeEqual", () => {
  it("compares whole strings", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(timingSafeEqual("", "")).toBe(true);
  });
});

describe("MemoryReplayGuard", () => {
  it("claims an id once until it expires", async () => {
    let now = 1_000_000;
    const guard = new MemoryReplayGuard({ now: () => now });
    expect(await guard.claim("a", 1_100)).toBe(true);
    expect(await guard.claim("a", 1_100)).toBe(false);
    now = 1_200_000;
    expect(await guard.claim("a", 1_300)).toBe(true);
  });
});
