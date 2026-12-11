import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";

describe("configuration", () => {
  it("answers 500 naming what is missing, never a secret's value", async () => {
    const response = await worker.fetch(
      new Request("https://connect.test/.well-known/kiwi-connect"),
      {
        ...env,
        GITHUB_CLIENT_SECRET: "",
        DO_NAME_KEY: "short",
      },
    );
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain("GITHUB_CLIENT_SECRET");
    expect(body).toContain("DO_NAME_KEY");
    expect(body).not.toContain(env.GITHUB_WEBHOOK_SECRET);
  });

  it("refuses an issuer that is not an https origin", async () => {
    const response = await worker.fetch(new Request("https://connect.test/.well-known/jwks.json"), {
      ...env,
      CONNECT_ISSUER: "http://connect.test/path",
    });
    expect(response.status).toBe(500);
  });
});
