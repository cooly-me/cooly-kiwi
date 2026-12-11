//! What every query step knows of a snapshot without reading a segment: the global
//! order of its atoms (ordinals), the view of the caller, and which shard holds which
//! segment.

use std::collections::BTreeSet;

use kiwi_core::manifest::Manifest;
use kiwi_core::{ClassId, ContentId, KiwiError, Result};

/// The global order of a snapshot's atoms. The atom at position `p` of the manifest's
/// documents' concatenated atom ranges has ordinal `p`; ordinals are the same whatever
/// segments hold the documents, so every tie, list and walk is ordered by them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ords {
    starts: Vec<u32>,
    total: u32,
}

impl Ords {
    /// The ordinals of `manifest`.
    pub fn new(manifest: &Manifest) -> Result<Self> {
        let mut starts = Vec::with_capacity(manifest.docs.len());
        let mut total = 0u32;
        for doc in &manifest.docs {
            starts.push(total);
            total = total
                .checked_add(doc.atom_count)
                .ok_or_else(|| KiwiError::Corrupt("a snapshot holds more than 4 billion atoms".into()))?;
        }
        Ok(Self { starts, total })
    }

    /// The number of live atoms.
    pub fn total(&self) -> u32 {
        self.total
    }

    /// The ordinal of document `doc`'s root.
    pub fn start(&self, doc: usize) -> u32 {
        self.starts.get(doc).copied().unwrap_or(self.total)
    }

    /// The index (in the manifest) of the document holding ordinal `ord`.
    pub fn doc_of(&self, ord: u32) -> Option<usize> {
        if ord >= self.total {
            return None;
        }
        Some(self.starts.partition_point(|start| *start <= ord) - 1)
    }
}

/// A decoded snapshot with its ordinals.
#[derive(Debug, Clone)]
pub struct Snapshot {
    /// The manifest.
    pub manifest: Manifest,
    /// Its ordinals.
    pub ords: Ords,
}

impl Snapshot {
    /// Decodes a manifest.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        Self::new(Manifest::decode(bytes)?)
    }

    /// A manifest with its ordinals.
    pub fn new(manifest: Manifest) -> Result<Self> {
        let ords = Ords::new(&manifest)?;
        Ok(Self { manifest, ords })
    }

    /// The document `ord` belongs to and the ordinal of its root.
    pub fn doc_and_root(&self, ord: u32) -> Option<(usize, u32)> {
        let doc = self.ords.doc_of(ord)?;
        Some((doc, self.ords.start(doc)))
    }

    /// The ordinals `start..end` of the document `ord` belongs to.
    pub fn doc_range(&self, ord: u32) -> Option<(u32, u32)> {
        let doc = self.ords.doc_of(ord)?;
        let start = self.ords.start(doc);
        Some((start, start + self.manifest.docs[doc].atom_count))
    }

    /// The path of the document `ord` belongs to.
    pub fn path_of(&self, ord: u32) -> Option<&str> {
        let doc = self.ords.doc_of(ord)?;
        Some(self.manifest.docs[doc].path.as_str())
    }
}

/// How a snapshot's segments are spread over shards: each segment is held by exactly
/// one shard. Answers never depend on the layout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    /// The segments of each shard, as indexes in the manifest.
    pub shards: Vec<Vec<u32>>,
    shard_of: Vec<usize>,
}

impl Layout {
    /// One shard holding every segment.
    pub fn single(manifest: &Manifest) -> Self {
        let all: Vec<u32> = (0..manifest.segments.len() as u32).collect();
        Self {
            shard_of: vec![0; all.len()],
            shards: vec![all],
        }
    }

    /// The layout of `shards`, each a list of segment ids, which together must name
    /// every segment of `manifest` exactly once.
    pub fn new(manifest: &Manifest, shards: &[Vec<ContentId>]) -> Result<Self> {
        let mut shard_of: Vec<Option<usize>> = vec![None; manifest.segments.len()];
        let mut indexes = Vec::with_capacity(shards.len());
        for (shard, ids) in shards.iter().enumerate() {
            let mut held = Vec::with_capacity(ids.len());
            for id in ids {
                let index = manifest
                    .segments
                    .iter()
                    .position(|s| s.id == *id)
                    .ok_or_else(|| KiwiError::InvalidInput(format!("segment {id} is not in the snapshot")))?;
                if shard_of[index].replace(shard).is_some() {
                    return Err(KiwiError::InvalidInput(format!("segment {id} is in two shards")));
                }
                held.push(index as u32);
            }
            held.sort_unstable();
            indexes.push(held);
        }
        let shard_of = shard_of
            .into_iter()
            .enumerate()
            .map(|(i, s)| {
                s.ok_or_else(|| {
                    KiwiError::InvalidInput(format!("segment {} is in no shard", manifest.segments[i].id))
                })
            })
            .collect::<Result<_>>()?;
        Ok(Self {
            shards: indexes,
            shard_of,
        })
    }

    /// The shard holding segment `segment`.
    pub fn shard_of_segment(&self, segment: u32) -> usize {
        self.shard_of.get(segment as usize).copied().unwrap_or(0)
    }

    /// The shard holding the document of ordinal `ord`.
    pub fn shard_of(&self, snapshot: &Snapshot, ord: u32) -> Option<usize> {
        let doc = snapshot.ords.doc_of(ord)?;
        Some(self.shard_of_segment(snapshot.manifest.docs[doc].segment))
    }
}

/// The classes a caller may read: the result of the policy gate for one identity.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct View {
    classes: BTreeSet<ClassId>,
}

impl View {
    /// A view of `classes`.
    pub fn new(classes: impl IntoIterator<Item = ClassId>) -> Self {
        Self {
            classes: classes.into_iter().collect(),
        }
    }

    /// Parses hexadecimal class ids.
    pub fn from_hex<S: AsRef<str>>(classes: &[S]) -> Result<Self> {
        Ok(Self::new(
            classes
                .iter()
                .map(|c| ClassId::from_hex(c.as_ref()))
                .collect::<Result<Vec<_>>>()?,
        ))
    }

    /// The classes, hexadecimal and sorted.
    pub fn to_hex(&self) -> Vec<String> {
        self.classes.iter().map(ClassId::to_hex).collect()
    }

    /// Whether atoms of `class` are readable.
    pub fn allows(&self, class: &ClassId) -> bool {
        self.classes.contains(class)
    }

    /// Whether the caller may read anything of `manifest`.
    pub fn sees_any(&self, manifest: &Manifest) -> bool {
        manifest.classes.iter().any(|(id, _)| self.allows(id))
    }

    /// The view narrowed to `other`'s classes too.
    pub fn intersect(&self, other: &View) -> View {
        View {
            classes: self.classes.intersection(&other.classes).copied().collect(),
        }
    }
}

/// The view of `identity` in `manifest`, judged by the governance `governance` carries
/// (the manifest's own, or, for a pinned snapshot, the current one). No policy reads
/// nothing.
pub fn view_of(
    manifest: &Manifest,
    governance: &Manifest,
    identity: &kiwi_policy::Identity,
) -> std::result::Result<View, crate::EngineError> {
    let governance = crate::Governance::parse(governance.governance.clone())?;
    let Some(gate) = &governance.gate else {
        return Ok(View::default());
    };
    Ok(View::new(
        gate.allowed_classes(&manifest.classes, identity)
            .map_err(|e| crate::EngineError::Governance(e.to_string()))?,
    ))
}

/// The classes of `manifest` an embedder's policy lets it read: the only ones whose
/// vectors exist and may be scanned.
pub fn embedder_view(
    manifest: &Manifest,
    embedder: &crate::EmbedderSpec,
) -> std::result::Result<View, crate::EngineError> {
    let governance = crate::Governance::parse(manifest.governance.clone())?;
    Ok(View::new(
        manifest
            .classes
            .iter()
            .filter(|(_, chain)| governance.embedder_allows(embedder, chain))
            .map(|(id, _)| *id),
    ))
}
