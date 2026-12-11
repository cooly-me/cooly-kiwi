import {
  EngineError,
  type AssembleOutput,
  type AssembleRequest,
  type BlockReader,
  type BuildPlan,
  type CompileKeyInput,
  type DocFacts,
  type EmbedderSpec,
  type EngineBuild,
  type EngineIdentity,
  type EngineQuery,
  type Governance,
  type IdClaim,
  type KiwiEngine,
  type KiwiOwnersDefaults,
  type LintFinding,
  type ManifestInfo,
  type ManifestSummary,
  type Passage,
  type PlanInput,
  type PolicyCaseResult,
  type ProposeOutcome,
  type ProposeRequest,
  type ProposeTarget,
  type View,
} from "@kiwi/engine";
import { PortError, type ShardEngineFactory } from "@kiwi/ports";
import { z } from "zod";
import { instantiateBuildModule, type RawBuildModule, type RawOutput } from "./raw.js";

/**
 * The engine's build side over the build module (`crates/kiwi-wasm`, compiled to wasm): the
 * calls a build, a PR check, a proposal and record ingest make, and the governance and
 * manifest facts the server reads. It holds its own instance of the module, made on first
 * use; calls are synchronous and pure, and nothing they do outlives them.
 */

// ---------------------------------------------------------------------------------------
// The module's JSON answers.
// ---------------------------------------------------------------------------------------

const defaultsSchema = z.object({
  label: z.string(),
  groups: z.array(z.string()),
  owner: z.string().nullable(),
});

const planSchema = z.object({
  full: z.boolean(),
  compile: z.array(
    z.object({ file: z.string(), blob: z.string(), key: z.string(), defaults: defaultsSchema }),
  ),
  reuse: z.number().int(),
  removed: z.array(z.string()),
  files: z.array(z.tuple([z.string(), z.string()])),
  refresh: z.array(z.string()),
});

const passagesSchema = z.array(z.object({ atom: z.string(), hash: z.string(), text: z.string() }));

const findingSchema = z
  .object({
    severity: z.enum(["error", "warning"]),
    rule: z.string(),
    id: z.string(),
    message: z.string(),
    subject: z.string(),
  })
  .transform((f): LintFinding => ({
    severity: f.severity,
    rule: f.rule,
    id: f.id,
    message: f.message,
    subject: f.subject,
  }));

const keyConflictSchema = z.object({
  key: z.string(),
  atoms: z.array(z.string()),
  files: z.array(z.string()),
});

const assembleSchema = z.object({
  segment_id: z.string().nullable(),
  manifest_id: z.string().nullable(),
  key_conflicts: z.array(keyConflictSchema),
  lint: z.object({ added: z.array(findingSchema), removed: z.array(findingSchema) }),
  merge_due: z.boolean(),
  report: z.object({ vectors_missing: z.number() }),
});

const mergeSchema = z.object({ segment_id: z.string().nullable(), manifest_id: z.string() });

const embedderSchema = z.object({
  name: z.string(),
  model: z.string(),
  dims: z.number().int(),
  network: z.boolean(),
});

const manifestInfoSchema = z.object({
  id: z.string(),
  source: z.enum(["git", "dir", "records"]),
  commit: z.string(),
  parent: z.string().nullable(),
  as_of: z.string(),
  governance: z.record(z.string(), z.string()),
  segments: z.array(
    z.object({ id: z.string(), bytes: z.number(), tier: z.enum(["base", "delta"]) }),
  ),
  docs: z.array(z.tuple([z.string(), z.string(), z.string()])),
  files: z.array(z.tuple([z.string(), z.string()])),
  lint: z.object({
    errors: z.number().int(),
    warnings: z.number().int(),
    findings: z.array(findingSchema),
  }),
  vectors_missing: z.number(),
  embedder: embedderSchema.nullable(),
});

const governanceSchema = z.object({
  hash: z.string(),
  namespace: z.string(),
  labels: z.array(z.string()),
  kiwi_toml: z.string(),
  directory: z.object({
    principals: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(["person", "agent"]),
        name: z.string().nullable(),
        groups: z.array(z.string()),
        sso: z.boolean(),
        github: z.number().nullable(),
        emails: z.array(z.string()),
        owner: z.string().nullable(),
      }),
    ),
    clients: z.array(
      z.object({ id: z.string(), labels: z.array(z.string()).nullable(), admin: z.boolean() }),
    ),
    default_client: z.object({ labels: z.array(z.string()) }),
    admins: z.array(z.string()),
  }),
});

const docFactsSchema = z.object({
  path: z.string(),
  doc_id: z.string().nullable(),
  title: z.string(),
  owner: z.string().nullable(),
  declares_access: z.boolean(),
  atoms: z.number().int(),
});

const policyTestsSchema = z.object({
  cases: z.array(
    z.object({
      name: z.string(),
      passed: z.boolean(),
      actual: z.string(),
      expected: z.string(),
    }),
  ),
});

const targetsSchema = z.array(z.object({ file: z.string(), blob: z.string() }));

const proposeSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("planned"),
    changes: z.array(z.object({ path: z.string(), content: z.string().nullable() })),
    merge: z.enum(["direct", "review"]),
    lint: z.array(findingSchema),
    owner_review: z.boolean(),
    review_owners: z.array(z.string()),
    notes: z.array(z.string()),
    compiled: z.number().int(),
  }),
  z.object({ status: z.literal("refused"), message: z.string() }),
  z.object({ status: z.literal("failed"), message: z.string() }),
]);

const labelsSchema = z.object({ labels: z.array(z.string()) });

const claimsSchema = z.array(
  z.object({ doc: z.number().int().min(0), key: z.string(), holder: z.string() }),
);

const linesSchema = z.record(z.string(), z.number().int().min(0));

function parse<T>(schema: z.ZodType<T>, json: string, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new EngineError(`the engine answered ${what} with text that is not JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new EngineError(`the engine answered ${what} with an unexpected shape`);
  }
  return parsed.data;
}

/** Runs a module call, turning its failure into an {@link EngineError}. */
function call<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof EngineError) {
      throw error;
    }
    throw new EngineError(error instanceof Error ? error.message : String(error));
  }
}

function embedderJson(embedder: EmbedderSpec | null | undefined): string {
  return JSON.stringify(
    embedder === null || embedder === undefined
      ? null
      : {
          name: embedder.name,
          model: embedder.model,
          dims: embedder.dims,
          network: embedder.network,
        },
  );
}

function identityJson(identity: EngineIdentity): string {
  return JSON.stringify({
    principal: identity.principal,
    client: identity.client,
    channel: identity.channel,
    ...(identity.labels === null ? {} : { session_labels: identity.labels }),
  });
}

function defaultsJson(defaults: KiwiOwnersDefaults): string {
  return JSON.stringify({
    label: defaults.label,
    groups: defaults.groups,
    owner: defaults.owner,
  });
}

function output(raw: RawOutput): AssembleOutput {
  const json = parse(assembleSchema, raw.json, "an assembly");
  return {
    segment: raw.segment,
    manifest: raw.manifest,
    segmentId: json.segment_id,
    manifestId: json.manifest_id,
    keyConflicts: json.key_conflicts.map(
      (conflict) =>
        `\`${conflict.key}\` names ${conflict.atoms.join(", ")} (${conflict.files.join(", ")})`,
    ),
    conflictFiles: [...new Set(json.key_conflicts.flatMap((conflict) => conflict.files))].sort(),
    mergeDue: json.merge_due,
    lintAdded: json.lint.added,
    vectorsMissing: json.report.vectors_missing,
  };
}

function proposeRequestJson(request: ProposeRequest): string {
  return JSON.stringify({
    identity: JSON.parse(identityJson(request.identity)) as unknown,
    changes: request.changes.map((change) => ({
      ...(change.section === undefined ? {} : { section: change.section }),
      ...(change.path === undefined ? {} : { path: change.path }),
      ...(change.content === undefined ? {} : { content: change.content }),
      ...(change.set === undefined ? {} : { set: change.set }),
    })),
    ...(request.files === undefined ? {} : { files: request.files }),
  });
}

/** The engine's build calls over one instance of the build module. */
export class WasmBuild implements EngineBuild {
  readonly #raw: () => RawBuildModule;

  constructor(raw: () => RawBuildModule) {
    this.#raw = raw;
  }

  plan(previous: Uint8Array | null, input: PlanInput): BuildPlan {
    const json = call(() =>
      this.#raw().plan(
        previous,
        JSON.stringify({
          tree: input.tree,
          governance: input.governance,
          ...(input.embedder === null || input.embedder === undefined
            ? {}
            : { embedder: JSON.parse(embedderJson(input.embedder)) as unknown }),
        }),
      ),
    );
    const plan = parse(planSchema, json, "a plan");
    return {
      full: plan.full,
      compile: plan.compile.map((entry) => ({
        path: entry.file,
        blob: entry.blob,
        key: entry.key,
        defaults: entry.defaults,
      })),
      reuse: plan.reuse,
      removed: plan.removed,
      files: plan.files,
      refresh: plan.refresh,
    };
  }

  compileKey(input: CompileKeyInput): string {
    return call(() =>
      this.#raw().compile_key(
        JSON.stringify({
          path: input.path,
          bytes_hash: input.bytesHash,
          defaults: JSON.parse(defaultsJson(input.defaults)) as unknown,
          ...(input.kiwiToml === null ? {} : { kiwi_toml: input.kiwiToml }),
        }),
      ),
    );
  }

  compile(
    path: string,
    bytes: Uint8Array,
    defaults: KiwiOwnersDefaults,
    kiwiToml: string | null,
  ): Uint8Array {
    return call(() => this.#raw().compile(path, bytes, defaultsJson(defaults), kiwiToml));
  }

  passages(
    doc: Uint8Array,
    governance: Readonly<Record<string, string>>,
    embedder: EmbedderSpec,
  ): readonly Passage[] {
    const json = call(() =>
      this.#raw().passages(doc, JSON.stringify(governance), embedderJson(embedder)),
    );
    return parse(passagesSchema, json, "passages");
  }

  keptPassages(
    manifest: Uint8Array,
    paths: readonly string[],
    embedder: EmbedderSpec,
    blocks: BlockReader,
  ): readonly Passage[] {
    const json = call(() =>
      this.#raw().kept_passages(manifest, JSON.stringify(paths), embedderJson(embedder), blocks),
    );
    return parse(passagesSchema, json, "kept passages");
  }

  assemble(
    request: AssembleRequest,
    previous: Uint8Array | null,
    docs: readonly Uint8Array[],
    vectors: Uint8Array,
    blocks: BlockReader,
  ): AssembleOutput {
    const json = JSON.stringify({
      source: request.source,
      commit: request.commit,
      as_of: request.asOf,
      full: request.full,
      governance: request.governance,
      files: request.files,
      docs: request.docs,
      removed: request.removed,
      ...(request.recordPrefixes === null ? {} : { record_prefixes: request.recordPrefixes }),
      ...(request.embedder === null || request.embedder === undefined
        ? {}
        : { embedder: JSON.parse(embedderJson(request.embedder)) as unknown }),
      ...(request.maxDeltas === undefined ? {} : { max_deltas: request.maxDeltas }),
    });
    return output(call(() => this.#raw().assemble(json, previous, [...docs], vectors, blocks)));
  }

  backfill(
    manifest: Uint8Array,
    embedder: EmbedderSpec | null,
    vectors: Uint8Array,
    blocks: BlockReader,
  ): AssembleOutput {
    return output(
      call(() => this.#raw().backfill(manifest, embedderJson(embedder), vectors, blocks)),
    );
  }

  merge(manifest: Uint8Array, blocks: BlockReader): AssembleOutput {
    const raw = call(() => this.#raw().merge(manifest, blocks));
    const json = parse(mergeSchema, raw.json, "a merge");
    return {
      segment: raw.segment,
      manifest: raw.manifest,
      segmentId: json.segment_id,
      manifestId: json.manifest_id,
      keyConflicts: [],
      conflictFiles: [],
      mergeDue: false,
      lintAdded: [],
      vectorsMissing: 0,
    };
  }

  manifestInfo(manifest: Uint8Array): ManifestInfo {
    const info = parse(
      manifestInfoSchema,
      call(() => this.#raw().manifest_info(manifest)),
      "a manifest's facts",
    );
    return {
      id: info.id,
      source: info.source,
      commit: info.commit,
      parent: info.parent,
      asOf: info.as_of,
      segments: info.segments,
      governanceFiles: info.governance,
      docs: info.docs,
      files: info.files,
      lint: info.lint,
      vectorsMissing: info.vectors_missing,
      embedder: info.embedder,
    };
  }

  docFacts(doc: Uint8Array): DocFacts {
    const facts = parse(
      docFactsSchema,
      call(() => this.#raw().doc_facts(doc)),
      "a document's facts",
    );
    return {
      path: facts.path,
      docId: facts.doc_id,
      title: facts.title,
      owner: facts.owner,
      declaresAccess: facts.declares_access,
      atoms: facts.atoms,
    };
  }

  policyTests(files: Readonly<Record<string, string>>): readonly PolicyCaseResult[] {
    const json = call(() => this.#raw().policy_tests(JSON.stringify(files)));
    return parse(policyTestsSchema, json, "policy tests").cases;
  }

  proposeTargets(
    manifest: Uint8Array,
    request: ProposeRequest,
    blocks: BlockReader,
  ): readonly ProposeTarget[] {
    const json = call(() =>
      this.#raw().propose_targets(manifest, proposeRequestJson(request), blocks),
    );
    return parse(targetsSchema, json, "a proposal's targets");
  }

  propose(manifest: Uint8Array, request: ProposeRequest, blocks: BlockReader): ProposeOutcome {
    const json = call(() => this.#raw().propose(manifest, proposeRequestJson(request), blocks));
    const outcome = parse(proposeSchema, json, "a proposal");
    if (outcome.status !== "planned") {
      return outcome;
    }
    return {
      status: "planned",
      changes: outcome.changes,
      merge: outcome.merge,
      lint: outcome.lint,
      ownerReview: outcome.owner_review,
      reviewOwners: outcome.review_owners,
      notes: outcome.notes,
      compiled: outcome.compiled,
    };
  }

  claims(
    manifest: Uint8Array | null,
    docs: readonly Uint8Array[],
    blocks: BlockReader,
  ): readonly IdClaim[] {
    const json = call(() => this.#raw().claims(manifest, [...docs], blocks));
    return parse(claimsSchema, json, "claims");
  }

  atomLines(
    manifest: Uint8Array,
    ids: readonly string[],
    blocks: BlockReader,
  ): Readonly<Record<string, number>> {
    const json = call(() => this.#raw().atom_lines(manifest, JSON.stringify(ids), blocks));
    return parse(linesSchema, json, "atom lines");
  }

  /** The governance files' facts, parsed and checked. */
  governanceInfo(files: Readonly<Record<string, string>>): z.infer<typeof governanceSchema> {
    return parse(
      governanceSchema,
      call(() => this.#raw().governance_info(JSON.stringify(files))),
      "governance",
    );
  }

  /** The labels `identity` may read under `files`, without group limits. */
  labelsOf(files: Readonly<Record<string, string>>, identity: EngineIdentity): readonly string[] {
    const json = call(() =>
      this.#raw().governance_view(JSON.stringify(files), identityJson(identity)),
    );
    return parse(labelsSchema, json, "a view").labels;
  }

  revision(): string {
    return call(() => this.#raw().revision());
  }
}

/** The query calls, bound by a deployment that serves queries (`crates/kiwi-wasm`'s query module). */
export interface QuerySide {
  readonly query: EngineQuery;
  view(governance: Governance, identity: EngineIdentity): View;
}

/**
 * The view a deployment uses until its query side is bound: the labels the identity may
 * read without group limits, decided by the governance's policy. A shard never reads it.
 */
function labelView(
  build: WasmBuild,
  files: Readonly<Record<string, string>>,
  governance: Governance,
  identity: EngineIdentity,
): View {
  const labels = [...build.labelsOf(files, identity)].sort();
  return {
    bytes: new TextEncoder().encode(JSON.stringify({ labels })),
    governance: governance.id,
    principal: identity.principal,
    client: identity.client,
    labels,
  };
}

/** Refuses every query call: the deployment binds no query side. */
class UnboundQuery implements EngineQuery {
  #refuse(): never {
    throw new EngineError("this deployment binds no query side");
  }

  statsRequest(): Uint8Array {
    return this.#refuse();
  }

  mergeStats(): Uint8Array {
    return this.#refuse();
  }

  shardRequest(): Uint8Array {
    return this.#refuse();
  }

  fuse(): never {
    return this.#refuse();
  }
}

/**
 * The Kiwi engine over the wasm build module: governance, manifests and builds. The query
 * side (the shard engine's half of a query and the server's fusion) is a {@link QuerySide}
 * the deployment binds; without one, views are label views and query calls are refused.
 */
export class WasmEngine implements KiwiEngine {
  readonly build: WasmBuild;
  readonly query: EngineQuery;
  readonly #module: WebAssembly.Module;
  readonly #querySide: QuerySide | null;
  #raw: RawBuildModule | null = null;
  #revision: string | null = null;
  /** The governance files behind each governance this engine parsed. */
  readonly #files = new WeakMap<Governance, Readonly<Record<string, string>>>();

  constructor(module: WebAssembly.Module, options: { readonly query?: QuerySide } = {}) {
    this.#module = module;
    this.#querySide = options.query ?? null;
    this.build = new WasmBuild(() => {
      this.#raw ??= instantiateBuildModule(this.#module);
      return this.#raw;
    });
    this.query = this.#querySide?.query ?? new UnboundQuery();
  }

  get revision(): string {
    this.#revision ??= this.build.revision();
    return this.#revision;
  }

  manifestSummary(manifest: Uint8Array): ManifestSummary {
    const info = this.build.manifestInfo(manifest);
    return {
      id: info.id,
      source: info.source,
      commit: info.commit,
      parent: info.parent,
      segments: info.segments.map((segment) => segment.id),
      governanceFiles: info.governanceFiles,
      lint: { errors: info.lint.errors, warnings: info.lint.warnings },
    };
  }

  governance(files: Readonly<Record<string, string>>): Governance {
    const info = this.build.governanceInfo(files);
    const governance: Governance = {
      id: info.hash,
      namespace: info.namespace,
      labels: info.labels,
      kiwiToml: info.kiwi_toml,
      directory: {
        principals: info.directory.principals.map((principal) => ({
          id: principal.id,
          kind: principal.kind,
          name: principal.name,
          groups: principal.groups,
          sso: principal.sso,
          github: principal.github,
          emails: principal.emails.map((email) => email.toLowerCase()),
          owner: principal.owner,
        })),
        clients: info.directory.clients,
        defaultClient: info.directory.default_client,
        admins: info.directory.admins,
      },
    };
    this.#files.set(governance, files);
    return governance;
  }

  view(governance: Governance, identity: EngineIdentity): View {
    if (this.#querySide !== null) {
      return this.#querySide.view(governance, identity);
    }
    const files = this.#files.get(governance);
    if (files === undefined) {
      throw new EngineError("the governance was not parsed by this engine");
    }
    return labelView(this.build, files, governance, identity);
  }
}

/** Refuses to open a shard engine: the deployment binds no query module. */
export class UnboundShardEngines implements ShardEngineFactory {
  open(): never {
    throw new PortError("not_found", "this deployment binds no query module");
  }
}
