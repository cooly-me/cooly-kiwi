//! Atoms by ordinal, maps level by level, literal pages and paragraph checks: the
//! operations that walk documents. Maps and literal searches answer in chunks with a
//! cursor, so an answer stays small however large the scope.

use std::collections::{BTreeMap, HashMap, VecDeque};

use kiwi_core::codec::Reader;
use kiwi_core::segment::{NO_ATOM, section};
use kiwi_core::{ClassId, KiwiError, Result};
use roaring::RoaringBitmap;

use super::{Access, Filter, Held, ShardEngine, u32_le};
use crate::query::common::{
    ITEM_OVERHEAD, NODE_OVERHEAD, SUMMARY_OVERHEAD, literal_at, literal_excerpt, text_tokens,
};
use crate::query::ops::*;

/// One atom of a document, as a map walks it.
#[derive(Debug, Clone, Copy)]
struct Node {
    ord: u32,
    parent: Option<u32>,
    visible: bool,
    cost: u32,
    summary: Option<u32>,
}

impl ShardEngine {
    pub(super) fn atoms(&self, req: &AtomsRequest) -> Result<AtomsResponse> {
        let access = self.access(&req.view)?;
        let mut atoms = Vec::new();
        let mut docs: BTreeMap<u32, DocInfo> = BTreeMap::new();
        let mut doc_edges: HashMap<usize, Vec<kiwi_index::StoredEdge>> = HashMap::new();
        let mut seen = std::collections::BTreeSet::new();
        let mut last_block: (u32, kiwi_index::BodyBlock) = (u32::MAX, kiwi_index::BodyBlock::default());
        for &(start, count) in &req.ranges {
            for ord in start..start.saturating_add(count) {
                if !seen.insert(ord) {
                    continue;
                }
                let Some((segment, local, doc)) = self.locate(ord) else {
                    continue;
                };
                let atom = self.atom_row(segment, local)?;
                let (_, _, first, _) = self.doc_place(doc)?;
                let doc_start = self.doc_ord(doc)?;
                let parent = (atom.parent != NO_ATOM)
                    .then(|| atom.parent.checked_sub(first).map(|p| doc_start + p))
                    .flatten();
                let visible = access.allows(segment, atom.class);
                let fields = if visible {
                    let held = self.held(segment)?;
                    let body = if req.body {
                        if last_block.0 != segment {
                            last_block = (segment, kiwi_index::BodyBlock::default());
                        }
                        Some(held.reader.body_cached(local, &mut last_block.1)?)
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

    /// Every atom of document `doc`, in order.
    fn doc_nodes(&self, access: &Access, doc: usize) -> Result<Vec<Node>> {
        let (segment, _, first, count) = self.doc_place(doc)?;
        let start = self.doc_ord(doc)?;
        let mut out = Vec::with_capacity(count as usize);
        for i in 0..count {
            let atom = self.atom_row(segment, first + i)?;
            out.push(Node {
                ord: start + i,
                parent: (atom.parent != NO_ATOM)
                    .then(|| atom.parent.checked_sub(first).map(|p| start + p))
                    .flatten(),
                visible: access.allows(segment, atom.class),
                cost: atom.tokens.id + atom.tokens.l0 + NODE_OVERHEAD,
                summary: (!atom.l1.is_empty()).then_some(atom.tokens.l1 + SUMMARY_OVERHEAD),
            });
        }
        Ok(out)
    }

    /// The scope's roots this shard holds, `(document, ordinal)` by ordinal.
    fn map_roots(&self, scope: &MapScope) -> Result<Vec<(usize, u32)>> {
        Ok(match scope {
            MapScope::All => self
                .docs_in_order()?
                .into_iter()
                .map(|d| Ok((d, self.doc_ord(d)?)))
                .collect::<Result<_>>()?,
            MapScope::Prefix(prefix) => {
                let mut out = Vec::new();
                for d in self.docs_in_order()? {
                    if self.doc_path(d)?.starts_with(prefix.as_str()) {
                        out.push((d, self.doc_ord(d)?));
                    }
                }
                out
            }
            MapScope::Atom(ord) => match self.locate(*ord) {
                Some((_, _, doc)) => vec![(doc, *ord)],
                None => Vec::new(),
            },
        })
    }

    pub(super) fn map(&self, req: &MapOpRequest) -> Result<MapOpResponse> {
        let access = self.access(&req.view)?;
        let roots = self.map_roots(&req.scope)?;
        let mut out = MapOpResponse::default();
        let mut nodes_of: HashMap<usize, Vec<Node>> = HashMap::new();
        if req.count {
            for &(doc, root) in &roots {
                let nodes = self.doc_nodes(&access, doc)?;
                let index: HashMap<u32, usize> = nodes.iter().enumerate().map(|(i, n)| (n.ord, i)).collect();
                let mut children: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
                for (i, n) in nodes.iter().enumerate() {
                    if let Some(p) = n.parent.and_then(|p| index.get(&p)) {
                        children[*p].push(i);
                    }
                }
                let Some(&top) = index.get(&root) else {
                    continue;
                };
                if !nodes[top].visible {
                    continue;
                }
                let mut queue = VecDeque::from([(top, 0u8)]);
                while let Some((i, rel)) = queue.pop_front() {
                    if rel >= req.depth {
                        let mut stack = vec![i];
                        while let Some(next) = stack.pop() {
                            if nodes[next].visible {
                                out.total += 1;
                                stack.extend(children[next].iter().copied());
                            }
                        }
                        continue;
                    }
                    out.total += 1;
                    for &child in &children[i] {
                        if nodes[child].visible {
                            queue.push_back((child, rel + 1));
                        } else {
                            out.hidden += 1;
                        }
                    }
                }
            }
        }
        let limit = req.limit.max(1) as usize;
        let after = req.after;
        if req.level == 0 {
            for &(doc, root) in &roots {
                if after.is_some_and(|(_, ord)| root <= ord) {
                    continue;
                }
                let nodes = match nodes_of.get(&doc) {
                    Some(nodes) => nodes.clone(),
                    None => self.doc_nodes(&access, doc)?,
                };
                let Some(node) = nodes.iter().find(|n| n.ord == root) else {
                    continue;
                };
                if !node.visible {
                    continue;
                }
                if out.nodes.len() == limit {
                    out.more = out.nodes.last().map(|n| (0, n.ord));
                    break;
                }
                out.nodes.push(MapCandidate {
                    ord: root,
                    parent: None,
                    at: 0,
                    rel: 0,
                    cost: node.cost,
                    summary: node.summary,
                });
                nodes_of.entry(doc).or_insert(nodes);
            }
            return Ok(out);
        }
        let first = after.map_or(0, |(at, _)| at as usize);
        'parents: for (at, &parent) in req.parents.iter().enumerate().skip(first) {
            let Some((_, _, doc)) = self.locate(parent) else {
                continue;
            };
            if let std::collections::hash_map::Entry::Vacant(slot) = nodes_of.entry(doc) {
                slot.insert(self.doc_nodes(&access, doc)?);
            }
            let nodes = nodes_of.get(&doc).map(Vec::as_slice).unwrap_or_default();
            for node in nodes.iter().filter(|n| n.parent == Some(parent) && n.visible) {
                if after.is_some_and(|(a, ord)| at as u32 == a && node.ord <= ord) {
                    continue;
                }
                if out.nodes.len() == limit {
                    out.more = out.nodes.last().map(|n| (n.at, n.ord));
                    break 'parents;
                }
                out.nodes.push(MapCandidate {
                    ord: node.ord,
                    parent: Some(parent),
                    at: at as u32,
                    rel: req.level,
                    cost: node.cost,
                    summary: node.summary,
                });
            }
        }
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

    pub(super) fn literal(&self, req: &LiteralOpRequest) -> Result<LiteralOpResponse> {
        let access = self.access(&req.view)?;
        let filter = Filter::new(req.filters.as_ref());
        let lower = req.ignore_case.then(|| req.needle.to_lowercase());
        let mut candidates: BTreeMap<u32, Option<RoaringBitmap>> = BTreeMap::new();
        for (&segment, held) in &self.segments {
            candidates.insert(segment, self.trigram_candidates(held, &req.needle)?);
        }
        let (from_ord, from_line) = req.from.unwrap_or((0, 0));
        let scan = req.scan.max(1) as usize;
        let mut out = LiteralOpResponse::default();
        let mut used = 0u32;
        let mut last_block: (u32, kiwi_index::BodyBlock) = (u32::MAX, kiwi_index::BodyBlock::default());
        for doc in self.docs_in_order()? {
            let (segment, _, first, count) = self.doc_place(doc)?;
            let start = self.doc_ord(doc)?;
            if start + count <= from_ord {
                continue;
            }
            if !self.passes(&filter, doc)? {
                continue;
            }
            let held = self.held(segment)?;
            let wanted = candidates.get(&segment).and_then(Option::as_ref);
            if last_block.0 != segment {
                last_block = (segment, kiwi_index::BodyBlock::default());
            }
            for i in 0..count {
                let ord = start + i;
                if ord < from_ord {
                    continue;
                }
                let local = first + i;
                if wanted.is_some_and(|w| !w.contains(local)) {
                    continue;
                }
                if ord == from_ord && from_line == u32::MAX {
                    continue;
                }
                let atom = self.atom_row(segment, local)?;
                if !access.allows(segment, atom.class) {
                    continue;
                }
                if out.scanned.len() == scan {
                    out.frontier = out.scanned.last().map(|(ord, _)| (*ord, u32::MAX));
                    return Ok(out);
                }
                out.scanned.push((ord, atom.id.clone()));
                let skip = if ord == from_ord { from_line } else { 0 };
                let body = held.reader.body_cached(local, &mut last_block.1)?;
                for (index, line) in body.lines().enumerate().skip(skip as usize) {
                    let Some(at) = literal_at(line, &req.needle, lower.as_deref()) else {
                        continue;
                    };
                    let text = literal_excerpt(line, at);
                    let cost = atom.tokens.id + req.extra_id + ITEM_OVERHEAD + text_tokens(&text);
                    let line = u32::try_from(index + 1).unwrap_or(u32::MAX);
                    used = used.saturating_add(cost);
                    out.matches.push(LiteralHit {
                        ord,
                        id: atom.id.clone(),
                        line,
                        text,
                        cost,
                    });
                    if used > req.budget {
                        out.frontier = Some((ord, line));
                        return Ok(out);
                    }
                }
            }
        }
        Ok(out)
    }

    pub(super) fn paragraphs(&self, req: &ParagraphsRequest) -> Result<ParagraphsResponse> {
        let access = self.access(&req.view)?;
        let wanted: Vec<[u8; 16]> = req
            .hashes
            .iter()
            .map(|h| kiwi_core::ids::unhex::<16>(h))
            .collect::<Result<_>>()?;
        let mut held_by = vec![(false, false); wanted.len()];
        let mut note = |slot: usize, segment: u32, local: u32| -> Result<()> {
            if self.ord_of(segment, local)?.is_none() {
                return Ok(());
            }
            let class = self.atom_row(segment, local)?.class;
            if access.allows(segment, class) {
                held_by[slot].0 = true;
            } else {
                held_by[slot].1 = true;
            }
            Ok(())
        };
        for (&segment, held) in &self.segments {
            // The paragraph index answers by range; a segment of the revision before it
            // is scanned.
            let mut indexed = true;
            for (slot, hash) in wanted.iter().enumerate() {
                match held.reader.paragraph_holders(hash)? {
                    Some(locals) => {
                        for local in locals {
                            note(slot, segment, local)?;
                        }
                    }
                    None => {
                        indexed = false;
                        break;
                    }
                }
            }
            if indexed {
                continue;
            }
            let kind = section::PARAGRAPHS;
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
                    for (slot, w) in wanted.iter().enumerate() {
                        if w == hash {
                            note(slot, segment, atom as u32)?;
                        }
                    }
                }
                at += n;
            }
        }
        Ok(ParagraphsResponse { held: held_by })
    }
}
