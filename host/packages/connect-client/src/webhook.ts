import { z } from "zod";
import { hexDecode, utf8Bytes } from "./bytes.js";
import { ConnectError } from "./errors.js";
import { SIGNAL_KINDS, type ForgeSignal, type RepositoryRef, type SignalKind } from "./types.js";

/** GitHub caps webhook payloads at 25 MB. */
export const GITHUB_WEBHOOK_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Verifies `X-Hub-Signature-256` (`sha256=` + hex HMAC-SHA256 of the raw body with the
 * webhook secret). The comparison is WebCrypto's HMAC verify, which is constant-time.
 */
export async function verifyGitHubWebhookSignature(
  secret: string,
  body: Uint8Array<ArrayBuffer>,
  header: string | null,
): Promise<boolean> {
  if (header === null || !header.startsWith("sha256=")) return false;
  const signature = hexDecode(header.slice("sha256=".length));
  if (signature === null || signature.length !== 32) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, body);
}

const repository = z.object({ id: z.number().int(), full_name: z.string().max(300) });
const installation = z.object({ id: z.number().int().positive() });

const pushPayload = z.object({
  ref: z.string().max(1000),
  before: z.string().max(64),
  after: z.string().max(64),
  forced: z.boolean().optional(),
  repository,
  installation,
});

const pullRequestPayload = z.object({
  action: z.string().max(64),
  number: z.number().int(),
  pull_request: z.object({
    head: z.object({ sha: z.string().max(64), ref: z.string().max(1000) }),
    base: z.object({ ref: z.string().max(1000) }),
    merged: z.boolean().nullable().optional(),
  }),
  repository,
  installation,
});

const installationPayload = z.object({
  action: z.string().max(64),
  installation,
  repositories: z.array(repository).optional(),
});

const installationRepositoriesPayload = z.object({
  action: z.string().max(64),
  installation,
  repositories_added: z.array(repository),
  repositories_removed: z.array(repository),
});

function ref(repo: z.infer<typeof repository>): RepositoryRef {
  return { id: repo.id, name: repo.full_name };
}

function isSignalKind(event: string): event is SignalKind {
  return (SIGNAL_KINDS as readonly string[]).includes(event);
}

const empty = (): Omit<ForgeSignal, "delivery" | "kind" | "installationId"> => ({
  action: null,
  repository: null,
  ref: null,
  sha: null,
  before: null,
  forced: null,
  pullRequest: null,
  baseRef: null,
  merged: null,
  repositoriesAdded: [],
  repositoriesRemoved: [],
});

/**
 * Reduces a verified GitHub webhook to the minimal signal, or `null` for events Kiwi does
 * not use. Only identifiers, refs and shas are kept: never content, commit messages,
 * authors or anything else of the payload.
 */
export function signalFromWebhook(
  event: string,
  delivery: string,
  payload: unknown,
): ForgeSignal | null {
  if (!isSignalKind(event)) return null;
  const parse = <T>(schema: z.ZodType<T>): T => {
    const result = schema.safeParse(payload);
    if (!result.success) {
      throw new ConnectError("invalid_request", `the ${event} payload is not recognised`);
    }
    return result.data;
  };
  switch (event) {
    case "push": {
      const p = parse(pushPayload);
      return {
        ...empty(),
        delivery,
        kind: event,
        installationId: p.installation.id,
        repository: ref(p.repository),
        ref: p.ref,
        sha: p.after,
        before: p.before,
        forced: p.forced ?? false,
      };
    }
    case "pull_request": {
      const p = parse(pullRequestPayload);
      return {
        ...empty(),
        delivery,
        kind: event,
        action: p.action,
        installationId: p.installation.id,
        repository: ref(p.repository),
        ref: p.pull_request.head.ref,
        sha: p.pull_request.head.sha,
        pullRequest: p.number,
        baseRef: p.pull_request.base.ref,
        merged: p.pull_request.merged ?? false,
      };
    }
    case "installation": {
      const p = parse(installationPayload);
      return {
        ...empty(),
        delivery,
        kind: event,
        action: p.action,
        installationId: p.installation.id,
        repositoriesAdded: (p.repositories ?? []).map(ref),
      };
    }
    case "installation_repositories": {
      const p = parse(installationRepositoriesPayload);
      return {
        ...empty(),
        delivery,
        kind: event,
        action: p.action,
        installationId: p.installation.id,
        repositoriesAdded: p.repositories_added.map(ref),
        repositoriesRemoved: p.repositories_removed.map(ref),
      };
    }
  }
}

/** The delivery id GitHub gives each webhook (a GUID), validated before it is used as a key. */
export const deliveryIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9-]+$/);
