import {
  PortError,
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
  type QueryAudit,
  type QueryCall,
  type QueryInput,
  type QueryReply,
  type QueryRun,
  type QuerySnapshot,
  type QueryStep,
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
 * - a document's label is its `KIWIOWNERS` default, or its frontmatter `label:`; a view's
 *   classes are the labels it may read.
 *
 * Its queries take one round: every shard of every corpus answers with the atoms it holds
 * that match (ignoring access), and the run keeps the visible ones, by score then id.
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

  view(manifest: Uint8Array, identity: EngineIdentity, judge?: Uint8Array | null): View {
    const governance = this.governance(
      decodeFakeManifest(judge === null || judge === undefined ? manifest : judge).governance,
    );
    const { directory } = governance;
    const principal = directory.principals.find((entry) => entry.id === identity.principal);
    const known = principal === undefined ? [] : ["public", "internal", ...principal.groups];
    const listed = directory.clients.find((client) => client.id === identity.client);
    const clientLabels = listed !== undefined ? listed.labels : directory.defaultClient.labels;
    const classes = [...new Set(known)]
      .filter((label) => clientLabels === null || clientLabels.includes(label))
      .filter((label) => identity.labels === null || identity.labels.includes(label))
      .sort();
    return { classes, principal: identity.principal, client: identity.client };
  }
}

// ---------------------------------------------------------------------------------------
// Queries: a substring match over atoms, scored by occurrences, kept by score then id.
// ---------------------------------------------------------------------------------------

/** What a fake shard is asked (inside the envelope every shard request is). */
interface FakeRequest {
  readonly kind: "kiwi-fake-request";
  readonly tool: QueryInput["tool"];
  readonly args: JsonValue;
}

interface FakeEnvelope {
  readonly manifest: string;
  readonly request: FakeRequest;
}

export interface FakeCandidate {
  readonly atom: FakeAtom;
  readonly score: number;
}

function argsRecord(args: JsonValue): Readonly<Record<string, JsonValue>> {
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? (args as Readonly<Record<string, JsonValue>>)
    : {};
}

function termsOf(args: Readonly<Record<string, JsonValue>>): string[] {
  if (typeof args.literal === "string") {
    return [args.literal.toLowerCase()];
  }
  const queries = Array.isArray(args.queries) ? args.queries : [];
  return queries
    .filter((query): query is string => typeof query === "string")
    .map((query) => query.toLowerCase());
}

/** The id a resource URI names (`kiwi://atom/{id}@{rev}`, the id percent-encoded), and its rev. */
function resourceTarget(uri: string): { id: string; rev: string } | null {
  const rest = uri.startsWith("kiwi://atom/") ? uri.slice("kiwi://atom/".length) : null;
  const at = rest?.lastIndexOf("@") ?? -1;
  if (rest === null || at <= 0) {
    return null;
  }
  try {
    return { id: decodeURIComponent(rest.slice(0, at)), rev: rest.slice(at + 1) };
  } catch {
    return null;
  }
}

/** Scores every atom of `atoms` a request names, ignoring access (the shard's half). */
export function fakeCandidates(request: FakeRequest, atoms: readonly FakeAtom[]): FakeCandidate[] {
  const args = argsRecord(request.args);
  switch (request.tool) {
    case "kiwi_search": {
      const terms = termsOf(args);
      return atoms.flatMap((atom) => {
        const haystack = `${atom.title}\n${atom.text}`.toLowerCase();
        const score = terms.reduce((sum, term) => sum + haystack.split(term).length - 1, 0);
        return score > 0 ? [{ atom, score }] : [];
      });
    }
    case "kiwi_read":
    case "kiwi_trace":
    case "resource": {
      const ids = Array.isArray(args.ids)
        ? args.ids.filter((id): id is string => typeof id === "string")
        : typeof args.id === "string"
          ? [args.id]
          : typeof args.uri === "string"
            ? [resourceTarget(args.uri)?.id ?? ""]
            : [];
      return atoms.filter((atom) => ids.includes(atom.id)).map((atom) => ({ atom, score: 1 }));
    }
    case "kiwi_map": {
      const scope = typeof args.scope === "string" ? args.scope : "";
      return atoms
        .filter((atom) => atom.path.startsWith(scope) || atom.id === scope)
        .map((atom) => ({ atom, score: 1 }));
    }
  }
}

/** A decoded fake manifest. */
class FakeSnapshot implements QuerySnapshot {
  readonly id: string;
  readonly commit: string;
  readonly embedder = null;
  readonly segments: readonly string[];
  readonly manifest: FakeManifest;

  constructor(bytes: Uint8Array) {
    this.manifest = decodeFakeManifest(bytes);
    this.segments = this.manifest.segments;
    this.id = fakeContentId(bytes);
    this.commit = this.manifest.commit;
  }

  close(): void {}
}

class FakeQuery implements EngineQuery {
  snapshot(manifest: Uint8Array): QuerySnapshot {
    return new FakeSnapshot(manifest);
  }

  pluginClasses(): readonly string[] {
    return [];
  }

  run(input: QueryInput): QueryRun {
    return new FakeQueryRun(input);
  }

  openShard(): never {
    throw new EngineError("the fake engine opens no shard outside a shard actor");
  }
}

/** A fake run: one round to every shard, then the answer. */
class FakeQueryRun implements QueryRun {
  readonly #input: QueryInput;
  readonly #snapshots: (FakeSnapshot | null)[];
  #calls: QueryCall[] | null = null;
  #replies: readonly QueryReply[] | null = null;

  constructor(input: QueryInput) {
    if (!["kiwi_map", "kiwi_search", "kiwi_read", "kiwi_trace", "resource"].includes(input.tool)) {
      throw new EngineError(`unknown tool \`${input.tool}\``);
    }
    this.#input = input;
    this.#snapshots = input.corpora.map(() => null);
  }

  setSnapshot(index: number, snapshot: QuerySnapshot): void {
    if (!(snapshot instanceof FakeSnapshot) || index >= this.#snapshots.length) {
      throw new EngineError(`no corpus ${index} for this snapshot`);
    }
    this.#snapshots[index] = snapshot;
  }

  setPinned(): void {
    throw new EngineError("the fake engine pins no snapshot");
  }

  reply(replies: readonly QueryReply[]): void {
    if (this.#calls === null || this.#replies !== null || replies.length !== this.#calls.length) {
      throw new EngineError("the replies do not number the round's calls");
    }
    this.#replies = replies;
  }

  close(): void {}

  step(): QueryStep {
    const snapshots = this.#snapshots.map((snapshot, index) => {
      if (snapshot === null) {
        throw new EngineError(`corpus ${index} has no snapshot`);
      }
      return snapshot;
    });
    const input = this.#input;
    const args = argsRecord(input.request);
    if (input.tool === "kiwi_search" && termsOf(args).length === 0) {
      return { kind: "invalid", message: "give either `queries` or `literal`" };
    }
    if (input.tool === "resource") {
      const target = resourceTarget(typeof args.uri === "string" ? args.uri : "");
      if (target === null || target.rev.length < 7) {
        return { kind: "invalid", message: "expected kiwi://atom/{id}@{rev}" };
      }
      if (!snapshots.some((snapshot) => snapshot.commit.startsWith(target.rev))) {
        return { kind: "invalid", message: `snapshot \`${target.rev}\` is not available` };
      }
    }
    if (this.#calls === null) {
      const request: FakeRequest = {
        kind: "kiwi-fake-request",
        tool: input.tool,
        args: input.request,
      };
      this.#calls = input.corpora.flatMap((corpus, index) =>
        corpus.layout.map((_, shard): QueryCall => ({
          target: { to: "shard", corpus: index, shard },
          op: "fake",
          request: JSON.stringify({ manifest: snapshots[index]?.id, request }),
        })),
      );
      return { kind: "calls", calls: this.#calls };
    }
    const replies = this.#replies;
    if (replies === null) {
      throw new EngineError("the round has no replies");
    }
    const found: { corpus: number; candidate: FakeCandidate }[] = [];
    for (const [index, reply] of replies.entries()) {
      if (!(reply instanceof Uint8Array)) {
        if (reply.error.startsWith("stale_manifest")) {
          return { kind: "stale", message: reply.error };
        }
        throw new EngineError(`a shard failed: ${reply.error}`);
      }
      const corpus = this.#calls[index]?.target;
      const answer = decodeJson<{ candidates: FakeCandidate[] }>(reply, "kiwi-fake-answer");
      for (const candidate of answer.candidates) {
        found.push({ corpus: corpus?.to === "shard" ? corpus.corpus : 0, candidate });
      }
    }
    return this.#answer(snapshots, found);
  }

  #answer(
    snapshots: readonly FakeSnapshot[],
    found: readonly { corpus: number; candidate: FakeCandidate }[],
  ): QueryStep {
    const input = this.#input;
    const federated = input.corpora.length > 1;
    const namespaces = input.corpora.map(
      (corpus, index) =>
        corpus.namespace ??
        namespaceOf(snapshots[index]?.manifest.governance[".kiwi/kiwi.toml"] ?? ""),
    );
    const qualify = (corpus: number, id: string): string =>
      federated ? `${namespaces[corpus] ?? ""}:${id}` : id;
    const visible = found.filter(({ corpus, candidate }) =>
      (input.corpora[corpus]?.view ?? []).includes(candidate.atom.label),
    );
    const ranked = [...visible].sort(
      (a, b) =>
        b.candidate.score - a.candidate.score ||
        compare(qualify(a.corpus, a.candidate.atom.id), qualify(b.corpus, b.candidate.atom.id)),
    );
    const args = argsRecord(input.request);
    const limit = typeof args.limit === "number" ? args.limit : 10;
    const kept = ranked.slice(0, limit);
    const reads = input.tool === "kiwi_read" || input.tool === "resource";
    if (input.tool === "resource" && kept.length === 0) {
      return { kind: "invalid", message: `no atom \`${resourceTarget(String(args.uri))?.id}\`` };
    }
    const items = kept.map(({ corpus, candidate }) =>
      reads
        ? {
            id: qualify(corpus, candidate.atom.id),
            title: candidate.atom.title,
            text: candidate.atom.text,
          }
        : {
            id: qualify(corpus, candidate.atom.id),
            title: candidate.atom.title,
            score: candidate.score,
          },
    );
    const used = items.reduce((sum, item) => sum + Math.ceil(JSON.stringify(item).length / 4), 0);
    const key =
      input.tool === "resource"
        ? "atom"
        : reads
          ? "atoms"
          : typeof args.literal === "string"
            ? "matches"
            : "results";
    const answer =
      input.tool === "resource"
        ? { uri: String(args.uri), text: (items[0] as { text?: string } | undefined)?.text ?? "" }
        : {
            snapshot: snapshots.map((snapshot) => snapshot.commit).join("+"),
            [key]: items,
            omitted: ranked.length - kept.length,
            budget: { limit: 1000, used },
          };
    const audit: QueryAudit[] = input.corpora.map((_, corpus) => ({
      namespace: namespaces[corpus] ?? "",
      sections: kept.filter((k) => k.corpus === corpus).map((k) => k.candidate.atom.id),
      blocked:
        found.filter((f) => f.corpus === corpus).length -
        visible.filter((v) => v.corpus === corpus).length,
      degraded: false,
    }));
    return { kind: "done", answer: JSON.stringify(answer), cursor: null, audit };
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The content id a manifest's blob key ends in. */
function manifestIdOf(key: string): string {
  return /([0-9a-f]{64})$/.exec(key)?.[1] ?? key;
}

/** Shards of the fake engine: segments are JSON atom lists, read through the BlockSource. */
export class FakeShardEngineFactory implements ShardEngineFactory {
  open(context: ShardEngineContext): ShardEngine {
    const manifest = manifestIdOf(context.manifest);
    return {
      query(op: string, request: Uint8Array): Uint8Array {
        let envelope: FakeEnvelope;
        try {
          envelope = JSON.parse(fromUtf8(request)) as FakeEnvelope;
        } catch {
          throw new PortError("invalid_argument", "not a fake request");
        }
        if (op !== "fake" || envelope.request.kind !== "kiwi-fake-request") {
          throw new PortError("invalid_argument", `not a fake operation: ${op}`);
        }
        if (envelope.manifest !== manifest) {
          throw new PortError(
            "stale_manifest",
            `this shard serves manifest ${manifest}, not ${envelope.manifest}`,
          );
        }
        const atoms = context.segments.flatMap((segment) => {
          const size = context.blocks.size(segment);
          return decodeJson<FakeSegment>(context.blocks.read(segment, 0, size), "kiwi-fake-segment")
            .atoms;
        });
        return encodeJson({
          kind: "kiwi-fake-answer",
          candidates: fakeCandidates(envelope.request, atoms),
        });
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
