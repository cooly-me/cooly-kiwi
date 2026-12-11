//! Build-side calls the server's orchestration makes besides building: governance as
//! the server reads it, a manifest's facts, a compiled document's facts, `kiwi policy
//! test`, and proposals planned on their author's view.
//!
//! Every call takes and answers JSON (and bytes for manifests and documents), like the
//! rest of the build module.

use std::collections::{BTreeMap, BTreeSet};

use kiwi_compile::CompiledDoc;
use kiwi_core::ContentId;
use kiwi_core::manifest::{Manifest, Tier};
use kiwi_core::model::{AccessDecl, Severity};
use kiwi_engine::propose::{self, Edit, ProposeError, ProposeInput};
use kiwi_engine::{BlockSource, Governance};
use kiwi_policy::{Identity, policytest};
use serde::{Deserialize, Serialize};

use super::{ApiResult, IdentityJson, governance, text};

fn identity_of(json: IdentityJson) -> Identity {
    Identity {
        principal: json.principal,
        client: json.client,
        channel: json.channel,
        session_labels: json.session_labels,
    }
}

/// The string literals compared with `resource.label` in a Cedar policy
/// (`resource.label == "x"`, `"x" == resource.label`, `resource.label in ["a", "b"]`).
fn policy_labels(policy: &str) -> BTreeSet<String> {
    const FIELD: &str = "resource.label";
    let mut out = BTreeSet::new();
    let literal = |s: &str| -> Option<(String, usize)> {
        let rest = s.strip_prefix('"')?;
        let end = rest.find('"')?;
        Some((rest[..end].to_owned(), end + 2))
    };
    for (at, _) in policy.match_indices(FIELD) {
        let after = policy[at + FIELD.len()..].trim_start();
        if let Some(rest) = after.strip_prefix("==").or_else(|| after.strip_prefix("!=")) {
            if let Some((label, _)) = literal(rest.trim_start()) {
                out.insert(label);
            }
        } else if let Some(rest) = after.strip_prefix("in") {
            let rest = rest.trim_start();
            if let Some(list) = rest.strip_prefix('[') {
                let mut rest = list.trim_start();
                while let Some((label, used)) = literal(rest) {
                    out.insert(label);
                    rest = rest[used..].trim_start();
                    rest = rest.strip_prefix(',').unwrap_or(rest).trim_start();
                }
            }
        }
        let before = policy[..at].trim_end();
        if let Some(rest) = before.strip_suffix("==").or_else(|| before.strip_suffix("!=")) {
            let rest = rest.trim_end();
            if let Some(stripped) = rest.strip_suffix('"')
                && let Some(start) = stripped.rfind('"')
            {
                out.insert(stripped[start + 1..].to_owned());
            }
        }
    }
    out
}

/// Every access label a governance names: `KIWIOWNERS`, the policy and its tests.
fn labels(governance: &Governance) -> Vec<String> {
    let mut out: BTreeSet<String> = governance
        .owners
        .declarations()
        .map(|decl| decl.label.clone())
        .collect();
    for (path, bytes) in governance.files() {
        if path == kiwi_engine::governance::POLICY {
            out.extend(policy_labels(&String::from_utf8_lossy(bytes)));
        }
    }
    if let Some(tests) = &governance.tests {
        out.extend(tests.tests.iter().map(|case| case.label.clone()));
    }
    out.into_iter().filter(|label| !label.is_empty()).collect()
}

/// Governance as the server reads it.
#[derive(Debug, Serialize)]
struct GovernanceInfo {
    /// The governance hash, hex.
    hash: String,
    namespace: String,
    directory: kiwi_policy::Directory,
    labels: Vec<String>,
    kiwi_toml: String,
}

/// Parses and checks governance files (`{path: text}`): `{hash, namespace, directory,
/// labels, kiwi_toml}`. Fails when a file is invalid.
pub fn governance_info(files: &str) -> ApiResult<String> {
    let files: BTreeMap<String, String> = serde_json::from_str(files).map_err(text)?;
    let kiwi_toml = files
        .get(kiwi_engine::governance::KIWI_TOML)
        .cloned()
        .unwrap_or_default();
    let governance = governance(files)?;
    let info = GovernanceInfo {
        hash: kiwi_core::ids::hex(&governance.hash()),
        namespace: governance.config.corpus.namespace.clone(),
        directory: governance.directory.clone(),
        labels: labels(&governance),
        kiwi_toml,
    };
    serde_json::to_string(&info).map_err(text)
}

/// The labels `identity` may read under governance files, without group limits:
/// `{"labels": [...]}`, sorted.
pub fn governance_view(files: &str, identity: &str) -> ApiResult<String> {
    let files: BTreeMap<String, String> = serde_json::from_str(files).map_err(text)?;
    let identity = identity_of(serde_json::from_str(identity).map_err(text)?);
    let governance = governance(files)?;
    let mut allowed = Vec::new();
    if let Some(gate) = &governance.gate {
        for label in labels(&governance) {
            if gate
                .allows_chain(&identity, &[AccessDecl::new(label.clone(), Vec::new())])
                .map_err(text)?
            {
                allowed.push(label);
            }
        }
    }
    Ok(serde_json::json!({ "labels": allowed }).to_string())
}

/// The facts of a manifest the server's orchestration needs: its id, lineage,
/// segments, governance files, documents (path, blob, compile key), tracked files,
/// lint counts and findings, and missing vectors.
pub fn manifest_info(manifest: &[u8]) -> ApiResult<String> {
    let id = ContentId::of(manifest).to_hex();
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let mut governance = serde_json::Map::new();
    for (path, bytes) in &manifest.governance {
        let text = std::str::from_utf8(bytes).map_err(text)?;
        governance.insert(path.clone(), serde_json::Value::String(text.to_owned()));
    }
    let errors = manifest
        .lint
        .iter()
        .filter(|f| f.severity == Severity::Error)
        .count();
    let info = serde_json::json!({
        "id": id,
        "source": manifest.source.name(),
        "commit": manifest.commit,
        "parent": manifest.parent,
        "as_of": manifest.as_of,
        "compile_revision": manifest.compile_revision,
        "governance_hash": kiwi_core::ids::hex(&manifest.governance_hash()),
        "governance": governance,
        "segments": manifest.segments.iter().map(|s| serde_json::json!({
            "id": s.id.to_hex(),
            "bytes": s.bytes,
            "tier": match s.tier { Tier::Base => "base", Tier::Delta => "delta" },
        })).collect::<Vec<_>>(),
        "docs": manifest.docs.iter().map(|d| serde_json::json!([d.path, d.blob, d.compile_key])).collect::<Vec<_>>(),
        "files": manifest.files,
        "lint": {
            "errors": errors,
            "warnings": manifest.lint.len() - errors,
            "findings": manifest.lint,
        },
        "vectors_missing": manifest
            .docs
            .iter()
            .map(|d| u64::from(d.vectors.wanted.saturating_sub(d.vectors.present)))
            .sum::<u64>(),
        "embedder": manifest.embedder.as_ref().map(
            |e| serde_json::json!({ "name": e.name, "model": e.model, "dims": e.dims, "network": e.network }),
        ),
    });
    Ok(info.to_string())
}

/// The facts of a compiled document: `{path, doc_id, title, owner, declares_access,
/// atoms}`.
pub fn doc_facts(doc: &[u8]) -> ApiResult<String> {
    let doc = CompiledDoc::decode(doc).map_err(text)?;
    Ok(serde_json::json!({
        "path": doc.path,
        "doc_id": doc.doc_id,
        "title": doc.title,
        "owner": doc.meta.owner,
        "declares_access": doc.declares_access,
        "atoms": doc.atoms.len(),
    })
    .to_string())
}

/// `kiwi policy test` on governance files: `{"cases": [{name, passed, actual,
/// expected}]}`, empty without `policy.tests.yaml`. Fails when the governance is
/// invalid or tests exist without a policy.
pub fn policy_tests(files: &str) -> ApiResult<String> {
    let files: BTreeMap<String, String> = serde_json::from_str(files).map_err(text)?;
    let governance = governance(files)?;
    let Some(tests) = &governance.tests else {
        return Ok(serde_json::json!({ "cases": [] }).to_string());
    };
    let Some(gate) = &governance.gate else {
        return Err("policy.tests.yaml needs .kiwi/policy.cedar".into());
    };
    let results = policytest::run(gate, tests).map_err(text)?;
    Ok(serde_json::json!({
        "cases": results.iter().map(|r| serde_json::json!({
            "name": r.name,
            "passed": r.passed,
            "actual": r.actual,
            "expected": r.expected,
        })).collect::<Vec<_>>(),
    })
    .to_string())
}

/// One change of a proposal, as `kiwi_propose` takes it: `{section, content}`,
/// `{path, set}`, `{path, content}` or `{path}`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangeJson {
    /// A section id.
    #[serde(default)]
    pub section: Option<String>,
    /// A file.
    #[serde(default)]
    pub path: Option<String>,
    /// New content (a section body or a whole file).
    #[serde(default)]
    pub content: Option<String>,
    /// Frontmatter keys.
    #[serde(default)]
    pub set: Option<BTreeMap<String, serde_json::Value>>,
}

impl ChangeJson {
    fn edit(self) -> ApiResult<Edit> {
        match (self.section, self.path, self.content, self.set) {
            (Some(id), None, Some(body), None) => Ok(Edit::Section { id, body }),
            (None, Some(path), None, Some(keys)) => Ok(Edit::Set { path, keys }),
            (None, Some(path), Some(content), None) => Ok(Edit::Write { path, content }),
            (None, Some(path), None, None) => Ok(Edit::Delete { path }),
            _ => Err("a change is {section, content}, {path, set}, {path, content} or {path}".into()),
        }
    }
}

/// The request of [`propose_targets`] and [`propose()`].
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProposeRequest {
    /// The author.
    pub identity: IdentityJson,
    /// The changes, in order.
    pub changes: Vec<ChangeJson>,
    /// The text at the base of every target (for [`propose()`]), by file.
    #[serde(default)]
    pub files: BTreeMap<String, String>,
}

fn edits(changes: Vec<ChangeJson>) -> ApiResult<Vec<Edit>> {
    changes.into_iter().map(ChangeJson::edit).collect()
}

/// The files a proposal reads at its base (the served manifest): `[{file, blob}]`.
pub fn propose_targets(manifest: &[u8], request: &str, blocks: &dyn BlockSource) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let request: ProposeRequest = serde_json::from_str(request).map_err(text)?;
    let targets = propose::targets(&manifest, blocks, &edits(request.changes)?).map_err(text)?;
    serde_json::to_string(&targets).map_err(text)
}

/// Plans a proposal on the served manifest: `{"status": "planned", changes, merge,
/// lint, owner_review, review_owners, notes, compiled}`, `{"status": "refused",
/// message}` (a message for the author) or `{"status": "failed", message}` (for the
/// audit log only).
pub fn propose(manifest: &[u8], request: &str, blocks: &dyn BlockSource) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let request: ProposeRequest = serde_json::from_str(request).map_err(text)?;
    let governance = Governance::parse(manifest.governance.clone()).map_err(text)?;
    let identity = identity_of(request.identity);
    let edits = edits(request.changes)?;
    let outcome = propose::plan(&ProposeInput {
        manifest: &manifest,
        blocks,
        governance: &governance,
        identity: &identity,
        edits: &edits,
        files: &request.files,
    });
    let json = match outcome {
        Ok(proposal) => {
            let mut value = serde_json::to_value(&proposal).map_err(text)?;
            if let Some(map) = value.as_object_mut() {
                map.insert("status".into(), "planned".into());
            }
            value
        }
        Err(ProposeError::Refused(message)) => serde_json::json!({ "status": "refused", "message": message }),
        Err(ProposeError::Failed(message)) => serde_json::json!({ "status": "failed", "message": message }),
    };
    Ok(json.to_string())
}

/// The ids documents written over a snapshot (`manifest`, or none) would share with other
/// documents, as JSON `[{doc, key, holder}]`: refuse those documents.
pub fn claims(manifest: Option<&[u8]>, docs: &[Vec<u8>], blocks: &dyn BlockSource) -> ApiResult<String> {
    let manifest = manifest.map(Manifest::decode).transpose().map_err(text)?;
    let docs: Vec<CompiledDoc> = docs
        .iter()
        .map(|d| CompiledDoc::decode(d))
        .collect::<Result<_, _>>()
        .map_err(text)?;
    let claims = propose::claims(manifest.as_ref(), blocks, &docs).map_err(text)?;
    serde_json::to_string(&claims).map_err(text)
}

/// The source line of each atom id a manifest holds, as JSON `{"<id>": line}`: what a
/// lint finding (which names its atom) is annotated at.
pub fn atom_lines(manifest: &[u8], ids: &str, blocks: &dyn BlockSource) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let ids: Vec<String> = serde_json::from_str(ids).map_err(text)?;
    let snapshot = kiwi_engine::SnapshotView::open(&manifest, blocks).map_err(text)?;
    let mut out = serde_json::Map::new();
    for id in ids {
        for holder in snapshot.holders(&kiwi_core::text::key(&id)).map_err(text)? {
            if holder.kinds & kiwi_core::model::key_kind::ATOM_ID == 0 {
                continue;
            }
            // An alias (a section merged into its parent) is at its holder's line.
            let row = snapshot.atom_row(holder.segment, holder.local).map_err(text)?;
            out.insert(id.clone(), serde_json::Value::from(row.line));
            break;
        }
    }
    Ok(serde_json::Value::Object(out).to_string())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn policy_labels_are_found() {
        let policy = r#"permit (principal, action, resource) when { resource.label == "public" };
permit (principal, action, resource) when { "internal" == resource.label };
permit (principal, action, resource) when { resource.label in ["finance", "hr"] };"#;
        assert_eq!(
            policy_labels(policy).into_iter().collect::<Vec<_>>(),
            ["finance", "hr", "internal", "public"]
        );
    }
}
