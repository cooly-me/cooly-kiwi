//! What a host embeds: the passages of the atoms its embedder's policy lets it read,
//! each with the hash its vector is supplied under. Atoms of other classes never
//! leave the engine.

use serde::Serialize;

use kiwi_compile::CompiledDoc;
use kiwi_core::manifest::Manifest;

use crate::assemble::{NoVectors, Vectoring};
use crate::error::{EngineError, Result};
use crate::governance::{EmbedderSpec, Governance};
use crate::io::BlockSource;
use crate::snapshot::SnapshotView;

/// One passage to embed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Passage {
    /// The atom's id.
    pub atom: String,
    /// The hash its vector is supplied under, hex.
    pub hash: String,
    /// The text.
    pub text: String,
}

/// The passages of a compiled document that `embedder` may read.
pub fn passages(doc: &CompiledDoc, governance: &Governance, embedder: &EmbedderSpec) -> Vec<Passage> {
    let vectoring = Vectoring::new(Some(embedder), governance, &NoVectors);
    doc.atoms
        .iter()
        .filter_map(|atom| {
            let (text, hash) = vectoring.passage(&atom.l0, &atom.body, &atom.chain)?;
            Some(Passage {
                atom: atom.id.clone(),
                hash: kiwi_core::ids::hex(&hash),
                text,
            })
        })
        .collect()
}

/// The passages that `embedder` may read of documents kept in `manifest` (a plan's
/// `refresh`), read from their segments.
pub fn kept_passages(
    manifest: &Manifest,
    blocks: &dyn BlockSource,
    governance: &Governance,
    embedder: &EmbedderSpec,
    paths: &[String],
) -> Result<Vec<Passage>> {
    let view = SnapshotView::open(manifest, blocks)?;
    let vectoring = Vectoring::new(Some(embedder), governance, &NoVectors);
    let mut out = Vec::new();
    for path in paths {
        let entry = manifest
            .doc(path)
            .ok_or_else(|| EngineError::Invalid(format!("{path} is not in the snapshot")))?;
        let stored = view.reader(entry.segment)?.stored_doc(entry.doc)?;
        for ((atom, body), chain) in stored.atoms.iter().zip(&stored.bodies).zip(&stored.chains) {
            if let Some((text, hash)) = vectoring.passage(&atom.l0, body, chain) {
                out.push(Passage {
                    atom: atom.id.clone(),
                    hash: kiwi_core::ids::hex(&hash),
                    text,
                });
            }
        }
    }
    Ok(out)
}
