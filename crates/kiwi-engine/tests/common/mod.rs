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
        }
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
}

/// Answers `tool` over `served` for a view per corpus: the answer's JSON, or the
/// refusal's message prefixed with `invalid: `. Queries are embedded with the hash
/// embedder, and each corpus's vectors are scanned in the classes its embedder reads.
pub fn ask(
    served: &[&Served],
    views: &[kiwi_engine::query::View],
    tool: &kiwi_engine::query::Tool<'_>,
) -> String {
    ask_with(served, views, tool, true)
}

/// [`ask`], with the dense tier only when `dense`.
pub fn ask_with(
    served: &[&Served],
    views: &[kiwi_engine::query::View],
    tool: &kiwi_engine::query::Tool<'_>,
    dense: bool,
) -> String {
    let corpora: Vec<kiwi_engine::query::Corpus<'_>> = served
        .iter()
        .zip(views)
        .map(|(s, view)| kiwi_engine::query::Corpus {
            snapshot: &s.snapshot,
            layout: &s.layout,
            view: view.clone(),
            config: kiwi_engine::query::QueryConfig::default(),
            embedder: dense
                .then(|| kiwi_engine::query::embedder_view(&s.snapshot.manifest, &embedder("m1")).unwrap()),
            reranker: None,
        })
        .collect();
    let embed = |texts: &[String]| -> Result<Vec<Vec<f32>>, String> {
        Ok(texts
            .iter()
            .map(|t| kiwi_engine::query::embed::hash_embed(t))
            .collect())
    };
    let mut cluster =
        kiwi_engine::query::LocalCluster::new(served.iter().map(|s| s.shards.iter().collect()).collect());
    cluster.embed = Some(&embed);
    match kiwi_engine::query::run(&corpora, tool, &mut cluster) {
        Ok(answer) => answer.json,
        Err(kiwi_engine::query::Stop::Invalid(message)) => format!("invalid: {message}"),
        Err(other) => panic!("{other:?}"),
    }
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
    let blocks = MemoryBlocks::new();
    let assembled = kiwi_engine::assemble(kiwi_engine::AssembleInput {
        previous: None,
        blocks: &blocks,
        full: false,
        source: SourceKind::Git,
        commit: commit.to_owned(),
        as_of: as_of.to_owned(),
        governance,
        files,
        docs,
        removed: Vec::new(),
        embedder: Some(embedder("m1")),
        vectors: &HashVectors,
        records: None,
        merge: MergePolicy::default(),
    })
    .unwrap();
    let mut blocks = MemoryBlocks::new();
    if let Some((_, bytes)) = assembled.segment {
        blocks.insert(bytes);
    }
    (assembled.manifest, blocks)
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

/// Two shards when a snapshot has two segments or more, else one.
pub fn halves(manifest: &Manifest) -> Vec<Vec<usize>> {
    let n = manifest.segments.len();
    if n < 2 {
        return Vec::new();
    }
    vec![(0..n / 2).collect(), (n / 2..n).collect()]
}

/// A fresh snapshot of `repo` as commit `commit`, served by two shards when it can be.
pub fn serve(repo: &Repo, commit: &str) -> Served {
    let (governance, docs, files) = compiled(repo);
    let (manifest, blocks) = assemble_compiled(&governance, docs, files, commit, "2026-11-23");
    Served::new(&manifest, &blocks, &halves(&manifest))
}

/// A fresh snapshot of `repo` without every atom `identity` may not read.
pub fn serve_stripped(repo: &Repo, commit: &str, identity: &kiwi_policy::Identity) -> Served {
    let (governance, docs, files) = compiled(repo);
    let gate = governance.gate.as_ref().unwrap();
    let docs = docs
        .into_iter()
        .filter_map(|input| {
            let doc = strip(input.doc, |chain| gate.allows_chain(identity, chain).unwrap())?;
            Some(kiwi_engine::CompiledInput { doc, ..input })
        })
        .collect();
    let (manifest, blocks) = assemble_compiled(&governance, docs, files, commit, "2026-11-23");
    Served::new(&manifest, &blocks, &halves(&manifest))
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
