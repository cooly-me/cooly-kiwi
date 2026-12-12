//! The build-side calls: plan, compile, passages, assemble, backfill and merge.
//!
//! Byte formats:
//!
//! - a **compiled document** is `CompiledDoc::encode` (magic `KIWIDOC\0`);
//! - a **segment** and a **manifest** are the containers of `kiwi_core::segment` and
//!   `kiwi_core::manifest`, addressed by the BLAKE3 hash of their bytes (hex);
//! - **vectors** are records of `[passage hash: 32 bytes][dims: u32 LE][dims × f32 LE]`,
//!   one per embedded passage (see [`passages`] and [`kept_passages`]).
//!
//! JSON inputs name governance files by path with their text, e.g.
//! `{".kiwi/kiwi.toml": "...", "KIWIOWNERS": "..."}`, and the embedder as
//! `{"name": "embed", "model": "...", "dims": 256, "network": true}`.

use std::collections::BTreeMap;

use kiwi_compile::{CompiledDoc, compile_key as key_of};
use kiwi_core::codec::Reader;
use kiwi_core::manifest::{Manifest, MergePolicy, SourceKind};
use kiwi_core::model::AccessDecl;
use kiwi_engine::governance::EmbedderSpec;
use kiwi_engine::{
    AssembleInput, AssembleReport, Assembled, BlockSource, CompiledInput, EngineError, KeyConflict,
    LintDelta, RecordRules, TreeEntry, assemble as assemble_snapshot, backfill as backfill_snapshot,
    merge as merge_snapshot, plan as plan_build,
};
use kiwi_policy::PathDefaults;
use serde::{Deserialize, Serialize};

use super::{ApiResult, governance, text};

/// `KIWIOWNERS` defaults as JSON: `{"label": "internal", "groups": [], "owner": null}`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DefaultsJson {
    /// The access label.
    pub label: String,
    /// The access groups.
    #[serde(default)]
    pub groups: Vec<String>,
    /// The default owner.
    #[serde(default)]
    pub owner: Option<String>,
}

impl DefaultsJson {
    fn into_defaults(self) -> PathDefaults {
        PathDefaults {
            access: AccessDecl::new(self.label, self.groups),
            owner: self.owner,
        }
    }
}

/// The input of [`compile_key`].
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompileKeyInput {
    /// The file (with `.md`).
    pub path: String,
    /// The host's content id of its bytes.
    pub bytes_hash: String,
    /// Its `KIWIOWNERS` defaults.
    pub defaults: DefaultsJson,
    /// The text of `kiwi.toml` (absent: the defaults).
    #[serde(default)]
    pub kiwi_toml: Option<String>,
}

fn toml_governance(kiwi_toml: Option<String>) -> ApiResult<kiwi_engine::Governance> {
    let mut files = BTreeMap::new();
    if let Some(toml) = kiwi_toml {
        files.insert(kiwi_engine::governance::KIWI_TOML.to_owned(), toml);
    }
    governance(files)
}

/// The compile key of a document.
pub fn compile_key(input: &str) -> ApiResult<String> {
    let input: CompileKeyInput = serde_json::from_str(input).map_err(text)?;
    let config = toml_governance(input.kiwi_toml)?.compile_config();
    Ok(key_of(
        &input.path,
        &input.bytes_hash,
        &input.defaults.into_defaults(),
        &config,
    ))
}

/// The input of [`plan`].
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanInput {
    /// Every file of the commit's tree: `[path, blob]`.
    pub tree: Vec<(String, String)>,
    /// The governance files' text by path.
    pub governance: BTreeMap<String, String>,
    /// The corpus's embedder, if any.
    #[serde(default)]
    pub embedder: Option<EmbedderSpec>,
}

/// Plans a build: the JSON of a `BuildPlan` (`full`, `compile` with each document's
/// file, blob, compile key and defaults, `reuse`, `removed`, `files`, and `refresh`,
/// the kept documents whose vectors are written again: embed their [`kept_passages`]).
pub fn plan(previous: Option<&[u8]>, input: &str) -> ApiResult<String> {
    let input: PlanInput = serde_json::from_str(input).map_err(text)?;
    let previous = previous.map(Manifest::decode).transpose().map_err(text)?;
    let governance = governance(input.governance)?;
    let tree: Vec<TreeEntry> = input
        .tree
        .into_iter()
        .map(|(path, blob)| TreeEntry { path, blob })
        .collect();
    let plan = plan_build(previous.as_ref(), &tree, &governance, input.embedder.as_ref()).map_err(text)?;
    serde_json::to_string(&plan).map_err(text)
}

/// Compiles a document: its `CompiledDoc` bytes.
pub fn compile(path: &str, bytes: &[u8], defaults: &str, kiwi_toml: Option<String>) -> ApiResult<Vec<u8>> {
    let defaults: DefaultsJson = serde_json::from_str(defaults).map_err(text)?;
    let config = toml_governance(kiwi_toml)?.compile_config();
    let doc = kiwi_compile::compile(path, bytes, &defaults.into_defaults(), &config).map_err(text)?;
    Ok(doc.encode())
}

/// The passages of a compiled document that the embedder's policy lets it read, as JSON
/// `[{"atom", "hash", "text"}]`: embed these and nothing else.
pub fn passages(doc: &[u8], governance_files: &str, embedder: &str) -> ApiResult<String> {
    let doc = CompiledDoc::decode(doc).map_err(text)?;
    let governance = governance(serde_json::from_str(governance_files).map_err(text)?)?;
    let embedder: EmbedderSpec = serde_json::from_str(embedder).map_err(text)?;
    serde_json::to_string(&kiwi_engine::passages(&doc, &governance, &embedder)).map_err(text)
}

/// The passages of kept documents (a plan's `refresh`) that the embedder may read, from
/// the served manifest's segments, as JSON like [`passages`].
pub fn kept_passages(
    manifest: &[u8],
    paths: &str,
    embedder: &str,
    blocks: &dyn BlockSource,
) -> ApiResult<String> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let paths: Vec<String> = serde_json::from_str(paths).map_err(text)?;
    let embedder: EmbedderSpec = serde_json::from_str(embedder).map_err(text)?;
    let governance = kiwi_engine::Governance::parse(manifest.governance.clone()).map_err(text)?;
    let out = kiwi_engine::kept_passages(&manifest, blocks, &governance, &embedder, &paths).map_err(text)?;
    serde_json::to_string(&out).map_err(text)
}

/// Parses the vectors format.
pub fn parse_vectors(bytes: &[u8]) -> ApiResult<BTreeMap<[u8; 32], Vec<f32>>> {
    let mut r = Reader::new(bytes);
    let mut out = BTreeMap::new();
    while !r.is_done() {
        let hash: [u8; 32] = r.array().map_err(text)?;
        let dims = r.u32().map_err(text)? as usize;
        if dims > r.remaining() / 4 {
            return Err("a vector runs past the end of its buffer".into());
        }
        let mut vector = Vec::with_capacity(dims);
        for _ in 0..dims {
            vector.push(r.f32().map_err(text)?);
        }
        out.insert(hash, vector);
    }
    Ok(out)
}

/// A document of an assembly: its blob and compile key, beside its bytes.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocRef {
    /// Its blob id.
    pub blob: String,
    /// Its compile key.
    pub key: String,
}

/// The JSON request of [`assemble`].
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssembleRequest {
    /// `git`, `dir` or `records`.
    pub source: String,
    /// The commit (or flush) id.
    pub commit: String,
    /// The snapshot date.
    pub as_of: String,
    /// The plan's `full`.
    #[serde(default)]
    pub full: bool,
    /// The governance files' text by path.
    pub governance: BTreeMap<String, String>,
    /// The plan's `files`.
    #[serde(default)]
    pub files: Vec<(String, String)>,
    /// One entry per document, in the order of the documents' bytes.
    pub docs: Vec<DocRef>,
    /// The plan's `removed`.
    #[serde(default)]
    pub removed: Vec<String>,
    /// For a record corpus, its path prefixes.
    #[serde(default)]
    pub record_prefixes: Option<Vec<String>>,
    /// The corpus's embedder, if any.
    #[serde(default)]
    pub embedder: Option<EmbedderSpec>,
    /// The merge policy (default 8 deltas, 300 ‰ dead).
    #[serde(default)]
    pub max_deltas: Option<u32>,
    /// See `max_deltas`.
    #[serde(default)]
    pub max_dead_permille: Option<u32>,
}

/// What [`assemble`] answers besides bytes.
#[derive(Debug, Clone, Serialize)]
pub struct AssembleResult {
    /// The new segment's id, when documents changed.
    pub segment_id: Option<String>,
    /// The new manifest's id (absent when key checks failed).
    pub manifest_id: Option<String>,
    /// Key checks: empty when every new key names one atom.
    pub key_conflicts: Vec<KeyConflict>,
    /// Lint changes.
    pub lint: LintDelta,
    /// Whether to call merge now.
    pub merge_due: bool,
    /// Counts.
    pub report: AssembleReport,
}

/// The output of [`assemble`].
#[derive(Debug, Clone)]
pub struct AssembleOutput {
    /// The segment bytes.
    pub segment: Option<Vec<u8>>,
    /// The manifest bytes.
    pub manifest: Option<Vec<u8>>,
    /// The JSON of an [`AssembleResult`].
    pub json: String,
}

/// Assembles a snapshot: the changed documents' bytes in `docs`, the previous manifest
/// and its segments through `blocks`.
pub fn assemble(
    request: &str,
    previous: Option<&[u8]>,
    docs: &[Vec<u8>],
    vectors: &[u8],
    blocks: &dyn BlockSource,
) -> ApiResult<AssembleOutput> {
    let request: AssembleRequest = serde_json::from_str(request).map_err(text)?;
    if request.docs.len() != docs.len() {
        return Err(format!(
            "{} document refs for {} documents",
            request.docs.len(),
            docs.len()
        ));
    }
    let previous = previous.map(Manifest::decode).transpose().map_err(text)?;
    let governance = governance(request.governance)?;
    let vectors = parse_vectors(vectors)?;
    let mut inputs = Vec::with_capacity(docs.len());
    for (bytes, doc_ref) in docs.iter().zip(request.docs) {
        inputs.push(CompiledInput {
            doc: CompiledDoc::decode(bytes).map_err(text)?,
            blob: doc_ref.blob,
            key: doc_ref.key,
        });
    }
    let defaults = MergePolicy::default();
    let result = assemble_snapshot(AssembleInput {
        previous: previous.as_ref(),
        blocks,
        full: request.full,
        source: SourceKind::parse(&request.source).map_err(text)?,
        commit: request.commit,
        as_of: request.as_of,
        governance: &governance,
        files: request.files,
        docs: inputs,
        removed: request.removed,
        embedder: request.embedder,
        vectors: &vectors,
        records: request.record_prefixes.map(|prefixes| RecordRules { prefixes }),
        merge: MergePolicy {
            max_deltas: request.max_deltas.unwrap_or(defaults.max_deltas),
            max_dead_permille: request.max_dead_permille.unwrap_or(defaults.max_dead_permille),
        },
    });
    output(result)
}

fn output(result: Result<Assembled, EngineError>) -> ApiResult<AssembleOutput> {
    match result {
        Ok(assembled) => {
            let (segment_id, segment) = match assembled.segment {
                Some((id, bytes)) => (Some(id.to_hex()), Some(bytes)),
                None => (None, None),
            };
            let json = serde_json::to_string(&AssembleResult {
                segment_id,
                manifest_id: Some(assembled.manifest_id.to_hex()),
                key_conflicts: Vec::new(),
                lint: assembled.lint,
                merge_due: assembled.merge_due,
                report: assembled.report,
            })
            .map_err(text)?;
            Ok(AssembleOutput {
                segment,
                manifest: Some(assembled.manifest_bytes),
                json,
            })
        }
        Err(EngineError::KeyConflicts(conflicts)) => Ok(AssembleOutput {
            segment: None,
            manifest: None,
            json: serde_json::to_string(&AssembleResult {
                segment_id: None,
                manifest_id: None,
                key_conflicts: conflicts,
                lint: LintDelta::default(),
                merge_due: false,
                report: AssembleReport::default(),
            })
            .map_err(text)?,
        }),
        Err(other) => Err(other.to_string()),
    }
}

/// Writes again the vectors of the kept documents that need them (the plan's
/// `refresh`, after the embedder was unavailable, its policy changed or its model
/// changed), with no compile: `embedder` is the JSON of the embedder (or `null`),
/// `vectors` the vectors of their [`kept_passages`]. Answers like [`assemble`].
pub fn backfill(
    manifest: &[u8],
    embedder: &str,
    vectors: &[u8],
    blocks: &dyn BlockSource,
) -> ApiResult<AssembleOutput> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let embedder: Option<EmbedderSpec> = serde_json::from_str(embedder).map_err(text)?;
    let vectors = parse_vectors(vectors)?;
    output(backfill_snapshot(&manifest, blocks, embedder, &vectors))
}

/// The output of [`merge`].
#[derive(Debug, Clone)]
pub struct MergeOutput {
    /// The new base segment, when the snapshot has documents.
    pub segment: Option<Vec<u8>>,
    /// The new manifest.
    pub manifest: Vec<u8>,
    /// `{"segment_id": ..., "manifest_id": ...}`.
    pub json: String,
}

/// Merges a manifest's segments into one base.
pub fn merge(manifest: &[u8], blocks: &dyn BlockSource) -> ApiResult<MergeOutput> {
    let manifest = Manifest::decode(manifest).map_err(text)?;
    let merged = merge_snapshot(&manifest, blocks).map_err(text)?;
    let (segment_id, segment) = match merged.segment {
        Some((id, bytes)) => (Some(id.to_hex()), Some(bytes)),
        None => (None, None),
    };
    let json = serde_json::json!({
        "segment_id": segment_id,
        "manifest_id": merged.manifest_id.to_hex(),
    })
    .to_string();
    Ok(MergeOutput {
        segment,
        manifest: merged.manifest_bytes,
        json,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use std::borrow::Cow;
    use std::cell::RefCell;

    use kiwi_core::{ContentId, KiwiError};

    use super::*;
    use crate::api::{embedder_classes, manifest_summary, revision, view};

    struct Blobs(RefCell<BTreeMap<String, Vec<u8>>>);

    impl BlockSource for Blobs {
        fn read(&self, segment: &ContentId, offset: u64, len: u64) -> kiwi_core::Result<Cow<'_, [u8]>> {
            let blobs = self.0.borrow();
            let bytes = blobs
                .get(&segment.to_hex())
                .ok_or_else(|| KiwiError::InvalidInput("missing".into()))?;
            Ok(Cow::Owned(
                bytes[offset as usize..(offset + len) as usize].to_vec(),
            ))
        }
    }

    #[test]
    fn the_calls_build_merge_and_report_as_a_host_would_use_them() {
        let owners = "* label=internal owner=@docs\n";
        let policy = "permit (principal in Kiwi::Group::\"staff\", action == Kiwi::Action::\"read\", resource);\n\
                      permit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" };\n";
        let principals = "principals:\n  - id: alice\n    groups: [staff]\nclients:\n  - id: cli\n";
        let governance = BTreeMap::from([
            ("KIWIOWNERS".to_owned(), owners.to_owned()),
            (".kiwi/policy.cedar".to_owned(), policy.to_owned()),
            (".kiwi/principals.yaml".to_owned(), principals.to_owned()),
        ]);
        let embedder = serde_json::json!({ "name": "embed", "model": "m", "dims": 3, "network": true });
        let governance_json = serde_json::to_string(&governance).unwrap();
        let vector = |hash: &str, out: &mut Vec<u8>| {
            out.extend_from_slice(&kiwi_core::ids::unhex::<32>(hash).unwrap());
            out.extend_from_slice(&3u32.to_le_bytes());
            for v in [0.5f32, -1.0, 2.0] {
                out.extend_from_slice(&v.to_le_bytes());
            }
        };
        let docs = [
            ("a.md", "---\nid: A-1\nsummary: S.\n---\n# A\n\nSee [b](b.md).\n"),
            ("b.md", "---\nid: B-1\nsummary: S.\n---\n# B\n\nText.\n"),
        ];
        let blobs = Blobs(RefCell::new(BTreeMap::new()));
        let mut manifest: Option<Vec<u8>> = None;
        for round in 0..3 {
            let tree: Vec<(String, String)> = docs
                .iter()
                .map(|(p, t)| {
                    (
                        (*p).to_owned(),
                        // `a.md` changes once; `b.md` never does.
                        format!(
                            "{}-{}",
                            blake3::hash(t.as_bytes()).to_hex(),
                            if *p == "a.md" { round.min(1) } else { 0 }
                        ),
                    )
                })
                .chain([
                    ("KIWIOWNERS".to_owned(), "o1".to_owned()),
                    (".kiwi/policy.cedar".to_owned(), "p1".to_owned()),
                    (".kiwi/principals.yaml".to_owned(), "u1".to_owned()),
                ])
                .collect();
            let plan_json = plan(
                manifest.as_deref(),
                &serde_json::json!({ "tree": tree, "governance": governance, "embedder": embedder })
                    .to_string(),
            )
            .unwrap();
            let plan: serde_json::Value = serde_json::from_str(&plan_json).unwrap();
            let mut bytes = Vec::new();
            let mut refs = Vec::new();
            let mut vectors = Vec::new();
            for entry in plan["compile"].as_array().unwrap() {
                let file = entry["file"].as_str().unwrap();
                let text = docs.iter().find(|(p, _)| *p == file).unwrap().1;
                let key = compile_key(
                    &serde_json::json!({
                        "path": file,
                        "bytes_hash": entry["blob"],
                        "defaults": entry["defaults"],
                    })
                    .to_string(),
                )
                .unwrap();
                assert_eq!(
                    key,
                    entry["key"].as_str().unwrap(),
                    "the plan's key is the compile key"
                );
                let doc = compile(file, text.as_bytes(), &entry["defaults"].to_string(), None).unwrap();
                let passages: serde_json::Value = serde_json::from_str(
                    &super::passages(&doc, &governance_json, &embedder.to_string()).unwrap(),
                )
                .unwrap();
                // The embedder is down in the first round: its vectors are backfilled.
                for p in passages.as_array().unwrap() {
                    if round > 0 {
                        vector(p["hash"].as_str().unwrap(), &mut vectors);
                    }
                }
                bytes.push(doc);
                refs.push(serde_json::json!({ "blob": entry["blob"], "key": key }));
            }
            let request = serde_json::json!({
                "source": "git",
                "commit": format!("c{round}"),
                "as_of": "2026-12-01",
                "full": plan["full"],
                "governance": governance,
                "files": plan["files"],
                "docs": refs,
                "removed": plan["removed"],
                "max_deltas": 1,
                "embedder": embedder,
            });
            let out = assemble(
                &request.to_string(),
                manifest.as_deref(),
                &bytes,
                &vectors,
                &blobs,
            )
            .unwrap();
            let result: serde_json::Value = serde_json::from_str(&out.json).unwrap();
            assert!(result["key_conflicts"].as_array().unwrap().is_empty());
            if let (Some(id), Some(segment)) = (result["segment_id"].as_str(), out.segment) {
                blobs.0.borrow_mut().insert(id.to_owned(), segment);
            }
            manifest = out.manifest;
            if result["merge_due"] == true {
                let merged = merge(manifest.as_deref().unwrap(), &blobs).unwrap();
                let ids: serde_json::Value = serde_json::from_str(&merged.json).unwrap();
                blobs.0.borrow_mut().insert(
                    ids["segment_id"].as_str().unwrap().to_owned(),
                    merged.segment.unwrap(),
                );
                manifest = Some(merged.manifest);
            }
        }
        let summary: serde_json::Value =
            serde_json::from_str(&manifest_summary(manifest.as_deref().unwrap()).unwrap()).unwrap();
        assert_eq!(
            summary["vectors_missing"], 1,
            "b.md kept its place and lacks its vector"
        );
        // The backfill: the kept document's passages, embedded, then written again.
        let plan: serde_json::Value = serde_json::from_str(
            &plan(
                manifest.as_deref(),
                &serde_json::json!({ "tree": [], "governance": governance, "embedder": embedder })
                    .to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(
            plan["removed"].as_array().unwrap().len() == 2,
            "an empty tree removes both"
        );
        let kept = kept_passages(
            manifest.as_deref().unwrap(),
            "[\"b\"]",
            &embedder.to_string(),
            &blobs,
        )
        .unwrap();
        let kept: serde_json::Value = serde_json::from_str(&kept).unwrap();
        let mut vectors = Vec::new();
        for p in kept.as_array().unwrap() {
            vector(p["hash"].as_str().unwrap(), &mut vectors);
        }
        let out = backfill(
            manifest.as_deref().unwrap(),
            &embedder.to_string(),
            &vectors,
            &blobs,
        )
        .unwrap();
        let result: serde_json::Value = serde_json::from_str(&out.json).unwrap();
        assert_eq!(result["report"]["refreshed"], 1);
        assert_eq!(result["report"]["vectors_missing"], 0);
        let manifest = out.manifest.unwrap();
        let view: serde_json::Value = serde_json::from_str(
            &view(
                &manifest,
                r#"{"principal":"alice","client":"cli","channel":"http"}"#,
                None,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(view["classes"].as_array().unwrap().len(), 1);
        let classes: serde_json::Value =
            serde_json::from_str(&embedder_classes(&manifest, &embedder.to_string(), None).unwrap()).unwrap();
        assert_eq!(classes["classes"], view["classes"]);
        let summary: serde_json::Value = serde_json::from_str(&manifest_summary(&manifest).unwrap()).unwrap();
        assert_eq!(summary["commit"], "c2");
        assert_eq!(summary["docs"], 2);
        assert_eq!(
            summary["segments"].as_array().unwrap().len(),
            2,
            "the base and the backfill's delta"
        );
        assert_eq!(summary["vectors_missing"], 0);
        assert!(revision().starts_with("compile-"));
        assert!(parse_vectors(&[1, 2, 3]).is_err());
    }
}
