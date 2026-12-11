//! A corpus and a build store held in memory, for the engine's tests.

#![allow(dead_code, clippy::unwrap_used)]

use std::collections::BTreeMap;

use kiwi_core::manifest::{Manifest, MergePolicy, SourceKind};
use kiwi_engine::{
    Built, Commit, EmbedderSpec, EngineError, Logical, MemoryBlocks, MemoryCache, NoVectors, TreeEntry,
    VectorSource, build, logical,
};

/// Files of one commit, by path.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Repo {
    pub files: BTreeMap<String, String>,
}

impl Repo {
    pub fn set(&mut self, path: &str, text: impl Into<String>) {
        self.files.insert(path.to_owned(), text.into());
    }

    pub fn remove(&mut self, path: &str) {
        self.files.remove(path);
    }

    pub fn tree(&self) -> Vec<TreeEntry> {
        self.files
            .iter()
            .map(|(path, text)| TreeEntry {
                path: path.clone(),
                blob: blake3::hash(text.as_bytes()).to_hex().to_string(),
            })
            .collect()
    }
}

/// The embedder of the tests: the principal `plugin:embed`, over the network.
pub fn embedder(model: &str) -> EmbedderSpec {
    EmbedderSpec {
        name: "embed".into(),
        model: model.into(),
        dims: 256,
        network: true,
    }
}

/// Vectors computed from the passage hash itself, so every build supplies the same.
pub struct HashVectors;

impl VectorSource for HashVectors {
    fn vector(&self, passage_hash: &[u8; 32]) -> Option<&[f32]> {
        // A static table indexed by the hash's first byte keeps the borrow simple.
        static TABLE: std::sync::OnceLock<Vec<Vec<f32>>> = std::sync::OnceLock::new();
        let table = TABLE.get_or_init(|| {
            (0..256u32)
                .map(|seed| {
                    (0..256u32)
                        .map(|i| ((seed * 31 + i * 17) % 23) as f32 - 11.0)
                        .collect()
                })
                .collect()
        });
        Some(table[passage_hash[0] as usize].as_slice())
    }
}

/// A store: the segments, the compile cache and the served manifest.
pub struct Store {
    pub blocks: MemoryBlocks,
    pub cache: MemoryCache,
    pub manifest: Option<Manifest>,
    pub policy: MergePolicy,
    /// The corpus's embedder.
    pub embedder: Option<EmbedderSpec>,
    /// Whether the embedder answers during the next builds.
    pub available: bool,
}

impl Store {
    pub fn new(policy: MergePolicy) -> Self {
        Self {
            blocks: MemoryBlocks::new(),
            cache: MemoryCache::new(),
            manifest: None,
            policy,
            embedder: Some(embedder("m1")),
            available: true,
        }
    }

    /// Builds `repo` as commit `commit` on top of the served manifest; on success the
    /// result is served.
    pub fn build(&mut self, repo: &Repo, commit: &str, as_of: &str) -> Result<Built, EngineError> {
        let fetch = |path: &str| -> Result<Vec<u8>, EngineError> {
            Ok(repo
                .files
                .get(path)
                .map(|t| t.as_bytes().to_vec())
                .unwrap_or_default())
        };
        let built = build(
            self.manifest.as_ref(),
            &self.blocks,
            &self.cache,
            Commit {
                source: SourceKind::Git,
                commit: commit.to_owned(),
                as_of: as_of.to_owned(),
                tree: repo.tree(),
                fetch: &fetch,
                records: None,
                embedder: self.embedder.clone(),
            },
            if self.available { &HashVectors } else { &NoVectors },
            self.policy,
        )?;
        for (_, bytes) in &built.segments {
            self.blocks.insert(bytes.clone());
        }
        self.manifest = Some(built.manifest.clone());
        let live: Vec<_> = built.manifest.segments.iter().map(|s| s.id).collect();
        self.blocks.retain(&live);
        Ok(built)
    }

    pub fn logical(&self) -> Logical {
        logical(self.manifest.as_ref().unwrap(), &self.blocks).unwrap()
    }

    /// The snapshot without its vectors and vector counts.
    pub fn lexical(&self) -> Logical {
        let mut logical = self.logical();
        for doc in &mut logical.docs {
            for atom in &mut doc.atoms {
                atom.vector = None;
            }
        }
        logical.vectors.clear();
        logical
    }
}

/// Builds `repo` from nothing.
pub fn fresh(repo: &Repo, commit: &str, as_of: &str) -> Result<(Store, Built), EngineError> {
    let mut store = Store::new(MergePolicy::default());
    let built = store.build(repo, commit, as_of)?;
    Ok((store, built))
}

/// The fixture corpus.
pub fn acme() -> Repo {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/acme-kb");
    let mut repo = Repo::default();
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else {
                let rel = path
                    .strip_prefix(&root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                repo.set(&rel, std::fs::read_to_string(&path).unwrap());
            }
        }
    }
    repo
}

pub const LONG: &str = "This sentence is long enough to keep the section as its own atom in the corpus. ";

pub fn body() -> String {
    LONG.repeat(6)
}

/// A snapshot served by shards in this process.
pub struct Served {
    pub snapshot: std::rc::Rc<kiwi_engine::query::Snapshot>,
    pub layout: kiwi_engine::query::Layout,
    pub shards: Vec<kiwi_engine::query::ShardEngine>,
    /// The shard holding a memtable, if any.
    pub memtable: Option<usize>,
    /// An older snapshot of the same lineage, served by one shard, for pinned citations.
    pub pinned: Option<Box<Served>>,
}

impl Served {
    /// `manifest` served by shards holding `groups` of its segments (by index); one
    /// shard holding every segment when `groups` is empty.
    pub fn new(manifest: &Manifest, blocks: &MemoryBlocks, groups: &[Vec<usize>]) -> Self {
        let snapshot = std::rc::Rc::new(kiwi_engine::query::Snapshot::new(manifest.clone()).unwrap());
        let all: Vec<usize> = (0..manifest.segments.len()).collect();
        let groups: Vec<Vec<usize>> = if groups.is_empty() {
            vec![all]
        } else {
            groups.to_vec()
        };
        let ids: Vec<Vec<kiwi_core::ContentId>> = groups
            .iter()
            .map(|g| g.iter().map(|i| manifest.segments[*i].id).collect())
            .collect();
        let layout = kiwi_engine::query::Layout::new(manifest, &ids).unwrap();
        let shared = std::rc::Rc::new(blocks.clone());
        let shards = ids
            .iter()
            .map(|held| {
                kiwi_engine::query::ShardEngine::open(
                    std::rc::Rc::clone(&snapshot),
                    held,
                    Box::new(std::rc::Rc::clone(&shared)),
                )
                .unwrap()
            })
            .collect();
        Self {
            snapshot,
            layout,
            shards,
            memtable: None,
            pinned: None,
        }
    }

    /// Puts `rows` in shard 0's memtable.
    pub fn with_memtable(mut self, rows: &[kiwi_engine::query::shard::MemtableRow]) -> Self {
        self.shards[0].set_memtable(rows).unwrap();
        self.memtable = Some(0);
        self
    }

    /// The view of `principal` through `client` on `channel`.
    pub fn view(&self, principal: &str, client: &str, channel: &str) -> kiwi_engine::query::View {
        let manifest = &self.snapshot.manifest;
        kiwi_engine::query::view_of(
            manifest,
            manifest,
            &kiwi_policy::Identity::new(principal, client, channel),
        )
        .unwrap()
    }

    /// The view of the pinned snapshot, under this snapshot's governance.
    pub fn pinned_view(
        &self,
        principal: &str,
        client: &str,
        channel: &str,
    ) -> Option<kiwi_engine::query::View> {
        let pinned = self.pinned.as_ref()?;
        Some(
            kiwi_engine::query::view_of(
                &pinned.snapshot.manifest,
                &self.snapshot.manifest,
                &kiwi_policy::Identity::new(principal, client, channel),
            )
            .unwrap(),
        )
    }
}

/// How a test asks.
#[derive(Debug, Clone, Copy)]
pub struct Options {
    /// Embed queries and scan vectors.
    pub dense: bool,
    /// Show hidden atoms as stubs.
    pub stub: bool,
    /// Rerank the top ten with a deterministic reranker (by passage length).
    pub rerank: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            dense: true,
            stub: false,
            rerank: false,
        }
    }
}

/// What the ports were given.
#[derive(Debug, Default)]
pub struct Ports {
    pub embedded: std::cell::RefCell<Vec<String>>,
    pub reranked: std::cell::RefCell<Vec<String>>,
}

/// A local plugin the example policy lets read everything.
pub fn local_plugin(name: &str) -> EmbedderSpec {
    EmbedderSpec {
        name: name.into(),
        model: "m1".into(),
        dims: 256,
        network: false,
    }
}

/// Answers `tool` over `served` for a view per corpus: the answer's JSON, or the
/// refusal's message prefixed with `invalid: `. Queries are embedded with the hash
/// embedder, and each corpus's vectors are scanned in the classes its embedder reads.
pub fn ask(
    served: &[&Served],
    views: &[kiwi_engine::query::View],
    tool: &kiwi_engine::query::Tool<'_>,
) -> String {
    ask_opts(served, views, tool, Options::default(), None)
}

/// [`ask`], with the dense tier only when `dense`.
pub fn ask_with(
    served: &[&Served],
    views: &[kiwi_engine::query::View],
    tool: &kiwi_engine::query::Tool<'_>,
    dense: bool,
) -> String {
    ask_opts(
        served,
        views,
        tool,
        Options {
            dense,
            ..Options::default()
        },
        None,
    )
}

/// [`ask`] with options, recording what the ports were given.
pub fn ask_opts(
    served: &[&Served],
    views: &[kiwi_engine::query::View],
    tool: &kiwi_engine::query::Tool<'_>,
    options: Options,
    ports: Option<&Ports>,
) -> String {
    let corpora: Vec<kiwi_engine::query::Corpus<'_>> = served
        .iter()
        .zip(views)
        .map(|(s, view)| {
            let manifest = &s.snapshot.manifest;
            let embedder = manifest.embedder.as_ref().filter(|_| options.dense).map(|e| {
                kiwi_engine::query::embedder_view(
                    manifest,
                    &EmbedderSpec {
                        name: e.name.clone(),
                        model: e.model.clone(),
                        dims: e.dims,
                        network: e.network,
                    },
                )
                .unwrap()
            });
            let mut config = kiwi_engine::query::QueryConfig::default();
            if options.stub {
                config.hidden = kiwi_engine::query::HiddenMode::Stub;
            }
            if options.rerank {
                config.rerank_top_k = 10;
                config.rerank_margin = f64::INFINITY;
            }
            kiwi_engine::query::Corpus {
                snapshot: &s.snapshot,
                layout: &s.layout,
                view: view.clone(),
                config,
                embedder,
                reranker: options
                    .rerank
                    .then(|| kiwi_engine::query::embedder_view(manifest, &local_plugin("rerank")).unwrap()),
                memtable: s.memtable,
                namespace: None,
                judged_by: None,
            }
        })
        .collect();
    let embed = |texts: &[String]| -> Result<Vec<Vec<f32>>, String> {
        if let Some(ports) = ports {
            ports.embedded.borrow_mut().extend(texts.iter().cloned());
        }
        Ok(texts
            .iter()
            .map(|t| kiwi_engine::query::embed::hash_embed(t))
            .collect())
    };
    let rerank = |_: &str, passages: &[String]| -> Result<Vec<f32>, String> {
        if let Some(ports) = ports {
            ports.reranked.borrow_mut().extend(passages.iter().cloned());
        }
        Ok(passages.iter().map(|p| p.len() as f32).collect())
    };
    let mut cluster =
        kiwi_engine::query::LocalCluster::new(served.iter().map(|s| s.shards.iter().collect()).collect());
    if let Some(pinned) = served.first().and_then(|s| s.pinned.as_ref()) {
        cluster.pinned = pinned.shards.iter().collect();
    }
    cluster.embed = Some(&embed);
    cluster.rerank = Some(&rerank);
    match kiwi_engine::query::run(&corpora, tool, &mut cluster) {
        Ok(answer) => answer.json,
        Err(kiwi_engine::query::Stop::Invalid(message)) => format!("invalid: {message}"),
        Err(other) => panic!("{other:?}"),
    }
}

/// A resource call on `served`'s first corpus, with its pinned snapshot when it has one.
pub fn resource<'a>(
    served: &'a Served,
    view: Option<kiwi_engine::query::View>,
    uri: &str,
) -> kiwi_engine::query::Tool<'a> {
    let pinned = match (&served.pinned, view) {
        (Some(pinned), Some(view)) => Some(kiwi_engine::query::Pinned {
            corpus: 0,
            snapshot: &pinned.snapshot,
            layout: &pinned.layout,
            view,
        }),
        _ => None,
    };
    kiwi_engine::query::Tool::Resource(
        kiwi_engine::query::api::ResourceRequest { uri: uri.into() },
        pinned,
    )
}

/// The tool calls the leak, federation and equivalence suites ask: searches (with the
/// bench's questions), literals, maps, reads (cut short and read on) and traces.
pub fn battery(
    searches: &[Vec<String>],
    ids: &[String],
    literals: &[&str],
) -> Vec<kiwi_engine::query::Tool<'static>> {
    use kiwi_engine::query::Tool;
    use kiwi_engine::query::api::*;
    let mut out = Vec::new();
    for queries in searches {
        out.push(Tool::Search(SearchRequest {
            queries: queries.clone(),
            ..SearchRequest::default()
        }));
    }
    out.push(Tool::Search(SearchRequest {
        filters: Filters {
            status: vec!["approved".into()],
            ..Filters::default()
        },
        limit: Some(20),
        ..SearchRequest::default()
    }));
    for literal in literals {
        for ignore_case in [false, true] {
            out.push(Tool::Search(SearchRequest {
                literal: Some((*literal).to_owned()),
                ignore_case,
                budget: Some(120),
                ..SearchRequest::default()
            }));
        }
    }
    for (scope, depth, budget) in [
        (None, None, None),
        (None, Some(3), Some(300)),
        (Some("product/"), Some(2), None),
        (Some("finance"), Some(1), None),
        (Some("vision"), Some(3), None),
    ] {
        out.push(Tool::Map(MapRequest {
            scope: scope.map(str::to_owned),
            depth,
            budget,
        }));
    }
    for id in ids {
        out.push(Tool::Read(ReadRequest {
            ids: vec![id.clone()],
            ..ReadRequest::default()
        }));
        out.push(Tool::Read(ReadRequest {
            ids: vec![id.clone(), "glossary".into()],
            budget: Some(60),
            context: Some(ReadContext::Siblings),
            ..ReadRequest::default()
        }));
        out.push(Tool::Trace(TraceRequest {
            id: id.clone(),
            relation: Some("any".into()),
            ..TraceRequest::default()
        }));
    }
    out
}

/// The governance and compiled documents of `repo`, as a fresh build compiles them.
pub fn compiled(
    repo: &Repo,
) -> (
    kiwi_engine::Governance,
    Vec<kiwi_engine::CompiledInput>,
    Vec<(String, String)>,
) {
    let tree = repo.tree();
    let governance = kiwi_engine::Governance::parse(
        repo.files
            .iter()
            .filter(|(p, _)| kiwi_engine::governance::is_governance(p))
            .map(|(p, t)| (p.clone(), t.as_bytes().to_vec()))
            .collect(),
    )
    .unwrap();
    let plan = kiwi_engine::plan(None, &tree, &governance, None).unwrap();
    let fetch = |path: &str| -> Result<Vec<u8>, EngineError> {
        Ok(repo
            .files
            .get(path)
            .map(|t| t.as_bytes().to_vec())
            .unwrap_or_default())
    };
    let cache = MemoryCache::new();
    let docs = plan
        .compile
        .iter()
        .map(|planned| {
            let (doc, _) = kiwi_engine::compile_cached(
                &planned.file,
                &planned.key,
                &planned.defaults,
                &governance,
                &cache,
                &fetch,
            )
            .unwrap();
            kiwi_engine::CompiledInput {
                doc,
                blob: planned.blob.clone(),
                key: planned.key.clone(),
            }
        })
        .collect();
    (governance, docs, plan.files)
}

/// A fresh snapshot of compiled documents, with the test embedder's vectors.
pub fn assemble_compiled(
    governance: &kiwi_engine::Governance,
    docs: Vec<kiwi_engine::CompiledInput>,
    files: Vec<(String, String)>,
    commit: &str,
    as_of: &str,
) -> (Manifest, MemoryBlocks) {
    let (manifests, blocks) = assemble_layers(governance, vec![docs], files, commit, as_of, embedder("m1"));
    (manifests.into_iter().last().unwrap(), blocks)
}

/// A snapshot assembled layer by layer: the first layer is the base, each next one a
/// delta on it, never merged. Returns the manifest after each layer and every segment.
pub fn assemble_layers(
    governance: &kiwi_engine::Governance,
    layers: Vec<Vec<kiwi_engine::CompiledInput>>,
    files: Vec<(String, String)>,
    commit: &str,
    as_of: &str,
    embedder: EmbedderSpec,
) -> (Vec<Manifest>, MemoryBlocks) {
    let mut blocks = MemoryBlocks::new();
    let mut manifests: Vec<Manifest> = Vec::new();
    for (i, docs) in layers.into_iter().enumerate() {
        let assembled = kiwi_engine::assemble(kiwi_engine::AssembleInput {
            previous: manifests.last(),
            blocks: &blocks,
            full: false,
            source: SourceKind::Git,
            commit: if i == 0 {
                format!("{commit}0")
            } else {
                commit.to_owned()
            },
            as_of: as_of.to_owned(),
            governance,
            files: files.clone(),
            docs,
            removed: Vec::new(),
            embedder: Some(embedder.clone()),
            vectors: &HashVectors,
            records: None,
            merge: MergePolicy {
                max_deltas: 16,
                max_dead_permille: 1000,
            },
        })
        .unwrap();
        if let Some((_, bytes)) = assembled.segment {
            blocks.insert(bytes);
        }
        manifests.push(assembled.manifest);
    }
    (manifests, blocks)
}

/// The memtable row of a compiled record, with its vectors from the test embedder.
pub fn record_row(
    input: &kiwi_engine::CompiledInput,
    governance: &kiwi_engine::Governance,
    embedder: &EmbedderSpec,
    version: u64,
) -> kiwi_engine::query::shard::MemtableRow {
    let mut vectors = Vec::new();
    for passage in kiwi_engine::passages(&input.doc, governance, embedder) {
        let hash = kiwi_core::ids::unhex::<32>(&passage.hash).unwrap();
        if let Some(vector) = HashVectors.vector(&hash) {
            vectors.extend_from_slice(&hash);
            vectors.extend_from_slice(&(vector.len() as u32).to_le_bytes());
            for v in vector {
                vectors.extend_from_slice(&v.to_le_bytes());
            }
        }
    }
    kiwi_engine::query::shard::MemtableRow {
        path: format!("{}.md", input.doc.path),
        version,
        deleted: false,
        body: Some(input.doc.encode()),
        vector: Some(vectors),
    }
}

/// How a layered fixture is cut.
#[derive(Debug, Clone, Default)]
pub struct Layering<'a> {
    /// Leave out what this identity may not read.
    pub strip: Option<&'a kiwi_policy::Identity>,
    /// Paths (with `.md`) served from the memtable; the snapshot holds older versions of
    /// them (with one more line), which the memtable replaces.
    pub records: &'a [&'a str],
    /// Paths (with `.md`) the memtable deletes.
    pub deleted: &'a [&'a str],
    /// The seed of the shard layout.
    pub seed: u64,
}

/// `repo` served as a base and two deltas spread over up to three shards at random,
/// with a memtable on shard 0 and the base as the pinned snapshot (commit
/// `{commit}0`).
pub fn serve_layered(repo: &Repo, commit: &str, layering: &Layering<'_>) -> Served {
    let embedder = local_plugin("embed");
    let (governance, docs, files) = compiled(repo);
    let cut = |input: kiwi_engine::CompiledInput| -> Option<kiwi_engine::CompiledInput> {
        let Some(identity) = layering.strip else {
            return Some(input);
        };
        let gate = governance.gate.as_ref()?;
        let doc = strip(input.doc, |chain| gate.allows_chain(identity, chain).unwrap())?;
        Some(kiwi_engine::CompiledInput { doc, ..input })
    };
    let mut older = repo.clone();
    for path in layering.records {
        if let Some(text) = older.files.get(*path).cloned() {
            older.set(
                path,
                format!("{text}\nThis draft line was replaced by the record.\n"),
            );
        }
    }
    let (_, older_docs, _) = compiled(&older);
    let is_record = |path: &str| {
        layering
            .records
            .iter()
            .any(|r| r.strip_suffix(".md") == Some(path))
    };
    let mut layers: Vec<Vec<kiwi_engine::CompiledInput>> = vec![Vec::new(), Vec::new(), Vec::new()];
    let mut rows = Vec::new();
    for (input, old) in docs.into_iter().zip(older_docs) {
        let record = is_record(&input.doc.path);
        let in_snapshot = if record { old } else { input.clone() };
        // A document's layer follows from its path, so adding one moves no other.
        let layer = usize::from(blake3::hash(input.doc.path.as_bytes()).as_bytes()[0]) % 3;
        if let Some(kept) = cut(in_snapshot) {
            layers[layer].push(kept);
        }
        if record {
            match cut(input.clone()) {
                Some(kept) => rows.push(record_row(&kept, &governance, &embedder, 7)),
                None => rows.push(kiwi_engine::query::shard::MemtableRow {
                    path: format!("{}.md", input.doc.path),
                    version: 7,
                    deleted: true,
                    body: None,
                    vector: None,
                }),
            }
        }
    }
    for path in layering.deleted {
        rows.push(kiwi_engine::query::shard::MemtableRow {
            path: (*path).to_owned(),
            version: 9,
            deleted: true,
            body: None,
            vector: None,
        });
    }
    let (manifests, blocks) = assemble_layers(&governance, layers, files, commit, "2026-11-23", embedder);
    let current = manifests.last().unwrap();
    let mut groups: Vec<Vec<usize>> = vec![Vec::new(); 3];
    for segment in 0..current.segments.len() {
        let pick = (layering
            .seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(segment as u64 * 1442695040888963407)
            >> 33)
            % 3;
        groups[pick as usize].push(segment);
    }
    groups.retain(|g| !g.is_empty());
    let mut served = Served::new(current, &blocks, &groups);
    if !rows.is_empty() {
        served = served.with_memtable(&rows);
    }
    served.pinned = Some(Box::new(Served::new(&manifests[0], &blocks, &[])));
    served
}

/// A compiled document without the atoms `readable` refuses (and everything under
/// them); `None` when its root is refused.
pub fn strip(
    mut doc: kiwi_compile::CompiledDoc,
    readable: impl Fn(&[kiwi_core::model::AccessDecl]) -> bool,
) -> Option<kiwi_compile::CompiledDoc> {
    let keep: Vec<bool> = doc.atoms.iter().map(|a| readable(&a.chain)).collect();
    if !keep.first().copied().unwrap_or(false) {
        return None;
    }
    let mut index = vec![None; doc.atoms.len()];
    let mut next = 0u32;
    for (i, kept) in keep.iter().enumerate() {
        if *kept {
            index[i] = Some(next);
            next += 1;
        }
    }
    let atoms = std::mem::take(&mut doc.atoms);
    doc.atoms = atoms
        .into_iter()
        .zip(&keep)
        .filter(|(_, kept)| **kept)
        .map(|(mut atom, _)| {
            atom.parent = atom
                .parent
                .map(|p| index[p as usize].expect("a visible atom under a hidden parent"));
            atom
        })
        .collect();
    doc.edges = std::mem::take(&mut doc.edges)
        .into_iter()
        .filter_map(|mut e| {
            e.from = index[e.from as usize]?;
            Some(e)
        })
        .collect();
    doc.glossary = std::mem::take(&mut doc.glossary)
        .into_iter()
        .filter_map(|mut g| {
            g.atom = index[g.atom as usize]?;
            Some(g)
        })
        .collect();
    Some(doc)
}

/// `repo` as commit `commit`, layered and spread over shards at random.
pub fn serve(repo: &Repo, commit: &str) -> Served {
    serve_layered(
        repo,
        commit,
        &Layering {
            seed: 1,
            ..Layering::default()
        },
    )
}

/// [`serve`] without every atom `identity` may not read, on another layout.
pub fn serve_stripped(repo: &Repo, commit: &str, identity: &kiwi_policy::Identity) -> Served {
    serve_layered(
        repo,
        commit,
        &Layering {
            strip: Some(identity),
            seed: 2,
            ..Layering::default()
        },
    )
}

/// What an answer says on its own, without the ids the caller asked for echoed back
/// (`not_found`, a map's `scope`, the next call's arguments).
pub fn said(answer: &str) -> String {
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(answer) else {
        return answer.to_owned();
    };
    if let Some(object) = value.as_object_mut() {
        object.remove("not_found");
        object.remove("next");
        if object.contains_key("nodes") {
            object.remove("scope");
        }
        if let Some(more) = object.get_mut("more").and_then(|m| m.as_object_mut()) {
            more.remove("next");
        }
    }
    value.to_string()
}
