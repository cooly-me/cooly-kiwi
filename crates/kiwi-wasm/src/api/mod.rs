//! The engine calls with byte and JSON boundaries, as the wasm bindings expose them.
//! Plain Rust, so they are tested natively.
//!
//! The query-side calls here (`view`, `embedder_classes`, `manifest_summary`,
//! `revision`) are in every module; the build-side calls ([`build`]) only with the
//! `build` feature.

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
/// a manifest, under the governance it carries: `{"classes": ["<hex>", …]}`. Hosts cache
/// it per governance hash.
pub fn view(manifest: &[u8], identity: &str) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let identity: IdentityJson = serde_json::from_str(identity).map_err(text)?;
    let governance = manifest_governance(&manifest)?;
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
pub fn embedder_classes(manifest: &[u8], embedder: &str) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let embedder: EmbedderSpec = serde_json::from_str(embedder).map_err(text)?;
    let governance = manifest_governance(&manifest)?;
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
