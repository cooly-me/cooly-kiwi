//! The two-tier merge: the base and every delta become one new base segment holding
//! the live documents only. The snapshot it describes is the same (same commit, same
//! global order, statistics, keys, edges and lint); only its layout changes.

use roaring::RoaringBitmap;

use kiwi_core::manifest::{Manifest, SegmentEntry, Tier};
use kiwi_core::{ContentId, KiwiError};
use kiwi_index::{IndexedDoc, SegmentReader, build_segment};

use crate::assemble::live_stats;
use crate::error::Result;
use crate::io::{BlockSource, SegmentRange};

/// The result of a merge.
#[derive(Debug, Clone)]
pub struct Merged {
    /// The new base segment (none when the snapshot has no documents).
    pub segment: Option<(ContentId, Vec<u8>)>,
    /// The new manifest.
    pub manifest: Manifest,
    /// Its bytes.
    pub manifest_bytes: Vec<u8>,
    /// Its content address.
    pub manifest_id: ContentId,
}

/// Merges every segment of `manifest` into one base.
pub fn merge(manifest: &Manifest, blocks: &dyn BlockSource) -> Result<Merged> {
    let mut decoded: Vec<Vec<Option<IndexedDoc>>> = Vec::with_capacity(manifest.segments.len());
    for segment in &manifest.segments {
        let reader = SegmentReader::open(SegmentRange::new(blocks, segment.id), segment.bytes)?;
        decoded.push(reader.decode_all()?.into_iter().map(Some).collect());
    }
    let mut docs = Vec::with_capacity(manifest.docs.len());
    for entry in &manifest.docs {
        let doc = decoded
            .get_mut(entry.segment as usize)
            .and_then(|docs| docs.get_mut(entry.doc as usize))
            .and_then(Option::take)
            .ok_or_else(|| KiwiError::Corrupt(format!("{} is missing from its segment", entry.path)))?;
        if doc.path != entry.path {
            return Err(KiwiError::Corrupt(format!("{} points at {}", entry.path, doc.path)).into());
        }
        docs.push(doc);
    }
    let mut next = manifest.clone();
    let segment = if docs.is_empty() {
        next.segments = Vec::new();
        None
    } else {
        let bytes = build_segment(&docs, &manifest.compile_revision)?;
        let id = ContentId::of(&bytes);
        let mut first = 0u32;
        for (i, entry) in next.docs.iter_mut().enumerate() {
            entry.segment = 0;
            entry.doc = i as u32;
            entry.first_atom = first;
            first += entry.atom_count;
        }
        next.segments = vec![SegmentEntry {
            id,
            tier: Tier::Base,
            bytes: bytes.len() as u64,
            docs: docs.len() as u32,
            atoms: first,
            tombstones: RoaringBitmap::new(),
        }];
        Some((id, bytes))
    };
    next.stats = live_stats(&next.docs);
    next.validate()?;
    let manifest_bytes = next.encode()?;
    let manifest_id = ContentId::of(&manifest_bytes);
    Ok(Merged {
        segment,
        manifest: next,
        manifest_bytes,
        manifest_id,
    })
}
