import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signalFromWebhook, utf8Bytes, verifyGitHubWebhookSignature } from "../src/index.js";

const secret = "a-webhook-secret-of-some-length";
const sign = (body: string, key = secret) =>
  `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;

describe("verifyGitHubWebhookSignature", () => {
  const body = JSON.stringify({ zen: "Keep it logically awesome." });

  it("accepts GitHub's signature of the exact body", async () => {
    expect(await verifyGitHubWebhookSignature(secret, utf8Bytes(body), sign(body))).toBe(true);
    expect(
      await verifyGitHubWebhookSignature(
        secret,
        utf8Bytes(body),
        sign(body).toUpperCase().replace("SHA256", "sha256"),
      ),
    ).toBe(true);
  });

  it.each([
    ["no header", null],
    ["the SHA-1 header format", `sha1=${"0".repeat(40)}`],
    ["non-hex", `sha256=${"z".repeat(64)}`],
    ["a short digest", "sha256=abcd"],
    ["another secret", sign(body, "another-secret-of-some-length")],
  ])("refuses %s", async (_name, header) => {
    expect(await verifyGitHubWebhookSignature(secret, utf8Bytes(body), header)).toBe(false);
  });

  it("refuses a body changed after signing", async () => {
    expect(await verifyGitHubWebhookSignature(secret, utf8Bytes(`${body} `), sign(body))).toBe(
      false,
    );
  });
});

describe("signalFromWebhook", () => {
  const repository = { id: 9, full_name: "acme/kb", description: "private words" };

  it("keeps only identifiers, refs and shas of a push", () => {
    const signal = signalFromWebhook("push", "d1", {
      ref: "refs/heads/main",
      before: "1".repeat(40),
      after: "2".repeat(40),
      forced: true,
      repository,
      installation: { id: 5 },
      head_commit: { message: "do not leak me", author: { email: "x@y.z" } },
      commits: [{ message: "do not leak me" }],
      pusher: { email: "x@y.z" },
    });
    expect(signal).toMatchObject({
      kind: "push",
      sha: "2".repeat(40),
      before: "1".repeat(40),
      forced: true,
    });
    expect(JSON.stringify(signal)).not.toMatch(/leak|private|x@y\.z/);
  });

  it("reads a pull request's number, head and base", () => {
    const signal = signalFromWebhook("pull_request", "d2", {
      action: "closed",
      number: 3,
      pull_request: {
        head: { sha: "3".repeat(40), ref: "topic" },
        base: { ref: "main" },
        merged: true,
        title: "t",
        body: "b",
      },
      repository,
      installation: { id: 5 },
    });
    expect(signal).toMatchObject({
      kind: "pull_request",
      action: "closed",
      pullRequest: 3,
      ref: "topic",
      baseRef: "main",
      merged: true,
    });
    expect(JSON.stringify(signal)).not.toContain('"t"');
  });

  it("reads installation changes", () => {
    expect(
      signalFromWebhook("installation", "d3", {
        action: "created",
        installation: { id: 5 },
        repositories: [repository],
      }),
    ).toMatchObject({
      kind: "installation",
      action: "created",
      repositoriesAdded: [{ id: 9, name: "acme/kb" }],
    });
    expect(
      signalFromWebhook("installation_repositories", "d4", {
        action: "removed",
        installation: { id: 5 },
        repositories_added: [],
        repositories_removed: [repository],
      }),
    ).toMatchObject({ repositoriesRemoved: [{ id: 9, name: "acme/kb" }] });
  });

  it("ignores other events and refuses a malformed payload of a used one", () => {
    expect(signalFromWebhook("issues", "d5", {})).toBeNull();
    expect(() => signalFromWebhook("push", "d6", { installation: { id: 5 } })).toThrow(
      /not recognised/,
    );
  });
});
