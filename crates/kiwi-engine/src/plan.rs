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
use crate::governance::{Governance, KIWIOWNERS, is_document, is_governance};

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
}

/// Plans the build of a tree (every file of the commit, with its blob id) under its
/// parsed governance, against the served snapshot.
pub fn plan(previous: Option<&Manifest>, tree: &[TreeEntry], governance: &Governance) -> Result<BuildPlan> {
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
        let path = entry.path.trim_end_matches(".md");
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
    Ok(BuildPlan {
        full,
        compile,
        reuse,
        removed,
        files,
    })
}
