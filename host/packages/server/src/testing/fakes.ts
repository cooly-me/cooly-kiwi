import {
  ASSERTION_LIFETIME_SECONDS,
  IDENTITY_TYP,
  SIGNAL_LIFETIME_SECONDS,
  SIGNAL_TYP,
  assertionNonce,
  generateDeploymentKey,
  importSigningKey,
  randomToken,
  signJwt,
  type DeploymentKey,
  type ForgeSignal,
} from "@kiwi/connect-client";
import { FakeEngine, FakeShardEngineFactory } from "@kiwi/engine/testing";
import {
  sha256Hex,
  utf8,
  type BlobStore,
  type CorpusCoordinator,
  type ShardHost,
} from "@kiwi/ports";
import type { JobStart, SignalRouter } from "../orchestration.js";
import { ShardQueries } from "../query/orchestrator.js";
import type { KiwiComponents } from "../runtime.js";
import { BLOB_LAYOUT } from "../snapshots.js";

/**
 * Fakes for tests of the server and of the adapters that compose it: the components over
 * the fake engine (with the real query orchestration), a fake Kiwi Connect, and a snapshot
 * publisher. Production composes the real components; nothing here is used by a deployment.
 */

/** Routes push signals to a `build` job of `<corpus>/<sha>`. */
export class FakeSignalRouter implements SignalRouter {
  constructor(readonly corpus: string) {}

  route(signal: ForgeSignal): readonly JobStart[] {
    return signal.kind === "push" && signal.sha !== null
      ? [{ kind: "build", id: `${this.corpus}/${signal.sha}`, input: { sha: signal.sha } }]
      : [];
  }
}

/** The fake components: the fake engine and its shards, the query orchestration, a no-op build job. */
export function fakeComponents(corpus: string): KiwiComponents & {
  readonly shardEngines: FakeShardEngineFactory;
} {
  const engine = new FakeEngine();
  return {
    engine,
    query: new ShardQueries({ engine }),
    proposals: null,
    ingest: null,
    signals: new FakeSignalRouter(corpus),
    jobs: {
      definitions: [
        {
          kind: "build",
          retries: { limit: 0, delayMs: 0, backoff: "constant" },
          run: (input, context) => context.step("noop", async () => JSON.stringify(input)),
        },
      ],
    },
    shardEngines: new FakeShardEngineFactory(),
  };
}

/** A 40-hex commit id for a name. */
export function fakeCommit(name: string): string {
  return sha256Hex(name).slice(0, 40);
}

/**
 * Builds a snapshot of `files` with the fake engine and publishes it, as a build would: the
 * segment and the manifest in the blob store, the pointer moved under the lease, then the
 * corpus's one shard serving it.
 */
export async function publishFakeSnapshot(options: {
  readonly coordinator: CorpusCoordinator;
  readonly blobs: BlobStore;
  readonly shards: ShardHost;
  readonly corpus: string;
  readonly commit: string;
  readonly files: Readonly<Record<string, string>>;
}): Promise<{ manifest: string }> {
  const engine = new FakeEngine();
  const corpus = options.coordinator.corpus(options.corpus);
  const governancePaths = [
    ".kiwi/kiwi.toml",
    ".kiwi/principals.yaml",
    ".kiwi/policy.cedar",
    "KIWIOWNERS",
  ];
  const governance = Object.fromEntries(
    Object.entries(options.files).filter(([path]) => governancePaths.includes(path)),
  );
  const tree = Object.entries(options.files).map(([path, text]): [string, string] => [
    path,
    sha256Hex(text),
  ]);
  const head = await corpus.head();
  const previous =
    head === null ? null : await options.blobs.get(BLOB_LAYOUT.manifest(head.manifest));
  const plan = engine.build.plan(previous, { tree, governance });
  const kiwiToml = governance[".kiwi/kiwi.toml"] ?? null;
  const docs = plan.compile.map((entry) =>
    engine.build.compile(
      entry.path,
      utf8(options.files[entry.path] ?? ""),
      entry.defaults,
      kiwiToml,
    ),
  );
  const out = engine.build.assemble(
    {
      source: "git",
      commit: options.commit,
      asOf: "2026-12-12",
      full: previous === null,
      governance,
      files: plan.files,
      docs: plan.compile.map((entry) => ({ blob: entry.blob, key: entry.key })),
      removed: plan.removed,
      recordPrefixes: null,
    },
    previous,
    docs,
    new Uint8Array(),
    () => new Uint8Array(),
  );
  if (out.manifest === null || out.manifestId === null) {
    throw new Error(`the fake build failed: ${out.keyConflicts.join(", ")}`);
  }
  if (out.segment !== null && out.segmentId !== null) {
    await options.blobs.put(BLOB_LAYOUT.segment(out.segmentId), out.segment, { ifAbsent: true });
  }
  await options.blobs.put(BLOB_LAYOUT.manifest(out.manifestId), out.manifest, { ifAbsent: true });
  const lease = await corpus.acquireLease("fake-build", 60_000);
  if (lease === null) {
    throw new Error("the lease is held");
  }
  const result = await corpus.publish({
    lease,
    from: head?.commit ?? null,
    commit: options.commit,
    manifest: out.manifestId,
    lineage: head === null || head.commit === options.commit ? [] : [head.commit],
  });
  await corpus.releaseLease(lease);
  if (!result.ok) {
    throw new Error(`publishing failed (${result.reason})`);
  }
  const shard = options.shards.shard({ corpus: options.corpus, shard: 0 });
  const segments = engine.manifestSummary(out.manifest).segments.map(BLOB_LAYOUT.segment);
  await shard.hydrate(segments);
  await shard.activate(BLOB_LAYOUT.manifest(out.manifestId), result.pointer.generation, segments);
  return { manifest: out.manifestId };
}

/** Who the fake Connect signs in as. */
export interface FakeGitHubUser {
  readonly githubId: number;
  readonly login: string;
  readonly email: string;
}

/**
 * A fake Kiwi Connect: its JWKS, its `/login` (which signs the current user in at once and
 * redirects with an identity assertion bound to the deployment's state and PKCE challenge),
 * and signals signed with its key.
 */
export class FakeConnect {
  readonly origin: string;
  readonly installationId: number;
  readonly deployment: string;
  readonly #key: DeploymentKey;
  user: FakeGitHubUser | null = null;
  /** While true, Connect's JWKS answers 503, as an outage would. */
  keysDown = false;
  readonly seen: string[] = [];

  private constructor(
    origin: string,
    installationId: number,
    deployment: string,
    key: DeploymentKey,
  ) {
    this.origin = origin;
    this.installationId = installationId;
    this.deployment = deployment;
    this.#key = key;
  }

  static async create(options: {
    origin: string;
    installationId: number;
    deployment: string;
  }): Promise<FakeConnect> {
    return new FakeConnect(
      options.origin,
      options.installationId,
      options.deployment,
      await generateDeploymentKey(),
    );
  }

  /** Answers requests addressed to Connect; `null` for any other origin. */
  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.origin !== this.origin) {
      return null;
    }
    this.seen.push(url.pathname);
    if (url.pathname === "/.well-known/jwks.json") {
      if (this.keysDown) {
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      return Response.json({ keys: [this.#key.publicJwk] });
    }
    if (url.pathname === "/login") {
      return this.#login(url);
    }
    return Response.json({ error: "not_registered", message: "unknown endpoint" }, { status: 404 });
  }

  async #login(url: URL): Promise<Response> {
    const redirect = url.searchParams.get("redirect_uri") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const challenge = url.searchParams.get("code_challenge") ?? "";
    const target = new URL(redirect);
    target.searchParams.set("state", state);
    if (this.user === null) {
      target.searchParams.set("error", "access_denied");
      return Response.redirect(target.toString(), 302);
    }
    const now = Math.floor(Date.now() / 1000);
    const assertion = await signJwt(await importSigningKey(this.#key.privateJwk), IDENTITY_TYP, {
      iss: this.origin,
      aud: this.deployment,
      sub: String(this.user.githubId),
      installation_id: this.installationId,
      login: this.user.login,
      email: this.user.email,
      email_verified: true,
      iat: now,
      exp: now + ASSERTION_LIFETIME_SECONDS,
      jti: randomToken(16),
      nonce: await assertionNonce(state, challenge),
    });
    target.searchParams.set("assertion", assertion);
    return Response.redirect(target.toString(), 302);
  }

  /** A signal request to the deployment's `/connect/signal`. */
  async signal(signal: Omit<ForgeSignal, "installationId">): Promise<Request> {
    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(await importSigningKey(this.#key.privateJwk), SIGNAL_TYP, {
      iss: this.origin,
      aud: this.deployment,
      iat: now,
      exp: now + SIGNAL_LIFETIME_SECONDS,
      jti: signal.delivery,
      signal: { ...signal, installationId: this.installationId },
    });
    return new Request(`${this.deployment}/connect/signal`, {
      method: "POST",
      headers: { "content-type": "application/jwt" },
      body: jwt,
    });
  }
}
