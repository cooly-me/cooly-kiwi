//! A shard: the segments of one snapshot it holds, read by range through a bounded
//! cache, answering the [operations](super::ops) the coordinator scatters.
//!
//! A shard answers only about live atoms of the segments it holds and only inside the
//! view each request carries: a hidden atom is counted where an answer counts hidden
//! atoms (for the audit and hidden stubs), never described. Every list is ordered by
//! global ordinal, every float is summed in a fixed order (query terms, then fields),
//! so the coordinator's merge of the shards' answers does not depend on how segments
//! are spread over shards.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap};
use std::rc::Rc;

use kiwi_core::codec::Reader;
use kiwi_core::manifest::Manifest;
use kiwi_core::model::key_kind;
use kiwi_core::segment::{AtomRow, DocRow, NO_ATOM, section};
use kiwi_core::{ClassId, ContentId, KiwiError, Result};
use kiwi_index::SegmentReader;
use kiwi_index::vectors::{CODE_BYTES, DIMS};
use roaring::RoaringBitmap;

use super::api::Filters;
use super::cache::{CachedBlocks, CachedSegment, RowCache};
use super::common::{
    FIELD_B, FIELD_WEIGHTS, ITEM_OVERHEAD, K1, NODE_OVERHEAD, SUMMARY_OVERHEAD, literal_at, literal_excerpt,
    text_tokens,
};
use super::layout::{Ords, Snapshot, View};
use super::ops::*;
use crate::io::BlockSource;

/// The nearest candidates by Hamming distance each query keeps for int8 rescoring.
pub const DENSE_CANDIDATES: usize = 200;
/// The most vectors one shard scans exactly for one query. A shard holding more answers
/// without dense candidates and the answer says `degraded` (tier `vec`).
pub const DENSE_SCAN_CAP: usize = 250_000;
/// A class's entries in a vectors section: `(class index, first entry, entries)`.
type VectorClass = (u32, u32, u32);
/// A dense candidate: `(Hamming distance, ordinal)`.
type Near = (u32, u32);

/// Vector entries read per range during a scan; their codes are read straight from the
/// host, so a scan never evicts what other reads keep.
const SCAN_CHUNK: u32 = 4_096;

struct Held {
    reader: SegmentReader<'static, CachedSegment>,
    /// The segment's id and size.
    id: ContentId,
    size: u64,
    /// The segment's class table.
    classes: Vec<ClassId>,
    /// The live documents it holds: `(first local atom, atom count, manifest index)`,
    /// by first atom.
    docs: Vec<(u32, u32, usize)>,
    /// Whether any atom of it is dead.
    tombstones: bool,
}

impl Held {
    /// The manifest index of the live document holding `local`, if any.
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

/// One snapshot's segments held by one shard.
pub struct ShardEngine {
    snapshot: Rc<Snapshot>,
    blocks: Rc<CachedBlocks>,
    segments: BTreeMap<u32, Held>,
    rows: RefCell<RowCache>,
}

impl std::fmt::Debug for ShardEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShardEngine")
            .field("commit", &self.snapshot.manifest.commit)
            .field("segments", &self.segments.keys().collect::<Vec<_>>())
            .finish()
    }
}

fn parse<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes).map_err(|e| KiwiError::InvalidInput(format!("a shard request: {e}")))
}

fn json<T: serde::Serialize>(value: &T) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|e| KiwiError::InvalidInput(format!("a shard answer: {e}")))
}

/// One partition of a term's postings: its class index in the segment, its field, its
/// length and its `(atom delta, tf)` pairs.
struct Partition<'a> {
    class: u32,
    field: u8,
    len: u32,
    pairs: &'a [u8],
}

fn partitions(record: &[u8]) -> Result<Vec<Partition<'_>>> {
    let mut r = Reader::new(record);
    let count = r.count()?;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let class = r.varint_u32()?;
        let field = r.u8()?;
        let len = r.varint_u32()?;
        let pairs = r.bytes()?;
        if usize::from(field) >= 4 {
            return Err(KiwiError::Corrupt(format!("postings field {field}")));
        }
        out.push(Partition {
            class,
            field,
            len,
            pairs,
        });
    }
    r.finish("postings")?;
    Ok(out)
}

/// Calls `each(local atom, tf)` for every pair of a partition.
fn postings(partition: &Partition<'_>, mut each: impl FnMut(u32, u32) -> Result<()>) -> Result<()> {
    let mut r = Reader::new(partition.pairs);
    let mut atom = 0u32;
    for _ in 0..partition.len {
        atom = atom
            .checked_add(r.varint_u32()?)
            .ok_or_else(|| KiwiError::Corrupt("a posting overflows".into()))?;
        let tf = r.varint_u32()?;
        each(atom, tf)?;
    }
    r.finish("posting pairs")
}

fn u32_le(bytes: &[u8], at: usize) -> Result<u32> {
    let slot = bytes
        .get(at..at + 4)
        .ok_or_else(|| KiwiError::Corrupt("a u32 is out of range".into()))?;
    let mut out = [0u8; 4];
    out.copy_from_slice(slot);
    Ok(u32::from_le_bytes(out))
}

/// A scored atom ordered worst first: a lower score, then a higher ordinal.
#[derive(Debug, Clone, Copy)]
struct Best(f64, u32);

impl PartialEq for Best {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == std::cmp::Ordering::Equal
    }
}

impl Eq for Best {}

impl PartialOrd for Best {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Best {
    /// The greater is the worse, so a max-heap keeps the worst kept on top.
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        other.0.total_cmp(&self.0).then(self.1.cmp(&other.1))
    }
}

/// The best `k` atoms seen, without holding the others.
struct TopK(BinaryHeap<Best>, usize);

impl TopK {
    fn offer(&mut self, item: Best) {
        if self.0.len() < self.1 {
            self.0.push(item);
        } else if self.0.peek().is_some_and(|worst| item < *worst) {
            self.0.pop();
            self.0.push(item);
        }
    }
}

/// Field lengths read through the block cache, keeping the block of the last read:
/// postings come in atom order, so consecutive atoms' lengths share a block.
struct FieldLengths {
    base: u64,
    current: Option<(u64, Rc<Vec<u8>>)>,
}

impl FieldLengths {
    fn new(held: &Held) -> Result<Self> {
        Ok(Self {
            base: held.reader.header().require(section::FIELD_LENGTHS)?.offset,
            current: None,
        })
    }

    /// The length of field `field` of atom `local`.
    fn get(&mut self, blocks: &CachedBlocks, held: &Held, local: u32, field: usize) -> Result<u32> {
        use super::cache::BLOCK_BYTES;
        let at = self.base + (u64::from(local) * 4 + field as u64) * 4;
        let index = at / BLOCK_BYTES;
        let start = (at - index * BLOCK_BYTES) as usize;
        if start + 4 > BLOCK_BYTES as usize {
            return Ok(held.reader.lengths(local)?[field]);
        }
        if self.current.as_ref().is_none_or(|(i, _)| *i != index) {
            self.current = Some((index, blocks.block(&held.id, held.size, index)?));
        }
        match &self.current {
            Some((_, block)) => u32_le(block, start),
            None => Err(KiwiError::Corrupt("field lengths are missing".into())),
        }
    }
}

/// A query embedding cut to [`DIMS`], normalised, with its sign bits.
pub struct QueryVector {
    values: [f32; DIMS],
    code: [u8; CODE_BYTES],
}

impl QueryVector {
    /// Prepares an embedding; one that is not finite is refused.
    pub fn new(vector: &[f32]) -> Result<Self> {
        if vector.iter().any(|v| !v.is_finite()) {
            return Err(KiwiError::InvalidInput("a query vector is not finite".into()));
        }
        let mut values = [0f32; DIMS];
        for (slot, v) in values.iter_mut().zip(vector) {
            *slot = *v;
        }
        let norm = values.iter().map(|v| v * v).sum::<f32>().sqrt();
        if norm > 0.0 {
            for v in &mut values {
                *v /= norm;
            }
        }
        let mut code = [0u8; CODE_BYTES];
        for (i, v) in values.iter().enumerate() {
            if *v > 0.0 {
                code[i / 8] |= 1 << (i % 8);
            }
        }
        Ok(Self { values, code })
    }

    /// The Hamming distance of a stored code.
    pub fn distance(&self, code: &[u8]) -> u32 {
        self.code
            .iter()
            .zip(code)
            .map(|(a, b)| (a ^ b).count_ones())
            .sum()
    }

    /// The int8 dot product with a stored vector, summed in dimension order.
    pub fn dot(&self, values: &[i8; DIMS], scale: f32) -> f64 {
        let sum: f64 = self
            .values
            .iter()
            .zip(values)
            .map(|(q, v)| f64::from(*q) * f64::from(*v))
            .sum();
        sum * f64::from(scale)
    }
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
            rows: RefCell::default(),
        })
    }

    /// The snapshot.
    pub fn snapshot(&self) -> &Snapshot {
        &self.snapshot
    }

    fn manifest(&self) -> &Manifest {
        &self.snapshot.manifest
    }

    fn ords(&self) -> &Ords {
        &self.snapshot.ords
    }

    /// Bytes read from the host so far.
    pub fn bytes_read(&self) -> u64 {
        self.blocks.bytes_read()
    }

    /// Bytes held in the block cache now.
    pub fn cache_held(&self) -> usize {
        self.blocks.held()
    }

    /// Runs one operation on JSON request bytes and returns JSON answer bytes.
    pub fn query(&self, op: &str, request: &[u8]) -> Result<Vec<u8>> {
        match op {
            op::LOOKUP => json(&self.lookup(&parse(request)?)?),
            op::INCOMING => json(&self.incoming(&parse(request)?)?),
            op::ATOMS => json(&self.atoms(&parse(request)?)?),
            op::STATS => json(&self.stats(&parse(request)?)?),
            op::SEARCH => json(&self.search(&parse(request)?)?),
            op::MAP => json(&self.map(&parse(request)?)?),
            op::LITERAL => json(&self.literal(&parse(request)?)?),
            op::PARAGRAPHS => json(&self.paragraphs(&parse(request)?)?),
            other => Err(KiwiError::InvalidInput(format!(
                "unknown shard operation `{other}`"
            ))),
        }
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

    /// The row of the manifest's document `doc`.
    fn doc_row(&self, doc: usize) -> Result<Rc<DocRow>> {
        let entry = self
            .manifest()
            .docs
            .get(doc)
            .ok_or_else(|| KiwiError::Corrupt(format!("document {doc} is missing")))?;
        let key = (entry.segment, entry.doc);
        if let Some(row) = self.rows.borrow().doc(key) {
            return Ok(row);
        }
        let row = Rc::new(self.held(entry.segment)?.reader.doc(entry.doc)?);
        self.rows.borrow_mut().put_doc(key, Rc::clone(&row));
        Ok(row)
    }

    /// The segment and local id of ordinal `ord`, when this shard holds it.
    fn locate(&self, ord: u32) -> Option<(u32, u32, usize)> {
        let doc = self.ords().doc_of(ord)?;
        let entry = &self.manifest().docs[doc];
        if !self.segments.contains_key(&entry.segment) {
            return None;
        }
        Some((
            entry.segment,
            entry.first_atom + (ord - self.ords().start(doc)),
            doc,
        ))
    }

    /// The ordinal of a live atom of a held segment, with its document.
    fn ord_of(&self, segment: u32, local: u32) -> Result<Option<(u32, usize)>> {
        Ok(self
            .held(segment)?
            .doc_of(local)
            .map(|(doc, first)| (self.ords().start(doc) + (local - first), doc)))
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

    /// Whether every atom of document `doc` is visible, from the manifest's statistics
    /// alone.
    fn doc_all_visible(&self, doc: usize, view: &View) -> bool {
        self.manifest().docs[doc]
            .stats
            .iter()
            .all(|(class, _)| view.allows(class))
    }

    fn lookup(&self, req: &LookupRequest) -> Result<LookupResponse> {
        let access = self.access(&req.view)?;
        let filter = Filter::new(req.filters.as_ref());
        let mut out = Vec::with_capacity(req.keys.len());
        for key in &req.keys {
            let mut hits = KeyHits::default();
            if key.is_empty() {
                out.push(hits);
                continue;
            }
            for (&segment, held) in &self.segments {
                for (local, kinds) in held.reader.lookup(key)? {
                    let Some((ord, doc)) = self.ord_of(segment, local)? else {
                        continue;
                    };
                    let atom = self.atom_row(segment, local)?;
                    if !access.allows(segment, atom.class) {
                        hits.hidden += 1;
                        if kinds & key_kind::IDS != 0 {
                            hits.hidden_id = true;
                            if req.stub {
                                hits.hidden_owner = self.doc_row(doc)?.meta.owner.clone();
                            }
                        }
                        continue;
                    }
                    let row = self.doc_row(doc)?;
                    let terms = if row.meta.doc_type == "glossary" {
                        held.reader
                            .glossary(local, 1)?
                            .into_iter()
                            .filter(|(atom, _, _)| *atom == local)
                            .map(|(_, term, aliases)| std::iter::once(term).chain(aliases).collect())
                            .collect()
                    } else {
                        Vec::new()
                    };
                    hits.holders.push(Holder {
                        ord,
                        kinds,
                        id: atom.id.clone(),
                        root: self.ords().start(doc),
                        status: row.meta.status.clone(),
                        cand: self.passes(&filter, doc)?,
                        terms,
                    });
                }
            }
            hits.holders.sort_by_key(|h| h.ord);
            out.push(hits);
        }
        let any_candidate = req.probe && self.any_candidate(&access, &filter)?;
        Ok(LookupResponse {
            keys: out,
            any_candidate,
        })
    }

    /// Whether any visible atom of a held document passes the filters.
    fn any_candidate(&self, access: &Access, filter: &Filter<'_>) -> Result<bool> {
        for (&segment, held) in &self.segments {
            for &(first, count, doc) in &held.docs {
                if !self.passes(filter, doc)? {
                    continue;
                }
                for local in first..first + count {
                    if access.allows(segment, self.atom_row(segment, local)?.class) {
                        return Ok(true);
                    }
                }
            }
        }
        Ok(false)
    }

    fn incoming(&self, req: &IncomingRequest) -> Result<IncomingResponse> {
        let access = self.access(&req.view)?;
        let filter = Filter::new(req.filters.as_ref());
        let mut out = Vec::with_capacity(req.keys.len());
        for key in &req.keys {
            let mut edges = Vec::new();
            if !key.is_empty() {
                for (&segment, held) in &self.segments {
                    for stored in held.reader.incoming(key)? {
                        let Some((ord, doc)) = self.ord_of(segment, stored.from)? else {
                            continue;
                        };
                        let atom = self.atom_row(segment, stored.from)?;
                        if !access.allows(segment, atom.class) {
                            continue;
                        }
                        let row = self.doc_row(doc)?;
                        let first_edge = row.first_edge;
                        edges.push(InEdge {
                            from: ord,
                            from_id: atom.id.clone(),
                            root: self.ords().start(doc),
                            root_status: row.meta.status.clone(),
                            root_cand: self.passes(&filter, doc)?,
                            kind: stored.edge.kind.as_u8(),
                            mode: stored.edge.mode.as_u8(),
                            index: stored.index - first_edge,
                        });
                    }
                }
            }
            edges.sort_by_key(|e| (e.from, e.index));
            out.push(edges);
        }
        Ok(IncomingResponse { keys: out })
    }

    fn atoms(&self, req: &AtomsRequest) -> Result<AtomsResponse> {
        let access = self.access(&req.view)?;
        let mut atoms = Vec::new();
        let mut docs: BTreeMap<u32, DocInfo> = BTreeMap::new();
        let mut doc_edges: HashMap<usize, Vec<kiwi_index::StoredEdge>> = HashMap::new();
        let mut seen = BTreeSet::new();
        for &(start, count) in &req.ranges {
            for ord in start..start.saturating_add(count) {
                if !seen.insert(ord) {
                    continue;
                }
                let Some((segment, local, doc)) = self.locate(ord) else {
                    continue;
                };
                let atom = self.atom_row(segment, local)?;
                let entry = &self.manifest().docs[doc];
                let doc_start = self.ords().start(doc);
                let parent = (atom.parent != NO_ATOM)
                    .then(|| atom.parent.checked_sub(entry.first_atom).map(|p| doc_start + p))
                    .flatten();
                let visible = access.allows(segment, atom.class);
                let fields = if visible {
                    let held = self.held(segment)?;
                    let body = if req.body {
                        Some(held.reader.body(local)?)
                    } else {
                        None
                    };
                    let edges = if req.edges {
                        if let std::collections::hash_map::Entry::Vacant(slot) = doc_edges.entry(doc) {
                            let row = self.doc_row(doc)?;
                            slot.insert(held.reader.edges(row.first_edge, row.edge_count)?);
                        }
                        Some(
                            doc_edges
                                .get(&doc)
                                .map(|all| {
                                    all.iter()
                                        .filter(|e| e.from == local)
                                        .map(|e| OutEdge {
                                            kind: e.edge.kind.as_u8(),
                                            mode: e.edge.mode.as_u8(),
                                            key: e.edge.key.clone(),
                                            target: e.edge.target.clone(),
                                        })
                                        .collect()
                                })
                                .unwrap_or_default(),
                        )
                    } else {
                        None
                    };
                    if req.docs && !docs.contains_key(&doc_start) {
                        let row = self.doc_row(doc)?;
                        docs.insert(
                            doc_start,
                            DocInfo {
                                root: doc_start,
                                doc_id: row.doc_id.clone(),
                                meta: row.meta.clone(),
                            },
                        );
                    }
                    Some(AtomFields {
                        id: atom.id.clone(),
                        title: atom.title.clone(),
                        l0: atom.l0.clone(),
                        l1: atom.l1.clone(),
                        tokens: atom.tokens,
                        aliases: atom.aliases.clone(),
                        class: held
                            .classes
                            .get(atom.class as usize)
                            .map(ClassId::to_hex)
                            .unwrap_or_default(),
                        body,
                        edges,
                    })
                } else {
                    None
                };
                atoms.push(AtomInfo {
                    ord,
                    visible,
                    parent,
                    anchor: atom.anchor.clone(),
                    fields,
                });
            }
        }
        atoms.sort_by_key(|a| a.ord);
        Ok(AtomsResponse {
            atoms,
            docs: docs.into_values().collect(),
        })
    }

    /// The live document frequency of `term` per field in the view, in this shard.
    fn df(&self, access: &Access, term: &str) -> Result<[u64; 4]> {
        let mut df = [0u64; 4];
        for (&segment, held) in &self.segments {
            let Some(record) = held.reader.postings(term)? else {
                continue;
            };
            for partition in partitions(&record)? {
                if !access.allows(segment, partition.class) {
                    continue;
                }
                let live = if held.tombstones {
                    let mut live = 0u64;
                    postings(&partition, |local, _| {
                        if held.doc_of(local).is_some() {
                            live += 1;
                        }
                        Ok(())
                    })?;
                    live
                } else {
                    u64::from(partition.len)
                };
                df[usize::from(partition.field)] += live;
            }
        }
        Ok(df)
    }

    /// The vector classes a request may scan, as class indexes of each held segment.
    fn vector_access(&self, access: &Access, classes: &[String]) -> Result<Access> {
        let allowed: BTreeSet<ClassId> = classes
            .iter()
            .map(|c| ClassId::from_hex(c))
            .collect::<Result<_>>()?;
        Ok(Access {
            allowed: self
                .segments
                .iter()
                .map(|(index, held)| {
                    (
                        *index,
                        held.classes
                            .iter()
                            .enumerate()
                            .map(|(i, c)| allowed.contains(c) && access.allows(*index, i as u32))
                            .collect(),
                    )
                })
                .collect(),
        })
    }

    /// The vector section's class table of a held segment: `(class index, first, count)`
    /// and the number of entries.
    fn vector_table(&self, held: &Held) -> Result<(Vec<VectorClass>, u32)> {
        let kind = section::VECTORS;
        let head = held.reader.range(kind, 0, 8)?;
        if u32_le(&head, 0)? as usize != DIMS {
            return Err(KiwiError::Corrupt("vectors of another dimension".into()));
        }
        let classes = u32_le(&head, 4)?;
        let table = held.reader.range(kind, 8, 12 * u64::from(classes) + 4)?;
        let mut out = Vec::with_capacity(classes as usize);
        for i in 0..classes as usize {
            out.push((
                u32_le(&table, i * 12)?,
                u32_le(&table, i * 12 + 4)?,
                u32_le(&table, i * 12 + 8)?,
            ));
        }
        let total = u32_le(&table, classes as usize * 12)?;
        Ok((out, total))
    }

    /// Phase 1 of the dense tier: the nearest stored codes of each query by Hamming
    /// distance, ties by ordinal.
    fn scan(
        &self,
        vectors: &[QueryVector],
        access: &Access,
        filter: &Filter<'_>,
    ) -> Result<(Vec<Vec<Near>>, bool)> {
        let mut heaps: Vec<BinaryHeap<(u32, u32)>> = vec![BinaryHeap::new(); vectors.len()];
        let mut ranges = Vec::new();
        let mut scanned = 0usize;
        for (&segment, held) in &self.segments {
            let (table, total) = self.vector_table(held)?;
            for (class, first, count) in table {
                if access.allows(segment, class) {
                    scanned += count as usize;
                    ranges.push((segment, first, count, total));
                }
            }
        }
        if scanned > DENSE_SCAN_CAP {
            return Ok((vec![Vec::new(); vectors.len()], true));
        }
        for (segment, first, count, total) in ranges {
            let held = self.held(segment)?;
            let classes = u64::from(self.vector_table(held)?.0.len() as u32);
            let atoms_base = 12 + 12 * classes;
            let codes_base = atoms_base + 4 * u64::from(total);
            let mut at = first;
            while at < first + count {
                let n = SCAN_CHUNK.min(first + count - at);
                let atoms =
                    held.reader
                        .range(section::VECTORS, atoms_base + 4 * u64::from(at), 4 * u64::from(n))?;
                let section_base = held.reader.header().require(section::VECTORS)?.offset;
                let codes = self.blocks.read_direct(
                    &held.id,
                    section_base + codes_base + CODE_BYTES as u64 * u64::from(at),
                    CODE_BYTES as u64 * u64::from(n),
                )?;
                for i in 0..n as usize {
                    let local = u32_le(&atoms, i * 4)?;
                    let Some((ord, doc)) = self.ord_of(segment, local)? else {
                        continue;
                    };
                    if !filter.is_open() && !self.passes(filter, doc)? {
                        continue;
                    }
                    let code = &codes[i * CODE_BYTES..(i + 1) * CODE_BYTES];
                    for (query, heap) in vectors.iter().zip(heaps.iter_mut()) {
                        let entry = (query.distance(code), ord);
                        if heap.len() < DENSE_CANDIDATES {
                            heap.push(entry);
                        } else if heap.peek().is_some_and(|worst| entry < *worst) {
                            heap.pop();
                            heap.push(entry);
                        }
                    }
                }
                at += n;
            }
        }
        Ok((
            heaps.into_iter().map(BinaryHeap::into_sorted_vec).collect(),
            false,
        ))
    }

    fn stats(&self, req: &StatsRequest) -> Result<StatsResponse> {
        let access = self.access(&req.view)?;
        let df = req
            .terms
            .iter()
            .map(|term| self.df(&access, term))
            .collect::<Result<Vec<_>>>()?;
        let (dense, dense_capped) = if req.vectors.is_empty() {
            (Vec::new(), false)
        } else {
            let vectors = req
                .vectors
                .iter()
                .map(|v| QueryVector::new(v))
                .collect::<Result<Vec<_>>>()?;
            let vector_access = self.vector_access(&access, &req.vector_classes)?;
            let filter = Filter::new(req.filters.as_ref());
            self.scan(&vectors, &vector_access, &filter)?
        };
        Ok(StatsResponse {
            df,
            dense,
            dense_capped,
        })
    }

    /// The best `limit` atoms of one lexical query in this shard.
    fn score(
        &self,
        query: &LexicalQuery,
        stats: &GlobalStats,
        access: &Access,
        filter: &Filter<'_>,
        limit: usize,
    ) -> Result<Vec<Scored>> {
        if stats.atoms == 0 || limit == 0 {
            return Ok(Vec::new());
        }
        let n = stats.atoms as f64;
        let average: [f64; 4] = std::array::from_fn(|f| stats.lengths[f] as f64 / n);
        let docs: Option<BTreeSet<u32>> = query.docs.as_ref().map(|d| d.iter().copied().collect());
        let mut best = TopK(BinaryHeap::new(), limit);
        for (&segment, held) in &self.segments {
            let atoms = self.manifest().segments[segment as usize].atoms as usize;
            let mut scores: Vec<f64> = Vec::new();
            let mut touched: Vec<u32> = Vec::new();
            let mut lengths = FieldLengths::new(held)?;

            for (term, weight) in &query.terms {
                let Some(df) = stats.df.get(term) else {
                    continue;
                };
                let Some(record) = held.reader.postings(term)? else {
                    continue;
                };
                for partition in partitions(&record)? {
                    if !access.allows(segment, partition.class) {
                        continue;
                    }
                    let field = usize::from(partition.field);
                    let df = df[field] as f64;
                    if df == 0.0 {
                        continue;
                    }
                    let idf = (1.0 + (n - df + 0.5) / (df + 0.5)).ln();
                    let w = idf * (1.0 + K1) * FIELD_WEIGHTS[field] * weight;
                    let b = FIELD_B[field];
                    let norm = K1 * b / average[field].max(f64::MIN_POSITIVE);
                    let base = K1 * (1.0 - b);
                    postings(&partition, |local, tf| {
                        let Some((doc, _)) = held.doc_of(local) else {
                            return Ok(());
                        };
                        if let Some(docs) = &docs
                            && !docs.contains(&self.ords().start(doc))
                        {
                            return Ok(());
                        }
                        if !filter.is_open() && !self.passes(filter, doc)? {
                            return Ok(());
                        }
                        let dl = lengths.get(&self.blocks, held, local, field)?;
                        let tf = f64::from(tf);
                        let score = w * tf / (tf + base + norm * f64::from(dl));
                        if scores.is_empty() {
                            scores.resize(atoms, 0.0);
                        }
                        let slot = scores
                            .get_mut(local as usize)
                            .ok_or_else(|| KiwiError::Corrupt("a posting names a missing atom".into()))?;
                        if *slot == 0.0 {
                            touched.push(local);
                        }
                        *slot += score;
                        Ok(())
                    })?;
                }
            }
            for local in touched {
                if let Some((ord, _)) = self.ord_of(segment, local)? {
                    best.offer(Best(scores[local as usize], ord));
                }
            }
        }
        let mut hits: Vec<Scored> = best.0.into_iter().map(|Best(score, ord)| (ord, score)).collect();
        hits.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
        Ok(hits)
    }

    /// The int8 score of the stored vector of `local` (of class index `class`) against
    /// `query`: the entry is found by binary search over the class's atoms (cached), its
    /// values and scale read straight from the host.
    fn rescore(&self, segment: u32, local: u32, class: u32, query: &QueryVector) -> Result<Option<f64>> {
        let held = self.held(segment)?;
        let (table, total) = self.vector_table(held)?;
        let Some(&(_, first, count)) = table.iter().find(|(c, _, _)| *c == class) else {
            return Ok(None);
        };
        let atoms_base = 12 + 12 * table.len() as u64;
        let (mut lo, mut hi) = (first, first + count);
        let mut entry = None;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let atom = u32_le(
                &held
                    .reader
                    .range(section::VECTORS, atoms_base + 4 * u64::from(mid), 4)?,
                0,
            )?;
            match atom.cmp(&local) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    entry = Some(u64::from(mid));
                    break;
                }
            }
        }
        let Some(i) = entry else {
            return Ok(None);
        };
        let total = u64::from(total);
        let section_base = held.reader.header().require(section::VECTORS)?.offset;
        let values_base = atoms_base + 4 * total + CODE_BYTES as u64 * total;
        let scales_base = values_base + DIMS as u64 * total;
        let values = self.blocks.read_direct(
            &held.id,
            section_base + values_base + DIMS as u64 * i,
            DIMS as u64,
        )?;
        let scale = held.reader.range(section::VECTORS, scales_base + 4 * i, 4)?;
        let mut stored = [0i8; DIMS];
        for (slot, byte) in stored.iter_mut().zip(&values) {
            *slot = *byte as i8;
        }
        Ok(Some(query.dot(&stored, f32::from_bits(u32_le(&scale, 0)?))))
    }

    fn search(&self, req: &SearchOpRequest) -> Result<SearchOpResponse> {
        let access = self.access(&req.view)?;
        let filter = Filter::new(req.filters.as_ref());
        let view = View::from_hex(&req.view)?;
        let mut out = SearchOpResponse::default();
        for query in &req.lexical {
            out.lexical
                .push(self.score(query, &req.stats, &access, &filter, query.limit as usize)?);
        }
        if !req.dense.is_empty() {
            let vector_access = self.vector_access(&access, &req.vector_classes)?;
            for rescore in &req.dense {
                let query = QueryVector::new(&rescore.vector)?;
                let mut scored = Vec::new();
                for &ord in &rescore.ords {
                    let Some((segment, local, _)) = self.locate(ord) else {
                        continue;
                    };
                    let atom = self.atom_row(segment, local)?;
                    if !vector_access.allows(segment, atom.class) {
                        continue;
                    }
                    if let Some(score) = self.rescore(segment, local, atom.class, &query)? {
                        scored.push((ord, score));
                    }
                }
                out.dense.push(scored);
            }
        }
        if req.listing > 0 {
            let mut docs: Vec<usize> = self
                .segments
                .values()
                .flat_map(|held| held.docs.iter().map(|(_, _, doc)| *doc))
                .collect();
            docs.sort_unstable();
            'docs: for doc in docs {
                if !self.passes(&filter, doc)? {
                    continue;
                }
                let start = self.ords().start(doc);
                let entry = &self.manifest().docs[doc];
                let all = self.doc_all_visible(doc, &view);
                for i in 0..entry.atom_count {
                    if out.listing.len() >= req.listing as usize {
                        break 'docs;
                    }
                    let visible = all || {
                        let atom = self.atom_row(entry.segment, entry.first_atom + i)?;
                        access.allows(entry.segment, atom.class)
                    };
                    if visible {
                        out.listing.push(start + i);
                    }
                }
            }
        }
        let mut ords: BTreeSet<u32> = out.listing.iter().copied().collect();
        for list in out.lexical.iter().chain(&out.dense) {
            ords.extend(list.iter().map(|(ord, _)| *ord));
        }
        for ord in ords {
            if let Some(doc) = self.ords().doc_of(ord) {
                out.status.insert(ord, self.doc_row(doc)?.meta.status.clone());
            }
        }
        Ok(out)
    }

    fn map(&self, req: &MapOpRequest) -> Result<MapOpResponse> {
        let access = self.access(&req.view)?;
        let manifest = self.manifest();
        let mut held_docs: Vec<usize> = self
            .segments
            .values()
            .flat_map(|held| held.docs.iter().map(|(_, _, doc)| *doc))
            .collect();
        held_docs.sort_unstable();
        // (document, the scope's root in it)
        let roots: Vec<(usize, u32)> = match &req.scope {
            MapScope::All => held_docs.iter().map(|d| (*d, self.ords().start(*d))).collect(),
            MapScope::Prefix(prefix) => held_docs
                .iter()
                .filter(|d| manifest.docs[**d].path.starts_with(prefix.as_str()))
                .map(|d| (*d, self.ords().start(*d)))
                .collect(),
            MapScope::Atom(ord) => match self.locate(*ord) {
                Some((_, _, doc)) => vec![(doc, *ord)],
                None => Vec::new(),
            },
        };
        let mut out = MapOpResponse::default();
        for (doc, root) in roots {
            let entry = &manifest.docs[doc];
            let start = self.ords().start(doc);
            let mut visible = Vec::with_capacity(entry.atom_count as usize);
            let mut children: Vec<Vec<u32>> = vec![Vec::new(); entry.atom_count as usize];
            let mut costs = Vec::with_capacity(entry.atom_count as usize);
            for i in 0..entry.atom_count {
                let atom = self.atom_row(entry.segment, entry.first_atom + i)?;
                visible.push(access.allows(entry.segment, atom.class));
                costs.push((
                    atom.tokens.id + atom.tokens.l0 + NODE_OVERHEAD,
                    (!atom.l1.is_empty()).then_some(atom.tokens.l1 + SUMMARY_OVERHEAD),
                ));
                if atom.parent != NO_ATOM
                    && let Some(parent) = atom.parent.checked_sub(entry.first_atom)
                    && let Some(list) = children.get_mut(parent as usize)
                {
                    list.push(i);
                }
            }
            let index = (root - start) as usize;
            if !visible.get(index).copied().unwrap_or(false) {
                continue;
            }
            let mut queue = std::collections::VecDeque::from([(index as u32, None::<u32>, 0u8)]);
            while let Some((i, parent, rel)) = queue.pop_front() {
                if rel >= req.depth {
                    let mut stack = vec![i];
                    while let Some(next) = stack.pop() {
                        if visible[next as usize] {
                            out.total += 1;
                            stack.extend(children[next as usize].iter().copied());
                        }
                    }
                    continue;
                }
                out.total += 1;
                let (cost, summary) = costs[i as usize];
                out.nodes.push(MapCandidate {
                    ord: start + i,
                    parent,
                    rel,
                    cost,
                    summary,
                });
                for &child in &children[i as usize] {
                    if visible[child as usize] {
                        queue.push_back((child, Some(start + i), rel + 1));
                    } else {
                        out.hidden += 1;
                    }
                }
            }
        }
        out.nodes.sort_by_key(|n| n.ord);
        Ok(out)
    }

    /// The local atoms of a segment whose lowercased lines hold every trigram of
    /// `needle`, or `None` when the needle is too short to filter by.
    fn trigram_candidates(&self, held: &Held, needle: &str) -> Result<Option<RoaringBitmap>> {
        let lowered = needle.to_lowercase();
        // Lower case depends on context for a capital sigma; such a needle is not
        // filtered.
        if lowered.len() < 3 || needle.contains('\u{03A3}') {
            return Ok(None);
        }
        let mut grams: Vec<u32> = lowered
            .as_bytes()
            .windows(3)
            .map(|w| u32::from(w[0]) << 16 | u32::from(w[1]) << 8 | u32::from(w[2]))
            .collect();
        grams.sort_unstable();
        grams.dedup();
        let kind = section::TRIGRAMS;
        let count = u32_le(&held.reader.range(kind, 0, 4)?, 0)?;
        let offsets_base = 4 + 4 * u64::from(count);
        let data_base = offsets_base + 4 * (u64::from(count) + 1);
        let mut out: Option<RoaringBitmap> = None;
        for gram in grams {
            let (mut lo, mut hi) = (0u32, count);
            let mut found = None;
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                let value = u32_le(&held.reader.range(kind, 4 + 4 * u64::from(mid), 4)?, 0)?;
                match value.cmp(&gram) {
                    std::cmp::Ordering::Less => lo = mid + 1,
                    std::cmp::Ordering::Greater => hi = mid,
                    std::cmp::Ordering::Equal => {
                        found = Some(mid);
                        break;
                    }
                }
            }
            let Some(index) = found else {
                return Ok(Some(RoaringBitmap::new()));
            };
            let bounds = held.reader.range(kind, offsets_base + 4 * u64::from(index), 8)?;
            let (start, end) = (u32_le(&bounds, 0)?, u32_le(&bounds, 4)?);
            if end < start {
                return Err(KiwiError::Corrupt("a trigram list is out of order".into()));
            }
            let bytes = held
                .reader
                .range(kind, data_base + u64::from(start), u64::from(end - start))?;
            let mut r = Reader::new(&bytes);
            let mut atoms = RoaringBitmap::new();
            let mut atom = 0u32;
            while !r.is_done() {
                atom = atom
                    .checked_add(r.varint_u32()?)
                    .ok_or_else(|| KiwiError::Corrupt("a trigram list overflows".into()))?;
                atoms.insert(atom);
            }
            out = Some(match out {
                None => atoms,
                Some(before) => before & atoms,
            });
        }
        Ok(out)
    }

    fn literal(&self, req: &LiteralOpRequest) -> Result<LiteralOpResponse> {
        let access = self.access(&req.view)?;
        let filter = Filter::new(req.filters.as_ref());
        let lower = req.ignore_case.then(|| req.needle.to_lowercase());
        let mut candidates: BTreeMap<u32, Option<RoaringBitmap>> = BTreeMap::new();
        for (&segment, held) in &self.segments {
            candidates.insert(segment, self.trigram_candidates(held, &req.needle)?);
        }
        let mut docs: Vec<usize> = self
            .segments
            .values()
            .flat_map(|held| held.docs.iter().map(|(_, _, doc)| *doc))
            .collect();
        docs.sort_unstable();
        let (from_ord, from_line) = req.from.unwrap_or((0, 0));
        let mut out = LiteralOpResponse::default();
        let mut used = 0u32;
        for doc in docs {
            let entry = &self.manifest().docs[doc];
            let start = self.ords().start(doc);
            if start + entry.atom_count <= from_ord {
                continue;
            }
            if !self.passes(&filter, doc)? {
                continue;
            }
            let held = self.held(entry.segment)?;
            let wanted = candidates.get(&entry.segment).and_then(Option::as_ref);
            for i in 0..entry.atom_count {
                let ord = start + i;
                if ord < from_ord {
                    continue;
                }
                let local = entry.first_atom + i;
                if wanted.is_some_and(|w| !w.contains(local)) {
                    continue;
                }
                let atom = self.atom_row(entry.segment, local)?;
                if !access.allows(entry.segment, atom.class) {
                    continue;
                }
                let skip = if ord == from_ord { from_line } else { 0 };
                let body = held.reader.body(local)?;
                for (index, line) in body.lines().enumerate().skip(skip as usize) {
                    let Some(at) = literal_at(line, &req.needle, lower.as_deref()) else {
                        continue;
                    };
                    let text = literal_excerpt(line, at);
                    let cost = atom.tokens.id + req.extra_id + ITEM_OVERHEAD + text_tokens(&text);
                    used = used.saturating_add(cost);
                    out.matches.push(LiteralHit {
                        ord,
                        id: atom.id.clone(),
                        line: u32::try_from(index + 1).unwrap_or(u32::MAX),
                        text,
                        cost,
                    });
                    if used > req.budget {
                        return Ok(out);
                    }
                }
            }
        }
        Ok(out)
    }

    fn paragraphs(&self, req: &ParagraphsRequest) -> Result<ParagraphsResponse> {
        let access = self.access(&req.view)?;
        let wanted: Vec<[u8; 16]> = req
            .hashes
            .iter()
            .map(|h| kiwi_core::ids::unhex::<16>(h))
            .collect::<Result<_>>()?;
        let mut held_by = vec![(false, false); wanted.len()];
        let index: HashMap<[u8; 16], Vec<usize>> =
            wanted.iter().enumerate().fold(HashMap::new(), |mut m, (i, h)| {
                m.entry(*h).or_default().push(i);
                m
            });
        let kind = section::PARAGRAPHS;
        for (&segment, held) in &self.segments {
            let atoms = u32_le(&held.reader.range(kind, 0, 4)?, 0)?;
            let offsets_bytes = held.reader.range(kind, 4, 4 * (u64::from(atoms) + 1))?;
            let offsets: Vec<u32> = (0..=atoms as usize)
                .map(|i| u32_le(&offsets_bytes, i * 4))
                .collect::<Result<_>>()?;
            let total = offsets.last().copied().unwrap_or(0);
            let data_base = 4 + 4 * (u64::from(atoms) + 1);
            let mut atom = 0usize;
            let mut at = 0u32;
            while at < total {
                let n = 4_096u32.min(total - at);
                let chunk = held
                    .reader
                    .range(kind, data_base + 16 * u64::from(at), 16 * u64::from(n))?;
                for (i, hash) in chunk.as_chunks::<16>().0.iter().enumerate() {
                    let position = at + i as u32;
                    while atom + 1 < offsets.len() && offsets[atom + 1] <= position {
                        atom += 1;
                    }
                    let Some(slots) = index.get(hash) else {
                        continue;
                    };
                    let local = atom as u32;
                    if self.ord_of(segment, local)?.is_none() {
                        continue;
                    }
                    let class = self.atom_row(segment, local)?.class;
                    let visible = access.allows(segment, class);
                    for &slot in slots {
                        if visible {
                            held_by[slot].0 = true;
                        } else {
                            held_by[slot].1 = true;
                        }
                    }
                }
                at += n;
            }
        }
        Ok(ParagraphsResponse { held: held_by })
    }
}
