//! The logical content of a snapshot, independent of how its documents are laid out in
//! segments: what an incrementally built snapshot and a fresh build of the same commit
//! must agree on.

use std::collections::BTreeMap;

use kiwi_core::ClassId;
use kiwi_core::manifest::{ClassStats, EmbedderState, Manifest, SourceKind, VectorCounts};
use kiwi_core::model::{AccessDecl, Finding, SymEdge};
use kiwi_index::{IndexedDoc, SegmentReader, doc_keys};
use kiwi_lint::LintSource;

use crate::error::Result;
use crate::io::{BlockSource, SegmentRange};
use crate::snapshot::SnapshotView;

/// Everything a snapshot answers from, in its global order.
#[derive(Debug, Clone, PartialEq)]
pub struct Logical {
    /// The corpus namespace.
    pub namespace: String,
    /// The compile revision.
    pub compile_revision: String,
    /// The source kind.
    pub source: SourceKind,
    /// The commit.
    pub commit: String,
    /// The snapshot date.
    pub as_of: String,
    /// The compile configuration hash.
    pub config_hash: [u8; 32],
    /// The governance files.
    pub governance: Vec<(String, Vec<u8>)>,
    /// The record governance pin.
    pub governance_pin: Option<[u8; 32]>,
    /// The tracked governance files' blobs.
    pub files: Vec<(String, String)>,
    /// The live documents in the global order, with every indexed field.
    pub docs: Vec<IndexedDoc>,
    /// Live classes.
    pub classes: Vec<(ClassId, Vec<AccessDecl>)>,
    /// Live statistics per class, summed over segments.
    pub stats: BTreeMap<ClassId, ClassStats>,
    /// Every key of every live document, resolved across segments to `(atom id,
    /// kinds)`.
    pub keys: BTreeMap<String, Vec<(String, u8)>>,
    /// Every edge target key, with the live edges that name it `(source path, edge)`.
    pub incoming: BTreeMap<String, Vec<(String, SymEdge)>>,
    /// Lint findings.
    pub lint: Vec<Finding>,
    /// The embedder and the classes it may read.
    pub embedder: Option<EmbedderState>,
    /// Each document's vector counts, in the global order.
    pub vectors: Vec<(String, VectorCounts)>,
}

/// Reads the logical content of a snapshot.
pub fn logical(manifest: &Manifest, blocks: &dyn BlockSource) -> Result<Logical> {
    let mut decoded: Vec<Vec<Option<IndexedDoc>>> = Vec::new();
    for segment in &manifest.segments {
        let reader = SegmentReader::open(SegmentRange::new(blocks, segment.id), segment.bytes)?;
        decoded.push(reader.decode_all()?.into_iter().map(Some).collect());
    }
    let mut docs = Vec::with_capacity(manifest.docs.len());
    for entry in &manifest.docs {
        let doc = decoded
            .get_mut(entry.segment as usize)
            .and_then(|d| d.get_mut(entry.doc as usize))
            .and_then(Option::take)
            .ok_or_else(|| kiwi_core::KiwiError::Corrupt(format!("{} is missing", entry.path)))?;
        docs.push(doc);
    }
    let view = SnapshotView::open(manifest, blocks)?;
    let mut keys = BTreeMap::new();
    let mut incoming = BTreeMap::new();
    for doc in &docs {
        for key in doc_keys(doc).into_keys() {
            if keys.contains_key(&key) {
                continue;
            }
            let mut holders = Vec::new();
            for holder in view.holders(&key)? {
                holders.push((view.atom_row(holder.segment, holder.local)?.id, holder.kinds));
            }
            holders.sort();
            keys.insert(key, holders);
        }
        for edge in &doc.edges {
            if edge.key.is_empty() || incoming.contains_key(&edge.key) {
                continue;
            }
            let mut sources: Vec<(String, SymEdge)> = view
                .incoming(&edge.key)?
                .into_iter()
                .map(|e| (e.path, e.edge))
                .collect();
            sources.sort();
            incoming.insert(edge.key.clone(), sources);
        }
    }
    let mut stats: BTreeMap<ClassId, ClassStats> = BTreeMap::new();
    for ((_, class), s) in &manifest.stats {
        stats.entry(*class).or_default().add(s);
    }
    Ok(Logical {
        namespace: manifest.namespace.clone(),
        compile_revision: manifest.compile_revision.clone(),
        source: manifest.source,
        commit: manifest.commit.clone(),
        as_of: manifest.as_of.clone(),
        config_hash: manifest.config_hash,
        governance: manifest.governance.clone(),
        governance_pin: manifest.governance_pin,
        files: manifest.files.clone(),
        docs,
        classes: manifest.classes.clone(),
        stats,
        keys,
        incoming,
        lint: manifest.lint.clone(),
        embedder: manifest.embedder.clone(),
        vectors: manifest
            .docs
            .iter()
            .map(|d| (d.path.clone(), d.vectors))
            .collect(),
    })
}
