import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";

// These tests call the Worker's handler directly, with an environment of their own, rather
// than through SELF.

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

describe("webhook reading", () => {
  it("answers an event Kiwi does not relay without reading its body", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 100) controller.close();
        else controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const request = new Request("https://connect.test/webhook", {
      method: "POST",
      headers: { "x-github-event": "issues", "x-github-delivery": "big-1" },
      body,
      duplex: "half",
    } as RequestInit<IncomingRequestCfProperties>);
    const response = await worker.fetch(request, env);
    expect(response.status).toBe(202);
    expect(pulled).toBeLessThan(5);
  });
});
