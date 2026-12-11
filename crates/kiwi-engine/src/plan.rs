//! The build planner: which documents of a commit must compile, which keep their
//! place in the served snapshot, and which are gone.
//!
//! A document keeps its place when its compile key (its path, the hash of its bytes,
//! its `KIWIOWNERS` defaults and the compile configuration) equals the key it was
//! compiled under. So an edited document compiles again, a `KIWIOWNERS` change
//! recompiles exactly the documents whose defaults changed, a policy or principals
//! change compiles nothing (a new manifest only), and a change of the compile
//! configuration or revision rebuilds everything.

use serde::Serialize;

use kiwi_compile::compile_key;
use kiwi_core::manifest::Manifest;
use kiwi_policy::PathDefaults;

use crate::error::{EngineError, Result};
use std::collections::{BTreeMap, BTreeSet};

use kiwi_core::ClassId;
use kiwi_core::text;

use crate::governance::{EmbedderSpec, Governance, KIWIOWNERS, is_document, is_governance};

/// One file of the commit's tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEntry {
    /// The path relative to the corpus root.
    pub path: String,
    /// The host's content id of its bytes (a Git blob id, a content hash).
    pub blob: String,
}

/// A document the plan compiles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PlannedDoc {
    /// The file (with `.md`).
    pub file: String,
    /// Its blob id.
    pub blob: String,
    /// Its compile key: look it up in the compile cache before compiling.
    pub key: String,
    /// Its `KIWIOWNERS` defaults.
    #[serde(serialize_with = "defaults_json")]
    pub defaults: PathDefaults,
}

fn defaults_json<S: serde::Serializer>(defaults: &PathDefaults, s: S) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeStruct;
    let mut out = s.serialize_struct("Defaults", 3)?;
    out.serialize_field("label", &defaults.access.label)?;
    out.serialize_field("groups", &defaults.access.groups)?;
    out.serialize_field("owner", &defaults.owner)?;
    out.end()
}

/// What a build of one commit does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BuildPlan {
    /// Whether the previous snapshot's segments are dropped and everything compiles
    /// (no previous snapshot, or another compile configuration or revision).
    pub full: bool,
    /// Documents to compile (or take from the compile cache), by path.
    pub compile: Vec<PlannedDoc>,
    /// Paths (without `.md`) of documents that keep their place.
    pub reuse: usize,
    /// Paths (without `.md`) of documents that are gone.
    pub removed: Vec<String>,
    /// The tracked governance files and their blobs.
    pub files: Vec<(String, String)>,
    /// Paths (without `.md`) of documents that keep their place but whose vectors must
    /// be written again: the embedder changed, its policy now allows or denies some of
    /// their classes, or some of their vectors are missing. They are re-indexed from
    /// their segment with new vectors, never compiled.
    pub refresh: Vec<String>,
}

/// Plans the build of a tree (every file of the commit, with its blob id) under its
/// parsed governance, against the served snapshot.
pub fn plan(
    previous: Option<&Manifest>,
    tree: &[TreeEntry],
    governance: &Governance,
    embedder: Option<&EmbedderSpec>,
) -> Result<BuildPlan> {
    let config = governance.compile_config();
    let full =
        previous.is_none_or(|p| p.config_hash != config.hash() || p.compile_revision != config.revision);
    // With the same `KIWIOWNERS` and compile configuration, an unchanged blob has an
    // unchanged compile key: only changed blobs need their key.
    let owners = governance
        .files()
        .iter()
        .find(|(p, _)| p == KIWIOWNERS)
        .map(|(_, b)| b.as_slice());
    let same_owners = !full && previous.is_some_and(|p| p.governance_file(KIWIOWNERS) == owners);
    let mut seen = std::collections::BTreeSet::new();
    let mut folded: BTreeMap<String, &str> = BTreeMap::new();
    let mut compile = Vec::new();
    let mut reuse = 0usize;
    let mut files = Vec::new();
    for entry in tree {
        if !seen.insert(entry.path.as_str()) {
            return Err(EngineError::Invalid(format!("{} is listed twice", entry.path)));
        }
        if is_governance(&entry.path) {
            files.push((entry.path.clone(), entry.blob.clone()));
            continue;
        }
        if !is_document(&entry.path) {
            continue;
        }
        let path = entry
            .path
            .strip_suffix(".md")
            .ok_or_else(|| EngineError::Invalid(format!("{} is not a document", entry.path)))?;
        // Two files whose paths differ only in case name one document.
        if let Some(other) = folded.insert(text::key(path), &entry.path) {
            return Err(EngineError::Invalid(format!(
                "{other} and {} differ only in case; a path names one document",
                entry.path
            )));
        }
        let served = if full {
            None
        } else {
            previous.and_then(|p| p.doc(path))
        };
        if same_owners && served.is_some_and(|d| d.blob == entry.blob) {
            reuse += 1;
            continue;
        }
        let defaults = governance.owners.defaults(&entry.path);
        let key = compile_key(&entry.path, &entry.blob, &defaults, &config);
        let kept = served.is_some_and(|d| d.compile_key == key);
        if kept {
            reuse += 1;
        } else {
            compile.push(PlannedDoc {
                file: entry.path.clone(),
                blob: entry.blob.clone(),
                key,
                defaults,
            });
        }
    }
    compile.sort_by(|a, b| a.file.cmp(&b.file));
    files.sort();
    let removed = match previous {
        Some(p) if !full => p
            .docs
            .iter()
            .filter(|d| !seen.contains(format!("{}.md", d.path).as_str()))
            .map(|d| d.path.clone())
            .collect(),
        _ => Vec::new(),
    };
    let refresh = match previous {
        Some(p) if !full => {
            let rewritten: BTreeSet<&str> = compile
                .iter()
                .filter_map(|d| d.file.strip_suffix(".md"))
                .chain(removed.iter().map(String::as_str))
                .collect();
            refresh_candidates(p, governance, embedder, &rewritten)
        }
        _ => Vec::new(),
    };
    Ok(BuildPlan {
        full,
        compile,
        reuse,
        removed,
        files,
        refresh,
    })
}

/// The documents of `previous`, other than `rewritten`, whose vectors must be written
/// again under `embedder` and `governance`: all of them that have or want vectors when
/// the embedder changed; otherwise those missing vectors, and those with a class the
/// embedder's policy now allows or denies.
pub fn refresh_candidates(
    previous: &Manifest,
    governance: &Governance,
    embedder: Option<&EmbedderSpec>,
    rewritten: &BTreeSet<&str>,
) -> Vec<String> {
    let allowed_now: BTreeSet<ClassId> = match embedder {
        Some(spec) => previous
            .classes
            .iter()
            .filter(|(_, chain)| governance.embedder_allows(spec, chain))
            .map(|(id, _)| *id)
            .collect(),
        None => BTreeSet::new(),
    };
    let same = match (embedder, &previous.embedder) {
        (Some(spec), Some(state)) => spec.same_as(state),
        (None, None) => true,
        _ => false,
    };
    let allowed_before: BTreeSet<ClassId> = previous
        .embedder
        .as_ref()
        .map(|e| e.allowed.iter().copied().collect())
        .unwrap_or_default();
    let changed: BTreeSet<ClassId> = allowed_now
        .symmetric_difference(&allowed_before)
        .copied()
        .collect();
    previous
        .docs
        .iter()
        .filter(|doc| !rewritten.contains(doc.path.as_str()))
        .filter(|doc| {
            let wants = doc.stats.iter().any(|(class, _)| allowed_now.contains(class));
            if same {
                doc.vectors.present < doc.vectors.wanted
                    || doc.stats.iter().any(|(class, _)| changed.contains(class))
            } else {
                doc.vectors.present > 0 || wants
            }
        })
        .map(|doc| doc.path.clone())
        .collect()
}
