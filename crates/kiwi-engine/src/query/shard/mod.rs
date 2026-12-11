//! A shard: the segments of one snapshot it holds, and the memtable of a record corpus,
//! read by range through a bounded cache, answering the [operations](super::ops) the
//! coordinator scatters.
//!
//! A shard answers only about live atoms of what it holds and only inside the view each
//! request carries: a hidden atom is counted where an answer counts hidden atoms (for the
//! audit and hidden stubs), never described. Every list is ordered by global ordinal,
//! every float is summed in a fixed order (query terms, then fields), so the
//! coordinator's merge of the shards' answers does not depend on how segments are spread
//! over shards.
//!
//! **Documents.** The shard's documents are the snapshot's documents in the segments it
//! holds and, for the shard holding a record corpus's memtable, the memtable's records.
//! Records are indexed into a segment kept in memory; their ordinals follow every
//! snapshot atom, by path. A record replaces (or, deleted, removes) the snapshot
//! document at its path: every request names the snapshot documents the run's memtable
//! replaces, and every shard leaves them out.

mod dense;
mod lexical;
mod memtable;
mod walk;

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;

use kiwi_core::manifest::{ClassStats, Manifest};
use kiwi_core::segment::{AtomRow, DocRow};
use kiwi_core::{ClassId, ContentId, KiwiError, Result};
use kiwi_index::SegmentReader;

pub use dense::QueryVector;
pub use memtable::MemtableRow;

use super::api::Filters;
use super::cache::{CachedBlocks, CachedSegment, RowCache};
use super::layout::{Snapshot, View};
use super::ops::*;
use crate::io::BlockSource;

/// The nearest candidates by Hamming distance each query keeps for int8 rescoring.
pub const DENSE_CANDIDATES: usize = 200;
/// The most vectors one shard scans exactly for one query by default: the live vectors
/// of the view that pass the filters. A shard holding more answers without dense
/// candidates, and the answer says `degraded` (tier `vec`) while the other shards'
/// candidates still count. [`ShardEngine::set_dense_cap`] lowers it.
pub const DENSE_SCAN_CAP: usize = 250_000;

/// The index the memtable's in-memory segment is held under.
const MEMTABLE_SEGMENT: u32 = u32::MAX;

struct Held {
    reader: SegmentReader<'static, CachedSegment>,
    /// The segment's id and size.
    id: ContentId,
    size: u64,
    /// The segment's class table.
    classes: Vec<ClassId>,
    /// Its documents: `(first local atom, atom count, document)`, by first atom. A
    /// document is its index in the manifest, or past the manifest's documents, its
    /// index among the memtable's.
    docs: Vec<(u32, u32, usize)>,
    /// Whether any atom of it is dead.
    tombstones: bool,
}

impl Held {
    /// The document holding `local` and its first atom, whether live or not.
    fn doc_of(&self, local: u32) -> Option<(usize, u32)> {
        let at = self.docs.partition_point(|(first, _, _)| *first <= local);
        let (first, count, doc) = *self.docs.get(at.checked_sub(1)?)?;
        (local < first + count).then_some((doc, first))
    }
}

/// Which classes of each held segment a request's view allows.
struct Access {
    allowed: BTreeMap<u32, Vec<bool>>,
}

impl Access {
    fn allows(&self, segment: u32, class: u32) -> bool {
        self.allowed
            .get(&segment)
            .and_then(|classes| classes.get(class as usize))
            .copied()
            .unwrap_or(false)
    }
}

/// A request's filters, decided once per document.
struct Filter<'f> {
    filters: Option<&'f Filters>,
    decided: RefCell<HashMap<usize, bool>>,
}

impl<'f> Filter<'f> {
    fn new(filters: Option<&'f Filters>) -> Self {
        Self {
            filters: filters.filter(|f| !f.is_empty()),
            decided: RefCell::default(),
        }
    }

    fn is_open(&self) -> bool {
        self.filters.is_none()
    }
}

fn matches_any(values: &[String], value: &str) -> bool {
    let value = kiwi_core::text::key(value);
    values.iter().any(|v| kiwi_core::text::key(v) == value)
}

/// One memtable document.
#[derive(Debug, Clone)]
struct MemDoc {
    path: String,
    ord: u32,
    first_atom: u32,
    atom_count: u32,
    stats: Vec<(ClassId, ClassStats)>,
}

/// The memtable as indexed.
#[derive(Debug, Clone, Default)]
struct Memtable {
    version: String,
    docs: Vec<MemDoc>,
    /// The manifest documents its records replace or delete.
    replaces: Vec<u32>,
    /// Its classes the snapshot does not list, with their chains.
    classes: Vec<(ClassId, Vec<kiwi_core::model::AccessDecl>)>,
}

/// One snapshot's segments (and memtable) held by one shard.
pub struct ShardEngine {
    snapshot: Rc<Snapshot>,
    blocks: Rc<CachedBlocks>,
    segments: BTreeMap<u32, Held>,
    memtable: Option<Memtable>,
    /// The memtable's rows as last applied, each record indexed once, by path.
    mem_rows: BTreeMap<String, memtable::HeldRow>,
    rows: RefCell<RowCache>,
    /// The manifest documents the current request leaves out.
    excluded: RefCell<BTreeSet<usize>>,
    /// The most live vectors one exact scan reads.
    dense_cap: usize,
}

impl std::fmt::Debug for ShardEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShardEngine")
            .field("commit", &self.snapshot.manifest.commit)
            .field("segments", &self.segments.keys().collect::<Vec<_>>())
            .finish()
    }
}

fn parse<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> Result<T> {
    serde_json::from_value(value).map_err(|e| KiwiError::InvalidInput(format!("a shard request: {e}")))
}

fn json<T: serde::Serialize>(value: &T) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|e| KiwiError::InvalidInput(format!("a shard answer: {e}")))
}

fn u32_le(bytes: &[u8], at: usize) -> Result<u32> {
    let slot = bytes
        .get(at..at.saturating_add(4))
        .ok_or_else(|| KiwiError::Corrupt("a u32 is out of range".into()))?;
    let mut out = [0u8; 4];
    out.copy_from_slice(slot);
    Ok(u32::from_le_bytes(out))
}

/// Why a shard refused or failed an operation.
#[derive(Debug, thiserror::Error)]
pub enum ShardError {
    /// The request is for another snapshot, or a memtable state the shard no longer
    /// has: the call may run again on what the shard serves now.
    #[error("stale_manifest: {0}")]
    Stale(String),
    /// The request is malformed or the shard's data is.
    #[error(transparent)]
    Engine(#[from] KiwiError),
}

fn stale(what: &str) -> ShardError {
    ShardError::Stale(what.to_owned())
}

impl ShardEngine {
    /// Opens the segments `held` of `snapshot`, reading their headers and class tables
    /// through `blocks`.
    pub fn open(snapshot: Rc<Snapshot>, held: &[ContentId], blocks: Box<dyn BlockSource>) -> Result<Self> {
        let blocks = Rc::new(CachedBlocks::new(blocks));
        let manifest = &snapshot.manifest;
        let mut segments = BTreeMap::new();
        for id in held {
            let index = manifest
                .segments
                .iter()
                .position(|s| s.id == *id)
                .ok_or_else(|| KiwiError::InvalidInput(format!("segment {id} is not in the snapshot")))?;
            let entry = &manifest.segments[index];
            let reader = SegmentReader::open(
                CachedSegment::new(Rc::clone(&blocks), entry.id, entry.bytes),
                entry.bytes,
            )?;
            let classes = reader.classes()?.into_iter().map(|(id, _)| id).collect();
            let mut docs: Vec<(u32, u32, usize)> = manifest
                .docs
                .iter()
                .enumerate()
                .filter(|(_, d)| d.segment as usize == index)
                .map(|(i, d)| (d.first_atom, d.atom_count, i))
                .collect();
            docs.sort_unstable();
            segments.insert(
                index as u32,
                Held {
                    reader,
                    id: entry.id,
                    size: entry.bytes,
                    classes,
                    docs,
                    tombstones: !entry.tombstones.is_empty(),
                },
            );
        }
        Ok(Self {
            snapshot,
            blocks,
            segments,
            memtable: None,
            mem_rows: BTreeMap::new(),
            dense_cap: DENSE_SCAN_CAP,
            rows: RefCell::default(),
            excluded: RefCell::default(),
        })
    }

    /// The snapshot.
    pub fn snapshot(&self) -> &Snapshot {
        &self.snapshot
    }

    fn manifest(&self) -> &Manifest {
        &self.snapshot.manifest
    }

    /// Bytes read from the host so far.
    pub fn bytes_read(&self) -> u64 {
        self.blocks.bytes_read()
    }

    /// Bytes the engine asked for so far, served by the cache or the host.
    pub fn bytes_requested(&self) -> u64 {
        self.blocks.bytes_requested()
    }

    /// Bytes held in the block cache now.
    pub fn cache_held(&self) -> usize {
        self.blocks.held()
    }

    /// Sets the most live vectors (of the view, passing the filters) one exact scan of
    /// this shard reads; a host short of memory or time lowers it.
    pub fn set_dense_cap(&mut self, cap: usize) {
        self.dense_cap = cap;
    }

    /// Runs one operation on an [`Envelope`] of JSON request bytes and returns JSON
    /// answer bytes. A request for another snapshot, or for a memtable state this shard
    /// no longer has, is refused with [`ShardError::Stale`], whose message starts with [`STALE`].
    pub fn query(&self, op: &str, request: &[u8]) -> std::result::Result<Vec<u8>, ShardError> {
        let envelope: Envelope<serde_json::Value> = serde_json::from_slice(request)
            .map_err(|e| KiwiError::InvalidInput(format!("a shard request: {e}")))?;
        if envelope.manifest != self.snapshot.id.to_hex() {
            return Err(stale(&format!(
                "this shard serves manifest {}, not {}",
                self.snapshot.id, envelope.manifest
            )));
        }
        let mut excluded = BTreeSet::new();
        if let Some(overlay) = &envelope.overlay {
            if let Some(memtable) = &self.memtable
                && memtable.version != overlay.version
            {
                return Err(stale("the memtable changed"));
            }
            excluded.extend(overlay.excluded.iter().map(|d| *d as usize));
        } else if op != op::OVERLAY
            && self
                .memtable
                .as_ref()
                .is_some_and(|m| !m.docs.is_empty() || !m.replaces.is_empty())
        {
            return Err(stale("this shard holds a memtable the request does not name"));
        }
        *self.excluded.borrow_mut() = excluded;
        let body = envelope.request;
        Ok(match op {
            op::LOOKUP => json(&self.lookup(&parse(body)?)?),
            op::INCOMING => json(&self.incoming(&parse(body)?)?),
            op::ATOMS => json(&self.atoms(&parse(body)?)?),
            op::STATS => json(&self.stats(&parse(body)?)?),
            op::SEARCH => json(&self.search(&parse(body)?)?),
            op::MAP => json(&self.map(&parse(body)?)?),
            op::LITERAL => json(&self.literal(&parse(body)?)?),
            op::PARAGRAPHS => json(&self.paragraphs(&parse(body)?)?),
            op::OVERLAY => json(&self.overlay()),
            other => Err(KiwiError::InvalidInput(format!(
                "unknown shard operation `{other}`"
            ))),
        }?)
    }

    fn held(&self, segment: u32) -> Result<&Held> {
        self.segments
            .get(&segment)
            .ok_or_else(|| KiwiError::Corrupt(format!("segment {segment} is not held")))
    }

    fn access(&self, view: &[String]) -> Result<Access> {
        let view = View::from_hex(view)?;
        Ok(Access {
            allowed: self
                .segments
                .iter()
                .map(|(index, held)| (*index, held.classes.iter().map(|c| view.allows(c)).collect()))
                .collect(),
        })
    }

    fn atom_row(&self, segment: u32, local: u32) -> Result<Rc<AtomRow>> {
        if let Some(row) = self.rows.borrow().atom((segment, local)) {
            return Ok(row);
        }
        let row = Rc::new(self.held(segment)?.reader.atom(local)?);
        self.rows.borrow_mut().put_atom((segment, local), Rc::clone(&row));
        Ok(row)
    }

    /// Whether `doc` is a memtable document.
    fn is_mem(&self, doc: usize) -> bool {
        doc >= self.manifest().docs.len()
    }

    fn mem_doc(&self, doc: usize) -> Result<&MemDoc> {
        self.memtable
            .as_ref()
            .and_then(|m| m.docs.get(doc - self.manifest().docs.len()))
            .ok_or_else(|| KiwiError::Corrupt(format!("document {doc} is missing")))
    }

    /// Where document `doc` lies: `(segment, index in it, first local atom, atoms)`.
    fn doc_place(&self, doc: usize) -> Result<(u32, u32, u32, u32)> {
        if self.is_mem(doc) {
            let mem = self.mem_doc(doc)?;
            let index = (doc - self.manifest().docs.len()) as u32;
            return Ok((MEMTABLE_SEGMENT, index, mem.first_atom, mem.atom_count));
        }
        let entry = self
            .manifest()
            .docs
            .get(doc)
            .ok_or_else(|| KiwiError::Corrupt(format!("document {doc} is missing")))?;
        Ok((entry.segment, entry.doc, entry.first_atom, entry.atom_count))
    }

    /// The ordinal of document `doc`'s root.
    fn doc_ord(&self, doc: usize) -> Result<u32> {
        if self.is_mem(doc) {
            return Ok(self.mem_doc(doc)?.ord);
        }
        Ok(self.snapshot.ords.start(doc))
    }

    /// The path of document `doc`.
    fn doc_path(&self, doc: usize) -> Result<&str> {
        if self.is_mem(doc) {
            return Ok(&self.mem_doc(doc)?.path);
        }
        Ok(&self.manifest().docs[doc].path)
    }

    /// The row of document `doc`.
    fn doc_row(&self, doc: usize) -> Result<Rc<DocRow>> {
        let (segment, index, _, _) = self.doc_place(doc)?;
        let key = (segment, index);
        if let Some(row) = self.rows.borrow().doc(key) {
            return Ok(row);
        }
        let row = Rc::new(self.held(segment)?.reader.doc(index)?);
        self.rows.borrow_mut().put_doc(key, Rc::clone(&row));
        Ok(row)
    }

    /// Whether document `doc` is live for the current request.
    fn live_doc(&self, doc: usize) -> bool {
        !self.excluded.borrow().contains(&doc)
    }

    /// The live document holding `local` of `segment`, with its first atom.
    fn doc_at(&self, held: &Held, local: u32) -> Option<(usize, u32)> {
        held.doc_of(local).filter(|(doc, _)| self.live_doc(*doc))
    }

    /// The segment and local id of ordinal `ord`, with its document, when this shard
    /// holds it live.
    fn locate(&self, ord: u32) -> Option<(u32, u32, usize)> {
        let total = self.snapshot.ords.total();
        let doc = if ord < total {
            self.snapshot.ords.doc_of(ord)?
        } else {
            let memtable = self.memtable.as_ref()?;
            let at = memtable.docs.partition_point(|d| d.ord <= ord).checked_sub(1)?;
            let mem = &memtable.docs[at];
            if ord >= mem.ord + mem.atom_count {
                return None;
            }
            self.manifest().docs.len() + at
        };
        if !self.live_doc(doc) {
            return None;
        }
        let (segment, _, first, _) = self.doc_place(doc).ok()?;
        if !self.segments.contains_key(&segment) {
            return None;
        }
        Some((segment, first + (ord - self.doc_ord(doc).ok()?), doc))
    }

    /// The ordinal of a live atom of a held segment, with its document.
    fn ord_of(&self, segment: u32, local: u32) -> Result<Option<(u32, usize)>> {
        let held = self.held(segment)?;
        match self.doc_at(held, local) {
            Some((doc, first)) => Ok(Some((self.doc_ord(doc)? + (local - first), doc))),
            None => Ok(None),
        }
    }

    /// Every live document this shard holds, by ordinal.
    fn docs_in_order(&self) -> Result<Vec<usize>> {
        let mut docs: Vec<(u32, usize)> = Vec::new();
        for held in self.segments.values() {
            for &(_, _, doc) in &held.docs {
                if self.live_doc(doc) {
                    docs.push((self.doc_ord(doc)?, doc));
                }
            }
        }
        docs.sort_unstable();
        Ok(docs.into_iter().map(|(_, doc)| doc).collect())
    }

    /// The live statistics of document `doc` by class.
    fn doc_stats(&self, doc: usize) -> Result<&[(ClassId, ClassStats)]> {
        if self.is_mem(doc) {
            return Ok(&self.mem_doc(doc)?.stats);
        }
        Ok(&self.manifest().docs[doc].stats)
    }

    /// Whether every atom of document `doc` is visible, from its statistics alone.
    fn doc_all_visible(&self, doc: usize, view: &View) -> Result<bool> {
        Ok(self.doc_stats(doc)?.iter().all(|(class, _)| view.allows(class)))
    }

    fn passes(&self, filter: &Filter<'_>, doc: usize) -> Result<bool> {
        let Some(filters) = filter.filters else {
            return Ok(true);
        };
        if let Some(decided) = filter.decided.borrow().get(&doc) {
            return Ok(*decided);
        }
        let row = self.doc_row(doc)?;
        let meta = &row.meta;
        let mut ok = true;
        if !filters.doc_type.is_empty() && !matches_any(&filters.doc_type, &meta.doc_type) {
            ok = false;
        }
        if ok && !filters.status.is_empty() && !matches_any(&filters.status, &meta.status) {
            ok = false;
        }
        if ok
            && !filters.owner.is_empty()
            && !meta
                .owner
                .as_deref()
                .is_some_and(|owner| matches_any(&filters.owner, owner))
        {
            ok = false;
        }
        if ok && !filters.tags.is_empty() && !meta.tags.iter().any(|tag| matches_any(&filters.tags, tag)) {
            ok = false;
        }
        if ok && let Some(prefix) = &filters.path {
            let prefix = prefix.trim_start_matches("./").trim_start_matches('/');
            ok = row.path.starts_with(prefix);
        }
        filter.decided.borrow_mut().insert(doc, ok);
        Ok(ok)
    }

    /// Whether any atom of `segment` is dead for the current request.
    fn has_dead(&self, segment: u32, held: &Held) -> bool {
        held.tombstones
            || (segment != MEMTABLE_SEGMENT && held.docs.iter().any(|(_, _, doc)| !self.live_doc(*doc)))
    }
}
