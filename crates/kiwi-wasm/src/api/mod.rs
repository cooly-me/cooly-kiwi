//! The engine calls with byte and JSON boundaries, as the wasm bindings expose them.
//! Plain Rust, so they are tested natively.
//!
//! The query-side calls here (`view`, `embedder_classes`, `manifest_summary`,
//! `revision`) and in [`query`] (the shard engine and the stepped coordinator) are in
//! every module; the build-side calls ([`build`]) only with the `build` feature.

#[cfg(feature = "build")]
use std::collections::BTreeMap;

use kiwi_core::ClassId;
use kiwi_core::manifest::{Manifest, Tier};
use kiwi_core::model::Finding;
use kiwi_engine::governance::{EmbedderSpec, Governance, compile_revision};
use kiwi_policy::Identity;
use serde::{Deserialize, Serialize};

#[cfg(feature = "build")]
pub mod build;
#[cfg(feature = "build")]
pub mod host;
pub mod query;
#[cfg(feature = "build")]
pub use build::*;

/// An error crossing the boundary, as text.
pub type ApiResult<T> = Result<T, String>;

pub(crate) fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(feature = "build")]
pub(crate) fn governance(files: BTreeMap<String, String>) -> ApiResult<Governance> {
    Governance::parse(files.into_iter().map(|(p, t)| (p, t.into_bytes())).collect()).map_err(text)
}

fn manifest_governance(manifest: &Manifest) -> ApiResult<Governance> {
    Governance::parse(manifest.governance.clone()).map_err(text)
}

/// An identity as JSON.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IdentityJson {
    /// The principal id.
    pub principal: String,
    /// The client id.
    pub client: String,
    /// The channel.
    pub channel: String,
    /// Labels the credential was granted; absent, no limit.
    #[serde(default)]
    pub session_labels: Option<Vec<String>>,
}

/// The classes `identity` (`{principal, client, channel, session_labels?}`) may read in
/// a manifest: `{"classes": ["<hex>", …]}`. They are judged by the governance
/// `governance` carries when it is given (a pinned snapshot read under the current
/// policy), else by the manifest's own. Hosts cache it per governance hash.
pub fn view(manifest: &[u8], identity: &str, governance: Option<&[u8]>) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let judge = match governance {
        Some(bytes) => Some(Manifest::decode(bytes).map_err(text)?),
        None => None,
    };
    let identity: IdentityJson = serde_json::from_str(identity).map_err(text)?;
    let governance = manifest_governance(judge.as_ref().unwrap_or(&manifest))?;
    let classes: Vec<ClassId> = match &governance.gate {
        Some(gate) => gate
            .allowed_classes(
                &manifest.classes,
                &Identity {
                    principal: identity.principal,
                    client: identity.client,
                    channel: identity.channel,
                    session_labels: identity.session_labels,
                },
            )
            .map_err(text)?,
        None => Vec::new(),
    };
    Ok(serde_json::json!({ "classes": classes.iter().map(ClassId::to_hex).collect::<Vec<_>>() }).to_string())
}

/// The classes of a manifest the embedder (`{name, model, dims, network}`) may read,
/// whose atoms it may embed and whose vectors a query may use: `{"classes": [...]}`.
/// They are judged by the governance `governance` carries when it is given (a record
/// corpus under its repository's current policy), else by the manifest's own.
pub fn embedder_classes(manifest: &[u8], embedder: &str, governance: Option<&[u8]>) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let embedder: EmbedderSpec = serde_json::from_str(embedder).map_err(text)?;
    let judge = match governance {
        Some(bytes) => Some(Manifest::decode(bytes).map_err(text)?),
        None => None,
    };
    let governance = manifest_governance(judge.as_ref().unwrap_or(&manifest))?;
    let classes: Vec<String> = manifest
        .classes
        .iter()
        .filter(|(_, chain)| governance.embedder_allows(&embedder, chain))
        .map(|(id, _)| id.to_hex())
        .collect();
    Ok(serde_json::json!({ "classes": classes }).to_string())
}

/// What a host needs of a manifest without reading it itself.
#[derive(Debug, Clone, Serialize)]
pub struct ManifestSummary {
    /// The commit.
    pub commit: String,
    /// Its parent.
    pub parent: Option<String>,
    /// The snapshot date.
    pub as_of: String,
    /// The compile revision.
    pub compile_revision: String,
    /// The governance hash, hex.
    pub governance_hash: String,
    /// The segments: `{id, bytes, tier}`.
    pub segments: Vec<serde_json::Value>,
    /// Live documents.
    pub docs: usize,
    /// Live atoms.
    pub atoms: u64,
    /// The embedder's model and dimensions, if any.
    pub embedder: Option<serde_json::Value>,
    /// Atoms that want a vector and have none (a backfill is due).
    pub vectors_missing: u64,
    /// Lint findings.
    pub lint: Vec<Finding>,
}

/// A manifest's summary, as JSON.
pub fn manifest_summary(manifest: &[u8]) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let summary = ManifestSummary {
        commit: manifest.commit.clone(),
        parent: manifest.parent.clone(),
        as_of: manifest.as_of.clone(),
        compile_revision: manifest.compile_revision.clone(),
        governance_hash: kiwi_core::ids::hex(&manifest.governance_hash()),
        segments: manifest
            .segments
            .iter()
            .map(|s| {
                serde_json::json!({
                    "id": s.id.to_hex(),
                    "bytes": s.bytes,
                    "tier": match s.tier {
                        Tier::Base => "base",
                        Tier::Delta => "delta",
                    },
                })
            })
            .collect(),
        docs: manifest.docs.len(),
        atoms: manifest.atoms(),
        embedder: manifest.embedder.as_ref().map(
            |e| serde_json::json!({ "name": e.name, "model": e.model, "dims": e.dims, "network": e.network }),
        ),
        vectors_missing: manifest
            .docs
            .iter()
            .map(|d| u64::from(d.vectors.wanted.saturating_sub(d.vectors.present)))
            .sum(),
        lint: manifest.lint.clone(),
    };
    serde_json::to_string(&summary).map_err(text)
}

/// The engine's compile revision.
pub fn revision() -> String {
    compile_revision()
}

#[cfg(all(test, feature = "build"))]
pub(crate) mod tests {
    #![allow(clippy::unwrap_used)]

    use kiwi_core::manifest::{MergePolicy, SourceKind};
    use kiwi_engine::{Commit, MemoryBlocks, MemoryCache, NoVectors, TreeEntry, build};

    /// A built snapshot: its manifest's bytes and its segments.
    pub struct Fixture {
        pub manifest: Vec<u8>,
        pub blocks: MemoryBlocks,
    }

    /// The example corpus, built.
    pub fn acme_snapshot() -> Fixture {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/acme-kb");
        let mut files = std::collections::BTreeMap::new();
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
                    files.insert(rel, std::fs::read(&path).unwrap());
                }
            }
        }
        let tree = files
            .iter()
            .map(|(path, bytes)| TreeEntry {
                path: path.clone(),
                blob: blake3::hash(bytes).to_hex().to_string(),
            })
            .collect();
        let fetch =
            |path: &str| -> kiwi_engine::Result<Vec<u8>> { Ok(files.get(path).cloned().unwrap_or_default()) };
        let mut blocks = MemoryBlocks::new();
        let built = build(
            None,
            &blocks,
            &MemoryCache::new(),
            Commit {
                source: SourceKind::Git,
                commit: "c1".into(),
                as_of: "2026-11-23".into(),
                tree,
                fetch: &fetch,
                records: None,
                embedder: None,
            },
            &NoVectors,
            MergePolicy::default(),
        )
        .unwrap();
        for (_, bytes) in built.segments {
            blocks.insert(bytes);
        }
        Fixture {
            manifest: built.manifest_bytes,
            blocks,
        }
    }
}
