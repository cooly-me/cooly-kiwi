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
/// refusal's message prefixed with `invalid: `.
pub fn ask(
    served: &[&Served],
    views: &[kiwi_engine::query::View],
    tool: &kiwi_engine::query::Tool<'_>,
) -> String {
    let corpora: Vec<kiwi_engine::query::Corpus<'_>> = served
        .iter()
        .zip(views)
        .map(|(s, view)| kiwi_engine::query::Corpus {
            snapshot: &s.snapshot,
            layout: &s.layout,
            view: view.clone(),
            config: kiwi_engine::query::QueryConfig::default(),
            embedder: None,
            reranker: None,
        })
        .collect();
    let mut cluster =
        kiwi_engine::query::LocalCluster::new(served.iter().map(|s| s.shards.iter().collect()).collect());
    match kiwi_engine::query::run(&corpora, tool, &mut cluster) {
        Ok(answer) => answer.json,
        Err(kiwi_engine::query::Stop::Invalid(message)) => format!("invalid: {message}"),
        Err(other) => panic!("{other:?}"),
    }
}
