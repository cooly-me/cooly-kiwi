//! Exact keys, edges by key, and the lexical tier: live document frequencies (phase 1)
//! and BM25F scoring with the global statistics (phase 2): per term, the field counts of
//! an atom weighted and normalised by each field's length are summed, then saturated
//! once with the term's one idf (Robertson, Zaragoza and Taylor, 2004): a word in a
//! title and its body is saturated once, not once per field, so a long section holding
//! every word of a query outranks a short one whose title holds one of them.
//!
//! A term's postings are read by their directory: phase 1 reads only the directory of
//! each term (a partition's length is its document frequency when nothing in its segment
//! is dead), phase 2 only the pairs of the partitions the view allows.

use std::cell::RefCell;
use std::collections::{BTreeSet, BinaryHeap};
use std::rc::Rc;

use kiwi_core::model::key_kind;
use kiwi_core::segment::section;
use kiwi_core::{KiwiError, Result};
use kiwi_index::{PartitionHead, postings_directory, postings_pairs};

use super::{Access, Filter, Held, ShardEngine, u32_le};
use crate::query::cache::{BLOCK_BYTES, CachedBlocks};
use crate::query::common::{FIELD_B, FIELD_WEIGHTS, K1};
use crate::query::layout::View;
use crate::query::ops::*;

/// The first bytes read of a postings record for its directory.
const DIRECTORY_PREFIX: u64 = 256;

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

/// A term's postings in one segment: where the record is and its directory.
struct Postings {
    offset: u64,
    heads: Vec<PartitionHead>,
}

impl ShardEngine {
    /// The postings directory of `term` in a held segment, read by range.
    fn postings_of(&self, held: &Held, term: &str) -> Result<Option<Postings>> {
        let Some((offset, len)) = held.reader.postings_location(term)? else {
            return Ok(None);
        };
        let mut want = DIRECTORY_PREFIX.min(len);
        loop {
            let prefix = held.reader.range(section::POSTINGS, offset, want)?;
            if let Some(heads) = postings_directory(&prefix, held.reader.revision(), len)? {
                return Ok(Some(Postings { offset, heads }));
            }
            if want == len {
                return Err(KiwiError::Corrupt(format!(
                    "the postings of `{term}` are truncated"
                )));
            }
            want = (want * 4).min(len);
        }
    }

    /// Calls `each(local, tf)` for every pair of one partition.
    fn pairs(
        &self,
        held: &Held,
        postings: &Postings,
        head: &PartitionHead,
        each: impl FnMut(u32, u32) -> Result<()>,
    ) -> Result<()> {
        let bytes = held
            .reader
            .range(section::POSTINGS, postings.offset + head.offset, head.bytes)?;
        postings_pairs(&bytes, head.len, each)
    }

    pub(super) fn lookup(&self, req: &LookupRequest) -> Result<LookupResponse> {
        let access = self.access(&req.view)?;
        let filter = Filter::new(req.filters.as_ref());
        let mut out = Vec::with_capacity(req.keys.len());
        for (index, key) in req.keys.iter().enumerate() {
            let wanted = req.kinds.get(index).copied().unwrap_or(u8::MAX);
            let mut hits = KeyHits::default();
            if key.is_empty() {
                out.push(hits);
                continue;
            }
            for (&segment, held) in &self.segments {
                for (local, kinds) in held.reader.lookup(key)? {
                    if kinds & wanted == 0 {
                        continue;
                    }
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
                        root: self.doc_ord(doc)?,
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

    /// Whether any visible atom of a live document passes the filters.
    fn any_candidate(&self, access: &Access, filter: &Filter<'_>) -> Result<bool> {
        for doc in self.docs_in_order()? {
            if !self.passes(filter, doc)? {
                continue;
            }
            let (segment, _, first, count) = self.doc_place(doc)?;
            for local in first..first + count {
                if access.allows(segment, self.atom_row(segment, local)?.class) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    pub(super) fn incoming(&self, req: &IncomingRequest) -> Result<IncomingResponse> {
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
                        edges.push(InEdge {
                            from: ord,
                            from_id: atom.id.clone(),
                            root: self.doc_ord(doc)?,
                            root_status: row.meta.status.clone(),
                            root_cand: self.passes(&filter, doc)?,
                            kind: stored.edge.kind.as_u8(),
                            mode: stored.edge.mode.as_u8(),
                            index: stored.index - row.first_edge,
                        });
                    }
                }
            }
            edges.sort_by_key(|e| (e.from, e.index));
            out.push(edges);
        }
        Ok(IncomingResponse { keys: out })
    }

    /// The live document frequency of `term` per field in the view, in this shard:
    /// partition lengths from the directory, walked only where atoms are dead.
    fn df(&self, access: &Access, term: &str) -> Result<[u64; 4]> {
        let mut df = [0u64; 4];
        for (&segment, held) in &self.segments {
            let Some(postings) = self.postings_of(held, term)? else {
                continue;
            };
            let dead = self.has_dead(segment, held);
            for head in &postings.heads {
                if !access.allows(segment, head.class) {
                    continue;
                }
                let live = if dead {
                    let mut live = 0u64;
                    self.pairs(held, &postings, head, |local, _| {
                        if self.doc_at(held, local).is_some() {
                            live += 1;
                        }
                        Ok(())
                    })?;
                    live
                } else {
                    u64::from(head.len)
                };
                df[usize::from(head.field)] += live;
            }
        }
        Ok(df)
    }

    pub(super) fn stats(&self, req: &StatsRequest) -> Result<StatsResponse> {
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
                .map(|v| super::QueryVector::new(v))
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
    ) -> Result<Vec<Scored>> {
        let limit = query.limit as usize;
        if stats.atoms == 0 || limit == 0 {
            return Ok(Vec::new());
        }
        let n = stats.atoms as f64;
        let average: [f64; 4] = std::array::from_fn(|f| stats.lengths[f] as f64 / n);
        let docs: Option<BTreeSet<u32>> = query.docs.as_ref().map(|d| d.iter().copied().collect());
        let mut best = TopK(BinaryHeap::new(), limit);
        for (&segment, held) in &self.segments {
            let atoms = held
                .docs
                .iter()
                .map(|(f, c, _)| (f + c) as usize)
                .max()
                .unwrap_or(0);
            let mut scores: Vec<f64> = Vec::new();
            let mut touched: Vec<u32> = Vec::new();
            // One term's frequency in each atom: its fields' counts, weighted and
            // normalised by each field's length, summed before the one saturation; and
            // a bit per atom that holds it. Single precision and bits keep a shard's
            // working set within its memory budget.
            let mut frequency: Vec<f32> = Vec::new();
            let mut holding: Vec<u64> = Vec::new();
            let lengths = RefCell::new(FieldLengths::new(held)?);
            for (term, weight) in &query.terms {
                let Some(df) = stats.df.get(term) else {
                    continue;
                };
                let Some(postings) = self.postings_of(held, term)? else {
                    continue;
                };
                // The atoms holding the term: at least those of its most frequent field.
                let held_by = df.iter().copied().max().unwrap_or(0) as f64;
                if held_by == 0.0 {
                    continue;
                }
                let idf = (1.0 + (n - held_by + 0.5) / (held_by + 0.5)).ln();
                for head in &postings.heads {
                    let field = usize::from(head.field);
                    if !access.allows(segment, head.class) || df[field] == 0 {
                        continue;
                    }
                    let b = FIELD_B[field];
                    let per_length = b / average[field].max(f64::MIN_POSITIVE);
                    self.pairs(held, &postings, head, |local, tf| {
                        let Some((doc, _)) = self.doc_at(held, local) else {
                            return Ok(());
                        };
                        if let Some(docs) = &docs
                            && !docs.contains(&self.doc_ord(doc)?)
                        {
                            return Ok(());
                        }
                        if !filter.is_open() && !self.passes(filter, doc)? {
                            return Ok(());
                        }
                        let dl = lengths.borrow_mut().get(&self.blocks, held, local, field)?;
                        if frequency.is_empty() {
                            frequency.resize(atoms, 0.0);
                            holding.resize(atoms.div_ceil(64), 0);
                        }
                        let (Some(slot), Some(bits)) = (
                            frequency.get_mut(local as usize),
                            holding.get_mut(local as usize / 64),
                        ) else {
                            return Err(KiwiError::Corrupt("a posting names a missing atom".into()));
                        };
                        *bits |= 1 << (local % 64);
                        *slot += (FIELD_WEIGHTS[field] * f64::from(tf)
                            / (1.0 - b + per_length * f64::from(dl))) as f32;
                        Ok(())
                    })?;
                }
                if !frequency.is_empty() && scores.is_empty() {
                    scores.resize(atoms, 0.0);
                }
                let w = idf * (1.0 + K1) * weight;
                for (word, bits) in holding.iter_mut().enumerate() {
                    let mut set = std::mem::take(bits);
                    while set != 0 {
                        let local = word * 64 + set.trailing_zeros() as usize;
                        set &= set - 1;
                        let (Some(tf), Some(slot)) = (frequency.get_mut(local), scores.get_mut(local)) else {
                            continue;
                        };
                        let tf = f64::from(std::mem::take(tf));
                        if *slot == 0.0 {
                            touched.push(local as u32);
                        }
                        *slot += w * tf / (K1 + tf);
                    }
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

    pub(super) fn search(&self, req: &SearchOpRequest) -> Result<SearchOpResponse> {
        let access = self.access(&req.view)?;
        let filter = Filter::new(req.filters.as_ref());
        let view = View::from_hex(&req.view)?;
        let mut out = SearchOpResponse::default();
        for query in &req.lexical {
            out.lexical.push(self.score(query, &req.stats, &access, &filter)?);
        }
        if !req.dense.is_empty() {
            let vector_access = self.vector_access(&access, &req.vector_classes)?;
            for rescore in &req.dense {
                let query = super::QueryVector::new(&rescore.vector)?;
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
            'docs: for doc in self.docs_in_order()? {
                if !self.passes(&filter, doc)? {
                    continue;
                }
                let start = self.doc_ord(doc)?;
                let (segment, _, first, count) = self.doc_place(doc)?;
                let all = self.doc_all_visible(doc, &view)?;
                for i in 0..count {
                    if out.listing.len() >= req.listing as usize {
                        break 'docs;
                    }
                    let visible = all || {
                        let atom = self.atom_row(segment, first + i)?;
                        access.allows(segment, atom.class)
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
            if let Some((_, _, doc)) = self.locate(ord) {
                out.status.insert(ord, self.doc_row(doc)?.meta.status.clone());
            }
        }
        Ok(out)
    }
}
