//! One build of one commit, end to end, over the host's ports: plan, compile through
//! the cache, assemble, and merge when due. Each step is also exposed on its own (the
//! wasm bindings call them one by one, with the host's storage between them).

use kiwi_compile::{CompiledDoc, compile};
use kiwi_core::manifest::{Manifest, MergePolicy, SourceKind};
use kiwi_core::{ContentId, KiwiError};
use serde::Serialize;

use crate::assemble::{AssembleInput, Assembled, CompiledInput, RecordRules, VectorSource, assemble};
use crate::error::Result;
use crate::governance::{EmbedderSpec, Governance, is_governance};
use crate::io::{BlockSource, CompileCache};
use crate::merge::{Merged, merge};
use crate::plan::{BuildPlan, TreeEntry, plan};
use crate::snapshot::Overlay;

/// A commit to build.
pub struct Commit<'a> {
    /// Where its documents come from.
    pub source: SourceKind,
    /// Its id.
    pub commit: String,
    /// Its date (`YYYY-MM-DD`).
    pub as_of: String,
    /// Every file of its tree, with its blob id.
    pub tree: Vec<TreeEntry>,
    /// Reads a file's bytes by path.
    pub fetch: &'a dyn Fn(&str) -> Result<Vec<u8>>,
    /// For a record corpus, its rules.
    pub records: Option<RecordRules>,
    /// The corpus's embedder, if any.
    pub embedder: Option<EmbedderSpec>,
}

/// What a build did, for reports.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct BuildCounts {
    /// Documents compiled now.
    pub compiled: usize,
    /// Documents taken from the compile cache.
    pub cached: usize,
    /// Documents that kept their place.
    pub reused: usize,
    /// Whether everything was rebuilt.
    pub full: bool,
    /// Whether the deltas were merged.
    pub merged: bool,
}

/// The outcome of a build: the segments to store and the manifest to publish.
#[derive(Debug, Clone)]
pub struct Built {
    /// New segments `(id, bytes)` to store before the manifest.
    pub segments: Vec<(ContentId, Vec<u8>)>,
    /// The manifest to publish.
    pub manifest: Manifest,
    /// Its bytes.
    pub manifest_bytes: Vec<u8>,
    /// Its id.
    pub manifest_id: ContentId,
    /// The assembly (lint delta, report).
    pub assembled: Assembled,
    /// Counts.
    pub counts: BuildCounts,
}

/// Compiles one planned document through the cache: a cached result of this engine's
/// revision is taken, anything else compiles and is stored.
pub fn compile_cached(
    file: &str,
    key: &str,
    defaults: &kiwi_policy::PathDefaults,
    governance: &Governance,
    cache: &dyn CompileCache,
    fetch: &dyn Fn(&str) -> Result<Vec<u8>>,
) -> Result<(CompiledDoc, bool)> {
    let config = governance.compile_config();
    if let Some(bytes) = cache.get(key)?
        && let Ok(doc) = CompiledDoc::decode(&bytes)
        && doc.revision == config.revision
        && Some(doc.path.as_str()) == file.strip_suffix(".md")
    {
        return Ok((doc, true));
    }
    let bytes = fetch(file)?;
    let doc = compile(file, &bytes, defaults, &config)?;
    cache.put(key, &doc.encode())?;
    Ok((doc, false))
}

/// Builds a commit on top of the served snapshot.
pub fn build(
    previous: Option<&Manifest>,
    blocks: &dyn BlockSource,
    cache: &dyn CompileCache,
    commit: Commit<'_>,
    vectors: &dyn VectorSource,
    policy: MergePolicy,
) -> Result<Built> {
    let mut governance_files = Vec::new();
    for entry in &commit.tree {
        if is_governance(&entry.path) {
            governance_files.push((entry.path.clone(), (commit.fetch)(&entry.path)?));
        }
    }
    let governance = Governance::parse(governance_files)?;
    let BuildPlan {
        full,
        compile: planned,
        reuse,
        removed,
        files,
        refresh: _,
    } = plan(previous, &commit.tree, &governance, commit.embedder.as_ref())?;
    let mut counts = BuildCounts {
        reused: reuse,
        full,
        ..BuildCounts::default()
    };
    let mut docs = Vec::with_capacity(planned.len());
    for doc in planned {
        let (compiled, hit) = compile_cached(
            &doc.file,
            &doc.key,
            &doc.defaults,
            &governance,
            cache,
            commit.fetch,
        )?;
        if hit {
            counts.cached += 1;
        } else {
            counts.compiled += 1;
        }
        docs.push(CompiledInput {
            doc: compiled,
            blob: doc.blob,
            key: doc.key,
        });
    }
    let assembled = assemble(AssembleInput {
        previous,
        blocks,
        full: full && previous.is_some(),
        source: commit.source,
        commit: commit.commit,
        as_of: commit.as_of,
        governance: &governance,
        files,
        docs,
        removed,
        embedder: commit.embedder,
        vectors,
        records: commit.records,
        merge: policy,
    })?;
    let mut segments: Vec<(ContentId, Vec<u8>)> = assembled.segment.iter().cloned().collect();
    let (manifest, manifest_bytes, manifest_id) = if assembled.merge_due {
        let overlay = Overlay::new(
            blocks,
            assembled.segment.as_ref().map(|(id, b)| (*id, b.as_slice())),
        );
        let Merged {
            segment,
            manifest,
            manifest_bytes,
            manifest_id,
        } = merge(&assembled.manifest, &overlay)?;
        counts.merged = true;
        segments.extend(segment);
        (manifest, manifest_bytes, manifest_id)
    } else {
        (
            assembled.manifest.clone(),
            assembled.manifest_bytes.clone(),
            assembled.manifest_id,
        )
    };
    if segments.iter().any(|(id, bytes)| ContentId::of(bytes) != *id) {
        return Err(KiwiError::Corrupt("a segment's id does not match its bytes".into()).into());
    }
    Ok(Built {
        segments,
        manifest,
        manifest_bytes,
        manifest_id,
        assembled,
        counts,
    })
}

/// Vectors by passage hash.
struct HashedVectors(std::collections::BTreeMap<[u8; 32], Vec<f32>>);

impl VectorSource for HashedVectors {
    fn vector(&self, passage_hash: &[u8; 32]) -> Option<&[f32]> {
        self.0.get(passage_hash).map(Vec::as_slice)
    }
}

/// Builds a commit as [`build`] does, embedding the passages its embedder may read
/// (of compiled documents and of kept ones whose vectors are due) with `embed` first, as
/// a host does through its `Embedder` port.
pub fn build_embedded(
    previous: Option<&Manifest>,
    blocks: &dyn BlockSource,
    cache: &dyn CompileCache,
    commit: Commit<'_>,
    embed: &dyn Fn(&[String]) -> Vec<Vec<f32>>,
    policy: MergePolicy,
) -> Result<Built> {
    let Some(embedder) = commit.embedder.clone() else {
        return build(previous, blocks, cache, commit, &crate::NoVectors, policy);
    };
    let mut governance_files = Vec::new();
    for entry in &commit.tree {
        if is_governance(&entry.path) {
            governance_files.push((entry.path.clone(), (commit.fetch)(&entry.path)?));
        }
    }
    let governance = Governance::parse(governance_files)?;
    let planned = plan(previous, &commit.tree, &governance, Some(&embedder))?;
    let mut passages = Vec::new();
    for doc in &planned.compile {
        let (compiled, _) = compile_cached(
            &doc.file,
            &doc.key,
            &doc.defaults,
            &governance,
            cache,
            commit.fetch,
        )?;
        passages.extend(crate::passages::passages(&compiled, &governance, &embedder));
    }
    if let Some(previous) = previous
        && !planned.full
    {
        passages.extend(crate::passages::kept_passages(
            previous,
            blocks,
            &governance,
            &embedder,
            &planned.refresh,
        )?);
    }
    let texts: Vec<String> = passages.iter().map(|p| p.text.clone()).collect();
    let vectors = embed(&texts);
    let mut map = std::collections::BTreeMap::new();
    for (passage, vector) in passages.iter().zip(vectors) {
        map.insert(kiwi_core::ids::unhex::<32>(&passage.hash)?, vector);
    }
    build(previous, blocks, cache, commit, &HashedVectors(map), policy)
}
