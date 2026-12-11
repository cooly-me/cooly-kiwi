import {
  blake3Hex,
  fromUtf8,
  sha256Hex,
  utf8,
  type JsonValue,
  type ShardEngine,
  type ShardEngineContext,
  type ShardEngineFactory,
} from "@kiwi/ports";
import { parse as parseYaml } from "yaml";
import {
  EngineError,
  type AnswerFacts,
  type AssembleOutput,
  type AssembleRequest,
  type BuildPlan,
  type ClientGrant,
  type CompileKeyInput,
  type Directory,
  type DocFacts,
  type EmbedderSpec,
  type DirectoryPrincipal,
  type EngineBuild,
  type EngineIdentity,
  type EngineQuery,
  type IdClaim,
  type FusedAnswer,
  type Governance,
  type KiwiEngine,
  type KiwiOwnersDefaults,
  type ManifestInfo,
  type ManifestSummary,
  type Passage,
  type PlanInput,
  type PolicyCaseResult,
  type ProposeOutcome,
  type ProposeRequest,
  type ProposeTarget,
  type QueryOp,
  type SnapshotSource,
  type View,
} from "../index.js";

/**
 * A deterministic, in-memory stand-in for the engine, for tests of the server, the
 * orchestration and the adapters. Its byte formats are JSON and it implements a policy
 * small enough to reason about in a test:
 *
 * - a principal listed in `principals.yaml` reads `public` and `internal`, and every label
 *   named like one of its groups; anyone else reads nothing;
 * - a client's grant (`clients`, or `default_client` for one not listed) and the label
 *   scopes narrow that;
 * - a document's label is its `KIWIOWNERS` default, or its frontmatter `label:`.
 *
 * The fake is never used by a deployment: production composes the wasm binding.
 */

export const FAKE_REVISION = "fake-1";

/** One atom of a fake document. */
export interface FakeAtom {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly text: string;
  readonly label: string;
}

interface FakeDoc {
  readonly kind: "kiwi-fake-doc";
  readonly path: string;
  readonly atoms: readonly FakeAtom[];
}

interface FakeSegment {
  readonly kind: "kiwi-fake-segment";
  readonly atoms: readonly FakeAtom[];
}

/** The fake manifest: governance, the file table and every live atom, inline. */
export interface FakeManifest {
  readonly kind: "kiwi-fake-manifest";
  readonly source: SnapshotSource;
  readonly commit: string;
  readonly parent: string | null;
  readonly governance: Readonly<Record<string, string>>;
  /** `[path, blob id, compile key]` of every document. */
  readonly files: readonly (readonly [string, string, string])[];
  readonly segments: readonly string[];
  readonly atoms: readonly FakeAtom[];
}

const GOVERNANCE_PATHS = Object.freeze([
  ".kiwi/kiwi.toml",
  ".kiwi/principals.yaml",
  ".kiwi/policy.cedar",
  "KIWIOWNERS",
]);

function encodeJson(value: unknown): Uint8Array {
  return utf8(JSON.stringify(value));
}

function decodeJson<T>(bytes: Uint8Array, kind: string): T {
  let value: unknown;
  try {
    value = JSON.parse(fromUtf8(bytes));
  } catch {
    throw new EngineError(`not a fake ${kind}`);
  }
  if (typeof value !== "object" || value === null || (value as { kind?: unknown }).kind !== kind) {
    throw new EngineError(`not a fake ${kind}`);
  }
  return value as T;
}

/** The bytes of a fake manifest (to put in a blob store as a published snapshot). */
export function encodeFakeManifest(manifest: Omit<FakeManifest, "kind">): Uint8Array {
  return encodeJson({ kind: "kiwi-fake-manifest", ...manifest });
}

export function decodeFakeManifest(bytes: Uint8Array): FakeManifest {
  return decodeJson<FakeManifest>(bytes, "kiwi-fake-manifest");
}

/** A manifest's or segment's content id: BLAKE3, as the engine's. */
export function fakeContentId(bytes: Uint8Array): string {
  return blake3Hex(bytes);
}

// ---------------------------------------------------------------------------------------
// Governance.
// ---------------------------------------------------------------------------------------

function stringList(value: unknown, what: string): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new EngineError(`principals.yaml: ${what} is a list of strings`);
  }
  return value as string[];
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new EngineError(`principals.yaml: ${what} is a mapping`);
  }
  return value as Record<string, unknown>;
}

function parseDirectory(text: string): Directory {
  const root = text.trim() === "" ? {} : record(parseYaml(text) as unknown, "the file");
  const principals: DirectoryPrincipal[] = [];
  for (const raw of (root.principals as unknown[] | undefined) ?? []) {
    const entry = record(raw, "a principal");
    if (typeof entry.id !== "string" || entry.id === "") {
      throw new EngineError("principals.yaml: a principal needs an id");
    }
    const kind = entry.kind === "agent" ? "agent" : "person";
    principals.push({
      id: entry.id,
      kind,
      name: typeof entry.name === "string" ? entry.name : null,
      groups: stringList(entry.groups, "groups"),
      sso: entry.sso === true,
      github: typeof entry.github === "number" ? entry.github : null,
      emails: stringList(entry.emails, "emails").map((email) => email.toLowerCase()),
      owner: typeof entry.owner === "string" ? entry.owner : null,
    });
  }
  const clients: ClientGrant[] = [];
  for (const raw of (root.clients as unknown[] | undefined) ?? []) {
    const entry = record(raw, "a client");
    if (typeof entry.id !== "string" || entry.id === "") {
      throw new EngineError("principals.yaml: a client needs an id");
    }
    clients.push({
      id: entry.id,
      labels: entry.labels === undefined ? null : stringList(entry.labels, "labels"),
      admin: entry.admin === true,
    });
  }
  const grant = (value: unknown, what: string): { labels: string[] } => ({
    labels: value === undefined ? [] : stringList(record(value, what).labels, `${what} labels`),
  });
  for (const key of Object.keys(root)) {
    if (!["principals", "clients", "default_client", "admins"].includes(key)) {
      throw new EngineError(`principals.yaml: unknown key ${key}`);
    }
  }
  return {
    principals,
    clients,
    defaultClient: grant(root.default_client, "default_client"),
    admins: stringList(root.admins, "admins"),
  };
}

function namespaceOf(kiwiToml: string): string {
  const match = /^\s*namespace\s*=\s*"([^"]*)"/m.exec(kiwiToml);
  return match?.[1] ?? "default";
}

function labelsOf(kiwiOwners: string): string[] {
  const labels = new Set<string>();
  for (const match of kiwiOwners.matchAll(/label=([A-Za-z0-9_-]+)/g)) {
    if (match[1] !== undefined) {
      labels.add(match[1]);
    }
  }
  return [...labels].sort();
}

/** The `KIWIOWNERS` defaults of a path: the last matching `<prefix> label=<l>` line wins. */
function defaultsOf(kiwiOwners: string, path: string): KiwiOwnersDefaults {
  let label = "unlabeled";
  for (const line of kiwiOwners.split("\n")) {
    const [pattern, ...declarations] = line.trim().split(/\s+/);
    if (pattern === undefined || pattern === "" || pattern.startsWith("#")) {
      continue;
    }
    const matches = pattern === "*" || path.startsWith(pattern.replace(/^\//, ""));
    const declared = declarations.find((part) => part.startsWith("label="));
    if (matches && declared !== undefined) {
      label = declared.slice("label=".length);
    }
  }
  return { label, groups: [], owner: null };
}

// ---------------------------------------------------------------------------------------
// The engine.
// ---------------------------------------------------------------------------------------

export class FakeEngine implements KiwiEngine {
  readonly revision = FAKE_REVISION;
  readonly query: EngineQuery = new FakeQuery();
  readonly build: EngineBuild = new FakeBuild();

  manifestSummary(manifest: Uint8Array): ManifestSummary {
    const decoded = decodeFakeManifest(manifest);
    return {
      id: fakeContentId(manifest),
      source: decoded.source,
      commit: decoded.commit,
      parent: decoded.parent,
      segments: decoded.segments,
      governanceFiles: decoded.governance,
      lint: { errors: 0, warnings: 0 },
    };
  }

  governance(files: Readonly<Record<string, string>>): Governance {
    for (const path of Object.keys(files)) {
      if (!GOVERNANCE_PATHS.includes(path)) {
        throw new EngineError(`${path} is not a governance file`);
      }
    }
    const kiwiToml = files[".kiwi/kiwi.toml"] ?? "";
    const ordered = GOVERNANCE_PATHS.map((path) => [path, files[path] ?? ""]);
    return {
      id: sha256Hex(JSON.stringify(ordered)),
      namespace: namespaceOf(kiwiToml),
      directory: parseDirectory(files[".kiwi/principals.yaml"] ?? ""),
      labels: labelsOf(files.KIWIOWNERS ?? ""),
      kiwiToml,
    };
  }

  view(governance: Governance, identity: EngineIdentity): View {
    const { directory } = governance;
    const principal = directory.principals.find((entry) => entry.id === identity.principal);
    const known = principal === undefined ? [] : ["public", "internal", ...principal.groups];
    const listed = directory.clients.find((client) => client.id === identity.client);
    const clientLabels = listed !== undefined ? listed.labels : directory.defaultClient.labels;
    const labels = [...new Set(known)]
      .filter((label) => clientLabels === null || clientLabels.includes(label))
      .filter((label) => identity.labels === null || identity.labels.includes(label))
      .sort();
    return {
      bytes: encodeJson({ kind: "kiwi-fake-view", labels }),
      governance: governance.id,
      principal: identity.principal,
      client: identity.client,
      labels,
    };
  }
}

/** The labels a fake view's bytes allow. */
export function fakeViewLabels(bytes: Uint8Array): readonly string[] {
  return decodeJson<{ labels: string[] }>(bytes, "kiwi-fake-view").labels;
}

// ---------------------------------------------------------------------------------------
// Queries: a substring match over atoms, scored by occurrences, fused by score then id.
// ---------------------------------------------------------------------------------------

interface FakeRequest {
  readonly kind: "kiwi-fake-request";
  readonly op: QueryOp;
  readonly labels: readonly string[];
  readonly args: JsonValue;
}

interface FakeCandidate {
  readonly atom: FakeAtom;
  readonly score: number;
}

function argsRecord(args: JsonValue): Readonly<Record<string, JsonValue>> {
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? (args as Readonly<Record<string, JsonValue>>)
    : {};
}

function termsOf(op: QueryOp, args: JsonValue): string[] {
  const record = argsRecord(args);
  if (op === "literal" && typeof record.literal === "string") {
    return [record.literal.toLowerCase()];
  }
  const queries = Array.isArray(record.queries) ? record.queries : [];
  return queries
    .filter((query): query is string => typeof query === "string")
    .map((query) => query.toLowerCase());
}

/** Scores every atom of `atoms` the request names, ignoring access (the shard's half). */
export function fakeCandidates(request: FakeRequest, atoms: readonly FakeAtom[]): FakeCandidate[] {
  const args = argsRecord(request.args);
  switch (request.op) {
    case "search":
    case "literal": {
      const terms = termsOf(request.op, request.args);
      return atoms.flatMap((atom) => {
        const haystack = `${atom.title}\n${atom.text}`.toLowerCase();
        const score = terms.reduce((sum, term) => sum + haystack.split(term).length - 1, 0);
        return score > 0 ? [{ atom, score }] : [];
      });
    }
    case "read":
    case "trace":
    case "resource": {
      const ids = Array.isArray(args.ids)
        ? args.ids.filter((id): id is string => typeof id === "string")
        : typeof args.id === "string"
          ? [args.id]
          : [];
      return atoms.filter((atom) => ids.includes(atom.id)).map((atom) => ({ atom, score: 1 }));
    }
    case "map": {
      const scope = typeof args.scope === "string" ? args.scope : "";
      return atoms
        .filter((atom) => atom.path.startsWith(scope) || atom.id === scope)
        .map((atom) => ({ atom, score: 1 }));
    }
  }
}

class FakeQuery implements EngineQuery {
  statsRequest(view: View, op: QueryOp, args: JsonValue): Uint8Array {
    return this.shardRequest(view, op, args);
  }

  mergeStats(parts: readonly Uint8Array[]): Uint8Array {
    const total = parts.reduce(
      (sum, part) => sum + decodeJson<{ count: number }>(part, "kiwi-fake-stats").count,
      0,
    );
    return encodeJson({ kind: "kiwi-fake-stats", count: total });
  }

  shardRequest(view: View, op: QueryOp, args: JsonValue): Uint8Array {
    const request: FakeRequest = {
      kind: "kiwi-fake-request",
      op,
      labels: fakeViewLabels(view.bytes),
      args,
    };
    return encodeJson(request);
  }

  fuse(view: View, op: QueryOp, args: JsonValue, parts: readonly Uint8Array[]): FusedAnswer {
    const labels = fakeViewLabels(view.bytes);
    const all = parts.flatMap(
      (part) => decodeJson<{ candidates: FakeCandidate[] }>(part, "kiwi-fake-answer").candidates,
    );
    return fuseCandidates(labels, op, args, all);
  }
}

/** The fake's fusion: visible candidates by score then id, cut to `limit` (default 10). */
export function fuseCandidates(
  labels: readonly string[],
  op: QueryOp,
  args: JsonValue,
  candidates: readonly FakeCandidate[],
): FusedAnswer {
  const visible = candidates.filter((candidate) => labels.includes(candidate.atom.label));
  const ranked = [...visible].sort(
    (a, b) => b.score - a.score || (a.atom.id < b.atom.id ? -1 : a.atom.id > b.atom.id ? 1 : 0),
  );
  const limitArg = argsRecord(args).limit;
  const limit = typeof limitArg === "number" ? limitArg : 10;
  const kept = ranked.slice(0, limit);
  const items = kept.map((candidate) =>
    op === "read" || op === "resource"
      ? { id: candidate.atom.id, title: candidate.atom.title, text: candidate.atom.text }
      : { id: candidate.atom.id, title: candidate.atom.title, score: candidate.score },
  );
  const tokens = items.reduce((sum, item) => sum + Math.ceil(JSON.stringify(item).length / 4), 0);
  const facts: AnswerFacts = {
    ids: kept.map((candidate) => candidate.atom.id),
    docs: [...new Set(kept.map((candidate) => candidate.atom.path.replace(/\.md$/, "")))],
    results: kept.length,
    blocked: candidates.length - visible.length,
    degraded: false,
    budget: null,
    tokens,
  };
  const key =
    op === "read" || op === "resource" ? "atoms" : op === "literal" ? "matches" : "results";
  return { answer: { [key]: items, omitted: ranked.length - kept.length }, facts };
}

/** Shards of the fake engine: segments are JSON atom lists, read through the BlockSource. */
export class FakeShardEngineFactory implements ShardEngineFactory {
  open(context: ShardEngineContext): ShardEngine {
    return {
      query(op: string, request: Uint8Array): Uint8Array {
        const parsed = decodeJson<FakeRequest>(request, "kiwi-fake-request");
        const atoms = context.segments.flatMap((segment) => {
          const size = context.blocks.size(segment);
          return decodeJson<FakeSegment>(context.blocks.read(segment, 0, size), "kiwi-fake-segment")
            .atoms;
        });
        const candidates = fakeCandidates(parsed, atoms);
        return op === "stats"
          ? encodeJson({ kind: "kiwi-fake-stats", count: candidates.length })
          : encodeJson({ kind: "kiwi-fake-answer", candidates });
      },
      close(): void {},
    };
  }
}

// ---------------------------------------------------------------------------------------
// Builds: documents are Markdown whose first `# ` line is the title; one atom per document.
// ---------------------------------------------------------------------------------------

function compileKeyOf(input: CompileKeyInput): string {
  return sha256Hex(
    JSON.stringify([FAKE_REVISION, input.path, input.bytesHash, input.defaults, input.kiwiToml]),
  );
}

class FakeBuild implements EngineBuild {
  plan(previous: Uint8Array | null, input: PlanInput): BuildPlan {
    const before = new Map(
      (previous === null ? [] : decodeFakeManifest(previous).files).map(
        ([path, blob]) => [path, blob] as const,
      ),
    );
    const kiwiOwners = input.governance.KIWIOWNERS ?? "";
    const kiwiToml = input.governance[".kiwi/kiwi.toml"] ?? null;
    const documents = input.tree.filter(([path]) => path.endsWith(".md"));
    const compile = documents
      .filter(([path, blob]) => before.get(path) !== blob)
      .map(([path, blob]) => {
        const defaults = defaultsOf(kiwiOwners, path);
        return {
          path,
          blob,
          defaults,
          key: compileKeyOf({ path, bytesHash: blob, defaults, kiwiToml }),
        };
      });
    const paths = new Set(documents.map(([path]) => path));
    return {
      full: previous === null,
      compile,
      reuse: documents.length - compile.length,
      removed: [...before.keys()].filter((path) => !paths.has(path)).sort(),
      files: input.tree.filter(([path]) => GOVERNANCE_PATHS.includes(path)),
      refresh: [],
    };
  }

  compileKey(input: CompileKeyInput): string {
    return compileKeyOf(input);
  }

  compile(path: string, bytes: Uint8Array, defaults: KiwiOwnersDefaults): Uint8Array {
    const text = fromUtf8(bytes);
    const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? path;
    const label = /^label:\s*(\S+)\s*$/m.exec(text)?.[1] ?? defaults.label;
    const doc: FakeDoc = {
      kind: "kiwi-fake-doc",
      path,
      atoms: [{ id: path.replace(/\.md$/, ""), path, title, text, label }],
    };
    return encodeJson(doc);
  }

  passages(
    doc: Uint8Array,
    _governance: Readonly<Record<string, string>>,
    embedder: EmbedderSpec,
  ): readonly Passage[] {
    return decodeJson<FakeDoc>(doc, "kiwi-fake-doc").atoms.map((atom) => ({
      atom: atom.id,
      hash: sha256Hex(`${embedder.model}/${embedder.dims}/${atom.text}`),
      text: atom.text,
    }));
  }

  keptPassages(): readonly Passage[] {
    return [];
  }

  backfill(manifest: Uint8Array): AssembleOutput {
    return {
      segment: null,
      manifest,
      segmentId: null,
      manifestId: fakeContentId(manifest),
      keyConflicts: [],
      conflictFiles: [],
      mergeDue: false,
      lintAdded: [],
      vectorsMissing: 0,
    };
  }

  manifestInfo(manifest: Uint8Array): ManifestInfo {
    const decoded = decodeFakeManifest(manifest);
    return {
      id: fakeContentId(manifest),
      source: decoded.source,
      commit: decoded.commit,
      parent: decoded.parent,
      asOf: "2026-12-12",
      segments: decoded.segments.map((id) => ({ id, bytes: 0, tier: "delta" as const })),
      governanceFiles: decoded.governance,
      docs: decoded.files.map(([path, blob, key]) => [path, blob, key] as const),
      files: [],
      lint: { errors: 0, warnings: 0, findings: [] },
      vectorsMissing: 0,
      embedder: null,
    };
  }

  docFacts(doc: Uint8Array): DocFacts {
    const decoded = decodeJson<FakeDoc>(doc, "kiwi-fake-doc");
    const root = decoded.atoms[0];
    return {
      path: decoded.path.replace(/\.md$/, ""),
      docId: null,
      title: root?.title ?? decoded.path,
      owner: null,
      declaresAccess: /^access:/m.test(root?.text ?? ""),
      atoms: decoded.atoms.length,
    };
  }

  policyTests(): readonly PolicyCaseResult[] {
    return [];
  }

  proposeTargets(manifest: Uint8Array, request: ProposeRequest): readonly ProposeTarget[] {
    const files = new Map(decodeFakeManifest(manifest).files.map(([path, blob]) => [path, blob]));
    return request.changes.flatMap((change) => {
      const blob = change.path === undefined ? undefined : files.get(change.path);
      return change.path === undefined || blob === undefined ? [] : [{ file: change.path, blob }];
    });
  }

  /** Ids are the documents' atom ids; an earlier claim, or a live atom elsewhere, wins. */
  claims(manifest: Uint8Array | null, docs: readonly Uint8Array[]): readonly IdClaim[] {
    const decoded = docs.map((doc) => decodeJson<FakeDoc>(doc, "kiwi-fake-doc"));
    const replaced = new Set(decoded.map((doc) => doc.path));
    const taken = new Map<string, string>(
      (manifest === null ? [] : decodeFakeManifest(manifest).atoms)
        .filter((atom) => !replaced.has(atom.path))
        .map((atom) => [atom.id.toLowerCase(), atom.id]),
    );
    const out: IdClaim[] = [];
    decoded.forEach((doc, index) => {
      const clash = doc.atoms.find((atom) => taken.has(atom.id.toLowerCase()));
      if (clash !== undefined) {
        out.push({
          doc: index,
          key: clash.id.toLowerCase(),
          holder: taken.get(clash.id.toLowerCase()) ?? "",
        });
        return;
      }
      for (const atom of doc.atoms) {
        taken.set(atom.id.toLowerCase(), atom.id);
      }
    });
    return out;
  }

  atomLines(manifest: Uint8Array, ids: readonly string[]): Readonly<Record<string, number>> {
    const known = new Set(decodeFakeManifest(manifest).atoms.map((atom) => atom.id));
    return Object.fromEntries(ids.filter((id) => known.has(id)).map((id) => [id, 1]));
  }

  /** The fake plans whole-file writes and deletes only, always for review. */
  propose(manifest: Uint8Array, request: ProposeRequest): ProposeOutcome {
    const known = new Set(decodeFakeManifest(manifest).files.map(([path]) => path));
    const changes: { path: string; content: string | null }[] = [];
    for (const change of request.changes) {
      if (change.path === undefined || change.set !== undefined) {
        return { status: "refused", message: "the fake engine plans whole-file changes only" };
      }
      if (change.content === undefined && !known.has(change.path)) {
        return { status: "refused", message: `${change.path} is not found` };
      }
      changes.push({ path: change.path, content: change.content ?? null });
    }
    return {
      status: "planned",
      changes,
      merge: "review",
      lint: [],
      ownerReview: false,
      reviewOwners: [],
      notes: [],
      compiled: changes.filter((change) => change.content !== null).length,
    };
  }

  assemble(
    request: AssembleRequest,
    previous: Uint8Array | null,
    docs: readonly Uint8Array[],
  ): AssembleOutput {
    if (request.docs.length !== docs.length) {
      throw new EngineError(`${request.docs.length} document refs for ${docs.length} documents`);
    }
    const prior = previous === null ? null : decodeFakeManifest(previous);
    const compiled = docs.map((bytes) => decodeJson<FakeDoc>(bytes, "kiwi-fake-doc"));
    const changed = new Set([...compiled.map((doc) => doc.path), ...request.removed]);
    const kept = (prior?.atoms ?? []).filter((atom) => !changed.has(atom.path));
    const added = compiled.flatMap((doc) => doc.atoms);
    const atoms = [...kept, ...added].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    const ids = atoms.map((atom) => atom.id);
    const keyConflicts = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
    const segment =
      added.length === 0 ? null : encodeJson({ kind: "kiwi-fake-segment", atoms: added });
    const segmentId = segment === null ? null : fakeContentId(segment);
    if (keyConflicts.length > 0) {
      return {
        segment,
        manifest: null,
        segmentId,
        manifestId: null,
        keyConflicts,
        conflictFiles: [
          ...new Set(atoms.filter((atom) => keyConflicts.includes(atom.id)).map((a) => a.path)),
        ],
        mergeDue: false,
        lintAdded: [],
        vectorsMissing: 0,
      };
    }
    const files = new Map((prior?.files ?? []).map((file) => [file[0], file] as const));
    for (const path of request.removed) {
      files.delete(path);
    }
    compiled.forEach((doc, index) => {
      const ref = request.docs[index];
      if (ref !== undefined) {
        files.set(doc.path, [doc.path, ref.blob, ref.key]);
      }
    });
    const segments = [
      ...(request.full ? [] : (prior?.segments ?? [])),
      ...(segmentId === null ? [] : [segmentId]),
    ];
    const manifest = encodeFakeManifest({
      source: request.source,
      commit: request.commit,
      parent: prior?.commit ?? null,
      governance: request.governance,
      files: [...files.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      segments,
      atoms,
    });
    return {
      segment,
      manifest,
      segmentId,
      manifestId: fakeContentId(manifest),
      keyConflicts: [],
      conflictFiles: [],
      mergeDue: segments.length > 8,
      lintAdded: [],
      vectorsMissing: 0,
    };
  }

  merge(manifest: Uint8Array): AssembleOutput {
    const decoded = decodeFakeManifest(manifest);
    const segment = encodeJson({ kind: "kiwi-fake-segment", atoms: decoded.atoms });
    const segmentId = fakeContentId(segment);
    const merged = encodeFakeManifest({ ...decoded, segments: [segmentId] });
    return {
      segment,
      manifest: merged,
      segmentId,
      manifestId: fakeContentId(merged),
      keyConflicts: [],
      conflictFiles: [],
      mergeDue: false,
      lintAdded: [],
      vectorsMissing: 0,
    };
  }
}
