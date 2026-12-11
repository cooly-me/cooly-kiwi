//! A record corpus's memtable on its shard: the records indexed into a segment kept in
//! memory, searchable like the snapshot's atoms, under the same view filtering.

use std::collections::BTreeMap;
use std::rc::Rc;

use kiwi_compile::CompiledDoc;
use kiwi_core::codec::Reader;
use kiwi_core::codec::Writer;
use kiwi_core::manifest::ClassStats;
use kiwi_core::{ClassId, ContentId, KiwiError, Result};
use kiwi_index::{Analyzer, IndexedDoc, SegmentReader, build_segment};

use super::{Held, MEMTABLE_SEGMENT, MemDoc, Memtable, ShardEngine};
use crate::assemble::{CompiledInput, VectorSource, Vectoring, doc_stats, index_doc};
use crate::governance::{EmbedderSpec, Governance};
use crate::query::cache::CachedSegment;
use crate::query::ops::{OverlayClass, OverlayDoc, OverlayResponse, OverlayStats};

/// One memtable row as the host's `MemtableReader` holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemtableRow {
    /// The record's path (with `.md`).
    pub path: String,
    /// Its monotonic version.
    pub version: u64,
    /// Whether it is a delete, kept until it is flushed.
    pub deleted: bool,
    /// The compiled record (`CompiledDoc` bytes); `None` for a delete.
    pub body: Option<Vec<u8>>,
    /// Its vectors, as the build takes them (`[passage hash: 32][dims: u32 LE][dims ×
    /// f32 LE]` records); `None` until it is embedded.
    pub vector: Option<Vec<u8>>,
}

/// Vectors by passage hash.
struct RowVectors(BTreeMap<[u8; 32], Vec<f32>>);

impl VectorSource for RowVectors {
    fn vector(&self, passage_hash: &[u8; 32]) -> Option<&[f32]> {
        self.0.get(passage_hash).map(Vec::as_slice)
    }
}

fn parse_vectors(bytes: &[u8], into: &mut BTreeMap<[u8; 32], Vec<f32>>) -> Result<()> {
    let mut r = Reader::new(bytes);
    while !r.is_done() {
        let hash: [u8; 32] = r.array()?;
        let dims = r.u32()? as usize;
        if dims > r.remaining() / 4 {
            return Err(KiwiError::Corrupt("a memtable vector runs past its row".into()));
        }
        let mut vector = Vec::with_capacity(dims);
        for _ in 0..dims {
            vector.push(r.f32()?);
        }
        into.insert(hash, vector);
    }
    Ok(())
}

/// One memtable row as a shard holds it between changes: its record indexed once.
#[derive(Debug, Clone)]
pub(super) struct HeldRow {
    version: u64,
    deleted: bool,
    has_vector: bool,
    doc: Option<IndexedDoc>,
}

impl ShardEngine {
    /// Replaces this shard's memtable with `rows` (one per path, as the host's reader
    /// scans them), indexing every record into a segment held in memory. The host calls
    /// it when it opens the engine, then [`apply_memtable`](Self::apply_memtable) with what
    /// changed; a run that saw another state is refused as stale.
    pub fn set_memtable(&mut self, rows: &[MemtableRow]) -> Result<()> {
        self.mem_rows.clear();
        self.apply_memtable(rows, &[])
    }

    /// Applies what changed in the memtable since the host last told this shard: `rows`
    /// written (added or replaced, tombstones included) and the paths `removed` from it.
    /// Only those records are indexed; the memtable is then exactly what
    /// [`set_memtable`](Self::set_memtable) would make of all its rows.
    pub fn apply_memtable(&mut self, rows: &[MemtableRow], removed: &[String]) -> Result<()> {
        let manifest = &self.snapshot.manifest;
        let governance = Governance::parse(manifest.governance.clone())
            .map_err(|e| KiwiError::Corrupt(format!("the snapshot's governance: {e}")))?;
        let embedder = manifest.embedder.as_ref().map(|e| EmbedderSpec {
            name: e.name.clone(),
            model: e.model.clone(),
            dims: e.dims,
            network: e.network,
        });
        for path in removed {
            self.mem_rows.remove(path);
        }
        let mut analyzer = Analyzer::new();
        for row in rows {
            let doc = match (&row.body, row.deleted) {
                (Some(body), false) => {
                    let mut vectors = BTreeMap::new();
                    if let Some(bytes) = &row.vector {
                        parse_vectors(bytes, &mut vectors)?;
                    }
                    let vectors = RowVectors(vectors);
                    let vectoring = Vectoring::new(embedder.as_ref(), &governance, &vectors);
                    let doc = CompiledDoc::decode(body)
                        .map_err(|e| KiwiError::Corrupt(format!("a memtable row: {e}")))?;
                    let input = CompiledInput {
                        doc,
                        blob: format!("record:{}", row.version),
                        key: format!("record:{}:{}", row.path, row.version),
                    };
                    let (indexed, _) = index_doc(&input, &vectoring, &mut analyzer)
                        .map_err(|e| KiwiError::Corrupt(format!("a memtable row: {e}")))?;
                    Some(indexed)
                }
                _ => None,
            };
            self.mem_rows.insert(
                row.path.clone(),
                HeldRow {
                    version: row.version,
                    deleted: row.deleted,
                    has_vector: row.vector.is_some(),
                    doc,
                },
            );
        }
        self.index_memtable()
    }

    /// Builds the memtable's segment and overlay from the rows held.
    fn index_memtable(&mut self) -> Result<()> {
        let manifest = &self.snapshot.manifest;
        let mut version = Writer::new();
        version.str("kiwi-memtable-1");
        let mut replaces = Vec::new();
        let mut docs: Vec<IndexedDoc> = Vec::new();
        for (path, row) in &self.mem_rows {
            version.str(path);
            version.u64(row.version);
            version.bool(row.deleted);
            version.bool(row.has_vector);
            let doc_path = path.strip_suffix(".md").unwrap_or(path);
            if let Ok(index) = manifest.docs.binary_search_by(|d| d.path.as_str().cmp(doc_path)) {
                replaces.push(index as u32);
            }
            if let Some(doc) = &row.doc {
                docs.push(doc.clone());
            }
        }
        docs.sort_by(|a, b| a.path.cmp(&b.path));
        let version = kiwi_core::ids::hex(&blake3::hash(&version.into_bytes()).as_bytes()[..16]);
        let total = self.snapshot.ords.total();
        let mut mem_docs = Vec::with_capacity(docs.len());
        let (mut ord, mut first) = (total, 0u32);
        for doc in &docs {
            let count = doc.atoms.len() as u32;
            mem_docs.push(MemDoc {
                path: doc.path.clone(),
                ord,
                first_atom: first,
                atom_count: count,
                stats: doc_stats(doc),
            });
            ord = ord
                .checked_add(count)
                .ok_or_else(|| KiwiError::Corrupt("a memtable overflows the ordinals".into()))?;
            first += count;
        }
        self.segments.remove(&MEMTABLE_SEGMENT);
        let mut fresh = Vec::new();
        if !docs.is_empty() {
            let bytes = build_segment(&docs, &manifest.compile_revision)?;
            let id = ContentId::of(&bytes);
            let size = bytes.len() as u64;
            self.blocks.set_memory(id, Rc::new(bytes));
            let reader = SegmentReader::open(CachedSegment::new(Rc::clone(&self.blocks), id, size), size)?;
            let listed = reader.classes()?;
            fresh = listed
                .iter()
                .filter(|(id, _)| !manifest.classes.iter().any(|(known, _)| known == id))
                .cloned()
                .collect();
            let classes = listed.into_iter().map(|(id, _)| id).collect();
            let base = manifest.docs.len();
            self.segments.insert(
                MEMTABLE_SEGMENT,
                Held {
                    reader,
                    id,
                    size,
                    classes,
                    docs: mem_docs
                        .iter()
                        .enumerate()
                        .map(|(i, d)| (d.first_atom, d.atom_count, base + i))
                        .collect(),
                    tombstones: false,
                },
            );
        }
        self.rows.borrow_mut().forget_segment(MEMTABLE_SEGMENT);
        self.memtable = Some(Memtable {
            version,
            docs: mem_docs,
            replaces,
            classes: fresh,
        });
        Ok(())
    }

    /// The memtable a run will read.
    pub(super) fn overlay(&self) -> OverlayResponse {
        let Some(memtable) = &self.memtable else {
            return OverlayResponse::default();
        };
        let mut stats: BTreeMap<ClassId, ClassStats> = BTreeMap::new();
        for doc in &memtable.docs {
            for (class, s) in &doc.stats {
                stats.entry(*class).or_default().add(s);
            }
        }
        OverlayResponse {
            version: memtable.version.clone(),
            excluded: memtable.replaces.clone(),
            docs: memtable
                .docs
                .iter()
                .map(|d| OverlayDoc {
                    path: d.path.clone(),
                    ord: d.ord,
                    atoms: d.atom_count,
                })
                .collect(),
            stats: stats
                .into_iter()
                .map(|(class, s)| OverlayStats {
                    class: class.to_hex(),
                    live: s.live,
                    lengths: s.lengths,
                })
                .collect(),
            classes: memtable
                .classes
                .iter()
                .map(|(class, chain)| OverlayClass {
                    class: class.to_hex(),
                    chain: chain.clone(),
                })
                .collect(),
        }
    }
}
