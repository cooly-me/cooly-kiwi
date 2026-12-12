//! A snapshot read through its manifest and segments: live documents and atoms only.
//!
//! Lookups go to every segment by range (the keyed tables, the reverse-edge table, single
//! document and atom records) and drop what the segment's tombstones mark dead, so
//! reading one document or one key costs the same whatever the corpus's size.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;

use kiwi_core::manifest::Manifest;
use kiwi_core::model::{ResolveMode, key_kind};
use kiwi_core::segment::{AtomRow, DocRow};
use kiwi_core::{ContentId, KiwiError, Result};
use kiwi_index::SegmentReader;
use kiwi_lint::{IncomingEdge, LintDoc, LintSource, Resolved};

use crate::io::{BlockSource, SegmentRange};

/// A [`BlockSource`] with one more segment held in memory (a delta being assembled).
pub struct Overlay<'a> {
    base: &'a dyn BlockSource,
    extra: Option<(ContentId, &'a [u8])>,
}

impl<'a> Overlay<'a> {
    /// `base`, plus `extra` when given.
    pub fn new(base: &'a dyn BlockSource, extra: Option<(ContentId, &'a [u8])>) -> Self {
        Self { base, extra }
    }
}

impl BlockSource for Overlay<'_> {
    fn read(&self, segment: &ContentId, offset: u64, len: u64) -> Result<Cow<'_, [u8]>> {
        match self.extra {
            Some((id, bytes)) if id == *segment => kiwi_index::RangeSource::read(&bytes, offset, len),
            _ => self.base.read(segment, offset, len),
        }
    }
}

/// A local atom id as an index within its document of `count` atoms from `first`.
fn within(local: u32, first: u32, count: u32) -> Result<u32> {
    local
        .checked_sub(first)
        .filter(|i| *i < count)
        .ok_or_else(|| KiwiError::Corrupt("an edge leaves an atom outside its document".into()))
}

/// A live atom found by a lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holder {
    /// Index of its segment in the manifest.
    pub segment: u32,
    /// Its local id.
    pub local: u32,
    /// The kinds the key has for it.
    pub kinds: u8,
}

/// The live content of a snapshot.
pub struct SnapshotView<'a> {
    manifest: &'a Manifest,
    readers: Vec<SegmentReader<'a, SegmentRange<'a>>>,
    docs: RefCell<HashMap<(u32, u32), DocRow>>,
    atoms: RefCell<HashMap<(u32, u32), AtomRow>>,
    lint_docs: RefCell<HashMap<String, Option<LintDoc>>>,
}

impl std::fmt::Debug for SnapshotView<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SnapshotView")
            .field("commit", &self.manifest.commit)
            .field("segments", &self.readers.len())
            .finish()
    }
}

impl<'a> SnapshotView<'a> {
    /// Opens every segment of `manifest` from `blocks` (headers only).
    pub fn open(manifest: &'a Manifest, blocks: &'a dyn BlockSource) -> Result<Self> {
        let mut readers = Vec::with_capacity(manifest.segments.len());
        for segment in &manifest.segments {
            readers.push(SegmentReader::open(
                SegmentRange::new(blocks, segment.id),
                segment.bytes,
            )?);
        }
        Ok(Self {
            manifest,
            readers,
            docs: RefCell::default(),
            atoms: RefCell::default(),
            lint_docs: RefCell::default(),
        })
    }

    /// The manifest.
    pub fn manifest(&self) -> &Manifest {
        self.manifest
    }

    /// The reader of segment `index`.
    pub fn reader(&self, index: u32) -> Result<&SegmentReader<'a, SegmentRange<'a>>> {
        self.readers
            .get(index as usize)
            .ok_or_else(|| KiwiError::Corrupt(format!("segment {index} is missing")))
    }

    fn live(&self, segment: u32, local: u32) -> bool {
        self.manifest
            .segments
            .get(segment as usize)
            .is_some_and(|s| local < s.atoms && !s.tombstones.contains(local))
    }

    /// Document `index` of segment `segment`.
    pub fn doc_row(&self, segment: u32, index: u32) -> Result<DocRow> {
        if let Some(row) = self.docs.borrow().get(&(segment, index)) {
            return Ok(row.clone());
        }
        let row = self.reader(segment)?.doc(index)?;
        self.docs.borrow_mut().insert((segment, index), row.clone());
        Ok(row)
    }

    /// Atom `local` of segment `segment`.
    pub fn atom_row(&self, segment: u32, local: u32) -> Result<AtomRow> {
        if let Some(row) = self.atoms.borrow().get(&(segment, local)) {
            return Ok(row.clone());
        }
        let row = self.reader(segment)?.atom(local)?;
        self.atoms.borrow_mut().insert((segment, local), row.clone());
        Ok(row)
    }

    /// The live atoms `key` names in any segment, with the key's kinds for each.
    pub fn holders(&self, key: &str) -> Result<Vec<Holder>> {
        let mut out = Vec::new();
        for (segment, reader) in self.readers.iter().enumerate() {
            let segment = segment as u32;
            for (local, kinds) in reader.lookup(key)? {
                if self.live(segment, local) {
                    out.push(Holder {
                        segment,
                        local,
                        kinds,
                    });
                }
            }
        }
        Ok(out)
    }

    /// The live document at `path` as lint reads it.
    pub fn lint_doc_at(&self, segment: u32, index: u32) -> Result<LintDoc> {
        let row = self.doc_row(segment, index)?;
        let reader = self.reader(segment)?;
        let mut edges = Vec::new();
        for stored in reader.edges(row.first_edge, row.edge_count)? {
            let atom = self.atom_row(segment, stored.from)?.id;
            let mut edge = stored.edge;
            edge.from = within(stored.from, row.first_atom, row.atom_count)?;
            edges.push((atom, edge));
        }
        let mut terms = Vec::new();
        for (local, term, aliases) in reader.glossary(row.first_atom, row.atom_count)? {
            terms.push((self.atom_row(segment, local)?.id, term, aliases));
        }
        Ok(LintDoc {
            path: row.path,
            doc_id: row.doc_id,
            meta: row.meta,
            edges,
            terms,
        })
    }

    fn path_of(&self, segment: u32, local: u32) -> Result<(String, String)> {
        let atom = self.atom_row(segment, local)?;
        let doc = self.doc_row(segment, atom.doc)?;
        Ok((doc.path, atom.id))
    }
}

impl LintSource for SnapshotView<'_> {
    fn doc(&self, path: &str) -> Result<Option<LintDoc>> {
        if let Some(cached) = self.lint_docs.borrow().get(path) {
            return Ok(cached.clone());
        }
        let doc = match self.manifest.doc(path) {
            Some(entry) => Some(self.lint_doc_at(entry.segment, entry.doc)?),
            None => None,
        };
        self.lint_docs.borrow_mut().insert(path.to_owned(), doc.clone());
        Ok(doc)
    }

    fn resolve(&self, key: &str, mode: ResolveMode) -> Result<Option<Resolved>> {
        let wanted = match mode {
            ResolveMode::Document | ResolveMode::Mention => key_kind::DOC_ID,
            ResolveMode::Link => key_kind::IDS,
            ResolveMode::External => return Ok(None),
        };
        if key.is_empty() {
            return Ok(None);
        }
        for holder in self.holders(key)? {
            if holder.kinds & wanted != 0 {
                let (path, atom) = self.path_of(holder.segment, holder.local)?;
                return Ok(Some(Resolved { path, atom }));
            }
        }
        Ok(None)
    }

    fn incoming(&self, key: &str) -> Result<Vec<IncomingEdge>> {
        let mut out = Vec::new();
        for (segment, reader) in self.readers.iter().enumerate() {
            let segment = segment as u32;
            for stored in reader.incoming(key)? {
                if self.live(segment, stored.from) {
                    let atom = self.atom_row(segment, stored.from)?;
                    let doc = self.doc_row(segment, atom.doc)?;
                    let mut edge = stored.edge;
                    edge.from = within(stored.from, doc.first_atom, doc.atom_count)?;
                    out.push(IncomingEdge { path: doc.path, edge });
                }
            }
        }
        Ok(out)
    }

    fn definers(&self, key: &str) -> Result<Vec<(String, String)>> {
        let mut out = Vec::new();
        for holder in self.holders(key)? {
            if holder.kinds & key_kind::TERM != 0 {
                out.push(self.path_of(holder.segment, holder.local)?);
            }
        }
        Ok(out)
    }
}
