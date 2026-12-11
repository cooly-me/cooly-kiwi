//! Writing a segment from indexed documents, and reading it back by range.
//!
//! The layouts of the index sections (kinds from `kiwi_core::segment::section`):
//!
//! - **postings** (7): a [keyed table](crate::fsttable) from term to its partitions,
//!   `count varint`, then per partition sorted by `(class, field)`: `class varint`,
//!   `field u8`, `postings varint`, `bytes varint`, and `(atom delta varint, tf
//!   varint)` pairs by local atom id. Document frequency per class is the partition's
//!   length before tombstones; queries count only live postings.
//! - **field lengths** (6): `atoms × 4 × u32`, read by range for one atom.
//! - **vectors** (8): see [`crate::vectors`].
//! - **trigrams** (9): `count u32`, sorted trigrams `count × u32`, offsets
//!   `(count + 1) × u32`, then delta-varint local atom ids.
//! - **paragraphs** (10): `atoms u32`, offsets `(atoms + 1) × u32` in hashes, then
//!   16-byte hashes.
//! - **keys** (11): a keyed table from folded key to `count varint` and `(atom varint,
//!   kinds u8)` by atom.
//! - **edges** (12): `atoms u32`, the first edge of each atom `(atoms + 1) × u32`, then
//!   a record table of edges `(from u32, kind u8, mode u8, key, target)` by source atom.
//! - **reverse edges** (13): a keyed table from target key to `count varint` and the
//!   delta-varint indexes of the edges that name it.
//! - **glossary** (14): a record table of `(atom u32, term, aliases)` by atom.

use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::{BTreeMap, HashMap};

use kiwi_core::codec::{Reader, RecordTable, RecordTableWriter, Writer};
use kiwi_core::container::{ContainerHeader, ContainerWriter, FIXED_HEADER, SEGMENT_MAGIC};
use kiwi_core::model::{AccessDecl, EdgeKind, GlossaryDef, ResolveMode, SymEdge};
use kiwi_core::segment::{
    self as fmt, AtomRow, Bodies, DocRow, FIELDS, NO_ATOM, SEGMENT_REVISION, SegmentMeta, section,
};
use kiwi_core::{ClassId, KiwiError, Result};

use crate::fsttable::{FstTable, FstTableWriter};
use crate::indexed::{IndexedAtom, IndexedDoc, doc_keys};
use crate::vectors::{self, Quantized};

/// Reads ranges of one segment's bytes, borrowed for `'s` where the bytes are in
/// memory.
pub trait RangeSource<'s> {
    /// `len` bytes at `offset`.
    fn read(&self, offset: u64, len: u64) -> Result<Cow<'s, [u8]>>;
}

impl<'s> RangeSource<'s> for &'s [u8] {
    fn read(&self, offset: u64, len: u64) -> Result<Cow<'s, [u8]>> {
        let start = usize::try_from(offset).map_err(|_| KiwiError::Corrupt("an offset".into()))?;
        let end = start
            .checked_add(usize::try_from(len).map_err(|_| KiwiError::Corrupt("a length".into()))?)
            .ok_or_else(|| KiwiError::Corrupt("a range".into()))?;
        self.get(start..end)
            .map(Cow::Borrowed)
            .ok_or_else(|| KiwiError::Corrupt(format!("range {offset}+{len} is past the segment's end")))
    }
}

/// One posting while a segment is built: `(class, field, local atom, frequency)`.
type Posting = (u32, u8, u32, u32);

fn put_varint_u32(w: &mut Writer, value: u32) {
    w.varint(u64::from(value));
}

/// Writes a segment holding `docs`, which must be sorted by path with no path twice.
pub fn build_segment(docs: &[IndexedDoc], compile_revision: &str) -> Result<Vec<u8>> {
    for pair in docs.windows(2) {
        if pair[0].path >= pair[1].path {
            return Err(KiwiError::InvalidInput(format!(
                "documents must be sorted by unique path (`{}` then `{}`)",
                pair[0].path, pair[1].path
            )));
        }
    }
    // Classes, local ids.
    let mut chains: BTreeMap<ClassId, &Vec<AccessDecl>> = BTreeMap::new();
    let mut atom_classes: Vec<ClassId> = Vec::new();
    for doc in docs {
        if doc.atoms.is_empty() {
            return Err(KiwiError::InvalidInput(format!("`{}` has no atoms", doc.path)));
        }
        for atom in &doc.atoms {
            let class = atom.class();
            chains.entry(class).or_insert(&atom.chain);
            atom_classes.push(class);
        }
    }
    let class_index: BTreeMap<ClassId, u32> =
        chains.keys().enumerate().map(|(i, c)| (*c, i as u32)).collect();
    let classes: Vec<(ClassId, Vec<AccessDecl>)> =
        chains.iter().map(|(c, chain)| (*c, (*chain).clone())).collect();
    let atom_count = atom_classes.len();
    let class_of = |local: usize| class_index[&atom_classes[local]];

    let mut docs_table = RecordTableWriter::new();
    let mut atoms_table = RecordTableWriter::new();
    let mut bodies: Vec<&str> = Vec::with_capacity(atom_count);
    let mut lengths = Writer::with_capacity(atom_count * FIELDS * 4);
    let mut postings: BTreeMap<&str, Vec<Posting>> = BTreeMap::new();
    let mut vectors_in: Vec<(u32, u32, &Quantized)> = Vec::new();
    let mut trigrams: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut paragraphs = Writer::new();
    let mut paragraph_offsets: Vec<u32> = vec![0];
    let mut keys: BTreeMap<String, BTreeMap<u32, u8>> = BTreeMap::new();
    let mut edges_table = RecordTableWriter::new();
    let mut edge_starts: Vec<u32> = Vec::with_capacity(atom_count + 1);
    let mut reverse: BTreeMap<&str, Vec<u32>> = BTreeMap::new();
    let mut glossary = RecordTableWriter::new();
    let mut edge_count = 0u32;

    let mut first = 0u32;
    for (d, doc) in docs.iter().enumerate() {
        let count = doc.atoms.len() as u32;
        let first_edge = edge_count;
        // Edges by source atom.
        let mut by_atom: Vec<Vec<&SymEdge>> = vec![Vec::new(); doc.atoms.len()];
        for edge in &doc.edges {
            let slot = by_atom.get_mut(edge.from as usize).ok_or_else(|| {
                KiwiError::InvalidInput(format!("`{}`: an edge leaves a missing atom", doc.path))
            })?;
            slot.push(edge);
        }
        for (i, atom) in doc.atoms.iter().enumerate() {
            let local = first + i as u32;
            edge_starts.push(edge_count);
            for edge in &by_atom[i] {
                let mut w = Writer::new();
                w.u32(local);
                w.u8(edge.kind.as_u8());
                w.u8(edge.mode.as_u8());
                w.str(&edge.key);
                w.str(&edge.target);
                edges_table.push(&w.into_bytes())?;
                if !edge.key.is_empty() {
                    reverse.entry(edge.key.as_str()).or_default().push(edge_count);
                }
                edge_count += 1;
            }
            let class = class_of(local as usize);
            let row = AtomRow {
                id: atom.id.clone(),
                anchor: atom.anchor.clone(),
                doc: d as u32,
                parent: match atom.parent {
                    Some(p) if p < i as u32 => first + p,
                    Some(_) => {
                        return Err(KiwiError::InvalidInput(format!(
                            "`{}`: a parent after its child",
                            atom.id
                        )));
                    }
                    None => NO_ATOM,
                },
                depth: atom.depth,
                hash: atom.hash,
                title: atom.title.clone(),
                l0: atom.l0.clone(),
                l1: atom.l1.clone(),
                tokens: atom.tokens,
                class,
                aliases: atom.aliases.clone(),
                line: atom.line,
            };
            atoms_table.push(&row.encode())?;
            bodies.push(&atom.body);
            for length in atom.lengths {
                lengths.u32(length);
            }
            for (term, field, tf) in &atom.terms {
                postings
                    .entry(term.as_str())
                    .or_default()
                    .push((class, *field, local, *tf));
            }
            if let Some(vector) = &atom.vector {
                vectors_in.push((class, local, vector));
            }
            for trigram in &atom.trigrams {
                trigrams.entry(*trigram).or_default().push(local);
            }
            for hash in &atom.paragraphs {
                paragraphs.raw(hash);
            }
            let total = paragraph_offsets.last().copied().unwrap_or(0) + atom.paragraphs.len() as u32;
            paragraph_offsets.push(total);
        }
        for (key, targets) in doc_keys(doc) {
            let entry = keys.entry(key).or_default();
            for (atom, kinds) in targets {
                *entry.entry(first + atom).or_insert(0) |= kinds;
            }
        }
        for def in &doc.glossary {
            if def.atom >= count {
                return Err(KiwiError::InvalidInput(format!(
                    "`{}`: a term names a missing atom",
                    doc.path
                )));
            }
            let mut w = Writer::new();
            w.u32(first + def.atom);
            w.str(&def.term);
            w.strs(&def.aliases);
            glossary.push(&w.into_bytes())?;
        }
        let row = DocRow {
            path: doc.path.clone(),
            doc_id: doc.doc_id.clone(),
            title: doc.title.clone(),
            meta: doc.meta.clone(),
            file_hash: doc.file_hash,
            blob: doc.blob.clone(),
            compile_key: doc.compile_key.clone(),
            first_atom: first,
            atom_count: count,
            first_edge,
            edge_count: edge_count - first_edge,
        };
        docs_table.push(&row.encode())?;
        first = first
            .checked_add(count)
            .ok_or_else(|| KiwiError::InvalidInput("a segment holds more than 4 billion atoms".into()))?;
    }
    edge_starts.push(edge_count);

    let mut c = ContainerWriter::new(SEGMENT_MAGIC, SEGMENT_REVISION);
    c.section(
        section::META,
        SegmentMeta {
            compile_revision: compile_revision.to_owned(),
            docs: docs.len() as u32,
            atoms: atom_count as u32,
        }
        .encode(),
    )?;
    c.section(section::CLASSES, fmt::encode_classes(&classes))?;
    c.section(section::DOCS, docs_table.finish())?;
    c.section(section::ATOMS, atoms_table.finish())?;
    c.section(section::BODIES, fmt::encode_bodies(&bodies))?;
    c.section(section::FIELD_LENGTHS, lengths.into_bytes())?;

    let mut table = FstTableWriter::new();
    for (term, mut list) in postings {
        list.sort_unstable();
        let mut w = Writer::new();
        let mut partitions: Vec<(u32, u8, &[Posting])> = Vec::new();
        let mut start = 0;
        for i in 1..=list.len() {
            if i == list.len() || (list[i].0, list[i].1) != (list[start].0, list[start].1) {
                partitions.push((list[start].0, list[start].1, &list[start..i]));
                start = i;
            }
        }
        w.varint(partitions.len() as u64);
        for (class, field, items) in partitions {
            let mut pairs = Writer::new();
            let mut last = 0u32;
            for (_, _, atom, tf) in items {
                put_varint_u32(&mut pairs, atom - last);
                put_varint_u32(&mut pairs, *tf);
                last = *atom;
            }
            put_varint_u32(&mut w, class);
            w.u8(field);
            w.varint(items.len() as u64);
            w.bytes(&pairs.into_bytes());
        }
        table.push(term, &w.into_bytes())?;
    }
    c.section(section::POSTINGS, table.finish()?)?;

    vectors_in.sort_by_key(|(class, atom, _)| (*class, *atom));
    c.section(section::VECTORS, vectors::encode(&vectors_in))?;

    let mut grams: Vec<(u32, Vec<u32>)> = trigrams.into_iter().collect();
    grams.sort_unstable_by_key(|(gram, _)| *gram);
    let mut w = Writer::new();
    w.u32(grams.len() as u32);
    for (gram, _) in &grams {
        w.u32(*gram);
    }
    let mut data = Writer::new();
    let mut offsets = Vec::with_capacity(grams.len() + 1);
    offsets.push(0u32);
    for (_, atoms) in &grams {
        let mut last = 0u32;
        for atom in atoms {
            put_varint_u32(&mut data, atom - last);
            last = *atom;
        }
        offsets.push(data.len() as u32);
    }
    for offset in offsets {
        w.u32(offset);
    }
    w.raw(&data.into_bytes());
    c.section(section::TRIGRAMS, w.into_bytes())?;

    let mut w = Writer::new();
    w.u32(atom_count as u32);
    for offset in &paragraph_offsets {
        w.u32(*offset);
    }
    w.raw(&paragraphs.into_bytes());
    c.section(section::PARAGRAPHS, w.into_bytes())?;

    let mut table = FstTableWriter::new();
    for (key, targets) in &keys {
        let mut w = Writer::new();
        w.varint(targets.len() as u64);
        for (atom, kinds) in targets {
            put_varint_u32(&mut w, *atom);
            w.u8(*kinds);
        }
        table.push(key, &w.into_bytes())?;
    }
    c.section(section::KEYS, table.finish()?)?;

    let mut w = Writer::new();
    w.u32(atom_count as u32);
    for start in &edge_starts {
        w.u32(*start);
    }
    w.raw(&edges_table.finish());
    c.section(section::EDGES, w.into_bytes())?;

    let mut table = FstTableWriter::new();
    for (key, list) in reverse {
        let mut w = Writer::new();
        w.varint(list.len() as u64);
        let mut last = 0u32;
        for edge in list {
            put_varint_u32(&mut w, edge - last);
            last = edge;
        }
        table.push(key, &w.into_bytes())?;
    }
    c.section(section::REVERSE_EDGES, table.finish()?)?;
    c.section(section::GLOSSARY, glossary.finish())?;
    Ok(c.finish())
}

/// One edge of a segment, as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredEdge {
    /// Its index in the edge section.
    pub index: u32,
    /// The local id of its source atom.
    pub from: u32,
    /// The edge as stored: its `from` is the source atom's local id, like
    /// [`StoredEdge::from`].
    pub edge: SymEdge,
}

const KINDS: usize = 15;

/// Reads a segment through a [`RangeSource`]: the header first, then sections or
/// single records on demand. Whole sections read once are kept.
pub struct SegmentReader<'s, S: RangeSource<'s>> {
    source: S,
    header: ContainerHeader,
    sections: [OnceCell<Cow<'s, [u8]>>; KINDS],
    counts: [OnceCell<u32>; KINDS],
}

impl<'s, S: RangeSource<'s>> std::fmt::Debug for SegmentReader<'s, S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SegmentReader")
            .field("header", &self.header)
            .finish()
    }
}

fn u32_at(bytes: &[u8], at: usize) -> Result<u32> {
    let slot = bytes
        .get(at..at + 4)
        .ok_or_else(|| KiwiError::Corrupt("a u32 is out of range".into()))?;
    let mut out = [0u8; 4];
    out.copy_from_slice(slot);
    Ok(u32::from_le_bytes(out))
}

impl<'s, S: RangeSource<'s>> SegmentReader<'s, S> {
    /// Opens a segment of `total` bytes, reading its header.
    pub fn open(source: S, total: u64) -> Result<Self> {
        let prefix = source.read(0, FIXED_HEADER)?;
        let (revision, count) = ContainerHeader::section_count(&prefix, SEGMENT_MAGIC)?;
        if revision != SEGMENT_REVISION && revision + 1 != SEGMENT_REVISION {
            return Err(KiwiError::Format(format!(
                "segment revision {revision} (this engine reads {} and {SEGMENT_REVISION})",
                SEGMENT_REVISION - 1
            )));
        }
        let head = source.read(0, FIXED_HEADER + ContainerHeader::table_len(count))?;
        let header = ContainerHeader::parse(&head, SEGMENT_MAGIC, total)?;
        Ok(Self {
            source,
            header,
            sections: Default::default(),
            counts: Default::default(),
        })
    }

    /// The container header (section offsets).
    pub fn header(&self) -> &ContainerHeader {
        &self.header
    }

    /// The whole bytes of section `kind`, read once.
    pub fn section(&self, kind: u32) -> Result<&[u8]> {
        if kind as usize >= KINDS {
            return Err(KiwiError::Corrupt(format!("section kind {kind}")));
        }
        let slot = self
            .sections
            .get(kind as usize)
            .ok_or_else(|| KiwiError::Corrupt(format!("section kind {kind}")))?;
        if let Some(bytes) = slot.get() {
            return Ok(bytes);
        }
        let range = self.header.require(kind)?;
        let bytes = self.source.read(range.offset, range.len)?;
        Ok(slot.get_or_init(|| bytes))
    }

    fn range(&self, kind: u32, offset: u64, len: u64) -> Result<Cow<'s, [u8]>> {
        let range = self.header.require(kind)?;
        if offset.checked_add(len).is_none_or(|end| end > range.len) {
            return Err(KiwiError::Corrupt(format!("a read past section {kind}")));
        }
        self.source.read(range.offset + offset, len)
    }

    /// Record `index` of the record table that starts at `base` within section `kind`,
    /// read by range (two small reads).
    fn record(&self, kind: u32, base: u64, index: u32) -> Result<Cow<'s, [u8]>> {
        let slot = self
            .counts
            .get(kind as usize)
            .ok_or_else(|| KiwiError::Corrupt(format!("section kind {kind}")))?;
        let count = match slot.get() {
            Some(count) => *count,
            None => {
                let count = u32_at(&self.range(kind, base, 4)?, 0)?;
                *slot.get_or_init(|| count)
            }
        };
        if index >= count {
            return Err(KiwiError::Corrupt(format!(
                "record {index} of {count} in section {kind}"
            )));
        }
        let offsets = self.range(kind, base + 4 + 4 * u64::from(index), 8)?;
        let (start, end) = (u64::from(u32_at(&offsets, 0)?), u64::from(u32_at(&offsets, 4)?));
        if end < start {
            return Err(KiwiError::Corrupt("record offsets out of order".into()));
        }
        self.range(kind, base + 4 + 4 * (u64::from(count) + 1) + start, end - start)
    }

    /// The meta section.
    pub fn meta(&self) -> Result<SegmentMeta> {
        SegmentMeta::decode(self.section(section::META)?)
    }

    /// The class table.
    pub fn classes(&self) -> Result<Vec<(ClassId, Vec<AccessDecl>)>> {
        fmt::decode_classes(self.section(section::CLASSES)?)
    }

    /// Document `index`, read by range.
    pub fn doc(&self, index: u32) -> Result<DocRow> {
        DocRow::decode(&self.record(section::DOCS, 0, index)?)
    }

    /// Every document.
    pub fn docs(&self) -> Result<Vec<DocRow>> {
        fmt::decode_table(self.section(section::DOCS)?, DocRow::decode)
    }

    /// Atom `local`, read by range.
    pub fn atom(&self, local: u32) -> Result<AtomRow> {
        AtomRow::decode(&self.record(section::ATOMS, 0, local)?)
    }

    /// The edges whose index is in `first..first + count`, read by range.
    pub fn edges(&self, first: u32, count: u32) -> Result<Vec<StoredEdge>> {
        let atoms = u64::from(u32_at(&self.range(section::EDGES, 0, 4)?, 0)?);
        let base = 4 + 4 * (atoms + 1);
        let mut out = Vec::with_capacity(count as usize);
        for index in first..first + count {
            out.push(self.edge_at(base, index)?);
        }
        Ok(out)
    }

    fn edge_at(&self, base: u64, index: u32) -> Result<StoredEdge> {
        let bytes = self.record(section::EDGES, base, index)?;
        let mut r = Reader::new(&bytes);
        let from = r.u32()?;
        let kind = r.u8()?;
        let kind = EdgeKind::from_u8(kind).ok_or_else(|| KiwiError::Corrupt(format!("edge kind {kind}")))?;
        let mode = ResolveMode::from_u8(r.u8()?)?;
        let key = r.string()?;
        let target = r.string()?;
        r.finish("edge")?;
        Ok(StoredEdge {
            index,
            from,
            edge: SymEdge {
                from,
                kind,
                mode,
                key,
                target,
            },
        })
    }

    /// The atoms, with their kinds, that key `key` names in this segment.
    pub fn lookup(&self, key: &str) -> Result<Vec<(u32, u8)>> {
        let table = FstTable::parse(self.section(section::KEYS)?)?;
        let Some(record) = table.get(key)? else {
            return Ok(Vec::new());
        };
        let mut r = Reader::new(record);
        let count = r.count()?;
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push((r.varint_u32()?, r.u8()?));
        }
        r.finish("key targets")?;
        Ok(out)
    }

    /// The edges of this segment whose target key is `key`.
    pub fn incoming(&self, key: &str) -> Result<Vec<StoredEdge>> {
        let table = FstTable::parse(self.section(section::REVERSE_EDGES)?)?;
        let Some(record) = table.get(key)? else {
            return Ok(Vec::new());
        };
        let mut r = Reader::new(record);
        let count = r.count()?;
        let mut indexes = Vec::with_capacity(count);
        let mut last = 0u32;
        for _ in 0..count {
            last += r.varint_u32()?;
            indexes.push(last);
        }
        r.finish("reverse edges")?;
        let atoms = u64::from(u32_at(&self.range(section::EDGES, 0, 4)?, 0)?);
        let base = 4 + 4 * (atoms + 1);
        indexes
            .into_iter()
            .map(|index| self.edge_at(base, index))
            .collect()
    }

    /// The glossary definitions of the atoms `first..first + count`, as
    /// `(local atom, term, aliases)`.
    pub fn glossary(&self, first: u32, count: u32) -> Result<Vec<(u32, String, Vec<String>)>> {
        let table = RecordTable::parse(self.section(section::GLOSSARY)?)?;
        let atom_of = |index: usize| -> Result<u32> { u32_at(table.get(index)?, 0) };
        // Entries are sorted by atom: find the first at or after `first`.
        let (mut lo, mut hi) = (0usize, table.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            if atom_of(mid)? < first {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let mut out = Vec::new();
        for index in lo..table.len() {
            let mut r = Reader::new(table.get(index)?);
            let atom = r.u32()?;
            if atom >= first + count {
                break;
            }
            out.push((atom, r.string()?, r.strings()?));
        }
        Ok(out)
    }

    /// Decodes every document back into its indexed form (for a merge).
    pub fn decode_all(&self) -> Result<Vec<IndexedDoc>> {
        let classes = self.classes()?;
        let docs = self.docs()?;
        let atoms = fmt::decode_table(self.section(section::ATOMS)?, AtomRow::decode)?;
        let bodies = Bodies::parse(self.section(section::BODIES)?)?.all()?;
        if bodies.len() != atoms.len() {
            return Err(KiwiError::Corrupt("bodies and atoms disagree".into()));
        }
        let n = atoms.len();
        let lengths_bytes = self.section(section::FIELD_LENGTHS)?;
        if lengths_bytes.len() != n * FIELDS * 4 {
            return Err(KiwiError::Corrupt("field lengths and atoms disagree".into()));
        }
        let mut terms: Vec<Vec<(String, u8, u32)>> = vec![Vec::new(); n];
        let postings = FstTable::parse(self.section(section::POSTINGS)?)?;
        for (term, record) in postings.entries()? {
            let mut r = Reader::new(record);
            let partitions = r.count()?;
            for _ in 0..partitions {
                let _class = r.varint_u32()?;
                let field = r.u8()?;
                let count = r.count()?;
                let mut pairs = Reader::new(r.bytes()?);
                let mut atom = 0u32;
                for _ in 0..count {
                    atom += pairs.varint_u32()?;
                    let tf = pairs.varint_u32()?;
                    terms
                        .get_mut(atom as usize)
                        .ok_or_else(|| KiwiError::Corrupt("a posting names a missing atom".into()))?
                        .push((term.clone(), field, tf));
                }
                pairs.finish("postings")?;
            }
            r.finish("term")?;
        }
        for list in &mut terms {
            list.sort();
        }
        let mut vectors: Vec<Option<Quantized>> = vec![None; n];
        for (_, atom, vector) in vectors::decode(self.section(section::VECTORS)?)? {
            *vectors
                .get_mut(atom as usize)
                .ok_or_else(|| KiwiError::Corrupt("a vector names a missing atom".into()))? = Some(vector);
        }
        let mut trigrams: Vec<Vec<u32>> = vec![Vec::new(); n];
        {
            let bytes = self.section(section::TRIGRAMS)?;
            let mut r = Reader::new(bytes);
            let count = r.u32()? as usize;
            let grams = r.take(
                count
                    .checked_mul(4)
                    .ok_or_else(|| KiwiError::Corrupt("trigrams".into()))?,
            )?;
            let offsets = r.take((count + 1) * 4)?;
            let data = &bytes[r.position()..];
            for i in 0..count {
                let gram = u32_at(grams, i * 4)?;
                let (start, end) = (
                    u32_at(offsets, i * 4)? as usize,
                    u32_at(offsets, i * 4 + 4)? as usize,
                );
                let mut list = Reader::new(
                    data.get(start..end)
                        .ok_or_else(|| KiwiError::Corrupt("a trigram list is out of range".into()))?,
                );
                let mut atom = 0u32;
                while !list.is_done() {
                    atom += list.varint_u32()?;
                    trigrams
                        .get_mut(atom as usize)
                        .ok_or_else(|| KiwiError::Corrupt("a trigram names a missing atom".into()))?
                        .push(gram);
                }
            }
        }
        let mut paragraphs: Vec<Vec<[u8; 16]>> = Vec::with_capacity(n);
        {
            let bytes = self.section(section::PARAGRAPHS)?;
            let mut r = Reader::new(bytes);
            if r.u32()? as usize != n {
                return Err(KiwiError::Corrupt("paragraphs and atoms disagree".into()));
            }
            let offsets = r.take((n + 1) * 4)?;
            let data = &bytes[r.position()..];
            for i in 0..n {
                let (start, end) = (
                    u32_at(offsets, i * 4)? as usize,
                    u32_at(offsets, i * 4 + 4)? as usize,
                );
                let mut list = Vec::with_capacity(end.saturating_sub(start));
                for k in start..end {
                    let mut hash = [0u8; 16];
                    hash.copy_from_slice(
                        data.get(k * 16..k * 16 + 16)
                            .ok_or_else(|| KiwiError::Corrupt("a paragraph hash is out of range".into()))?,
                    );
                    list.push(hash);
                }
                paragraphs.push(list);
            }
        }
        let mut out = Vec::with_capacity(docs.len());
        for row in docs {
            let (first, count) = (row.first_atom as usize, row.atom_count as usize);
            let mut doc_atoms = Vec::with_capacity(count);
            for local in first..first + count {
                let atom = atoms
                    .get(local)
                    .ok_or_else(|| KiwiError::Corrupt("a document's atoms are out of range".into()))?;
                let chain = classes
                    .get(atom.class as usize)
                    .ok_or_else(|| KiwiError::Corrupt("an atom names a missing class".into()))?
                    .1
                    .clone();
                let mut lengths = [0u32; FIELDS];
                for (f, slot) in lengths.iter_mut().enumerate() {
                    *slot = u32_at(lengths_bytes, (local * FIELDS + f) * 4)?;
                }
                doc_atoms.push(IndexedAtom {
                    id: atom.id.clone(),
                    anchor: atom.anchor.clone(),
                    parent: (atom.parent != NO_ATOM).then(|| atom.parent - first as u32),
                    depth: atom.depth,
                    hash: atom.hash,
                    title: atom.title.clone(),
                    l0: atom.l0.clone(),
                    l1: atom.l1.clone(),
                    tokens: atom.tokens,
                    chain,
                    aliases: atom.aliases.clone(),
                    line: atom.line,
                    body: bodies[local].clone(),
                    terms: std::mem::take(&mut terms[local]),
                    lengths,
                    vector: vectors[local].take(),
                    trigrams: std::mem::take(&mut trigrams[local]),
                    paragraphs: std::mem::take(&mut paragraphs[local]),
                });
            }
            let edges = self
                .edges(row.first_edge, row.edge_count)?
                .into_iter()
                .map(|stored| SymEdge {
                    from: stored.from - row.first_atom,
                    ..stored.edge
                })
                .collect();
            let glossary = self
                .glossary(row.first_atom, row.atom_count)?
                .into_iter()
                .map(|(atom, term, aliases)| GlossaryDef {
                    term,
                    aliases,
                    atom: atom - row.first_atom,
                })
                .collect();
            out.push(IndexedDoc {
                path: row.path,
                doc_id: row.doc_id,
                title: row.title,
                meta: row.meta,
                file_hash: row.file_hash,
                blob: row.blob,
                compile_key: row.compile_key,
                atoms: doc_atoms,
                edges,
                glossary,
            });
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use kiwi_core::model::{Meta, Tokens, key_kind};

    use super::*;
    use crate::analyzer::Analyzer;
    use crate::indexed::{analyze_fields, paragraph_hashes, trigrams};

    fn atom(analyzer: &mut Analyzer, id: &str, parent: Option<u32>, label: &str, body: &str) -> IndexedAtom {
        let (terms, lengths) = analyze_fields(analyzer, [id, id, "", body]);
        IndexedAtom {
            id: id.into(),
            anchor: id.rsplit('#').next().unwrap_or("").into(),
            parent,
            depth: u8::from(parent.is_some()),
            hash: [3; 32],
            title: id.into(),
            l0: id.into(),
            l1: String::new(),
            tokens: Tokens::default(),
            chain: vec![AccessDecl::new(label, Vec::new())],
            aliases: Vec::new(),
            line: 1,
            body: body.into(),
            terms,
            lengths,
            vector: (label == "public").then(|| Quantized::from_f32(&[1.0, -2.0, 0.5]).unwrap()),
            trigrams: trigrams(body),
            paragraphs: paragraph_hashes(body),
        }
    }

    fn doc(path: &str, atoms: Vec<IndexedAtom>, edges: Vec<SymEdge>) -> IndexedDoc {
        IndexedDoc {
            path: path.into(),
            doc_id: Some(format!("ID-{}", path.len())),
            title: path.to_uppercase(),
            meta: Meta::default(),
            file_hash: [1; 32],
            blob: format!("blob-{path}"),
            compile_key: format!("key-{path}"),
            atoms,
            edges,
            glossary: vec![GlossaryDef {
                term: "Payout".into(),
                aliases: vec!["settlement".into()],
                atom: 0,
            }],
        }
    }

    fn sample() -> Vec<IndexedDoc> {
        let mut a = Analyzer::new();
        let edge = |from: u32, key: &str| SymEdge {
            from,
            kind: EdgeKind::Mentions,
            mode: ResolveMode::Link,
            key: key.into(),
            target: key.into(),
        };
        vec![
            doc(
                "alpha",
                vec![
                    atom(
                        &mut a,
                        "alpha",
                        None,
                        "public",
                        "Payments move money.\n\nSecond paragraph.",
                    ),
                    atom(&mut a, "alpha#x", Some(0), "internal", "Internal payment rails."),
                ],
                vec![edge(1, "beta")],
            ),
            doc(
                "beta",
                vec![atom(
                    &mut a,
                    "beta",
                    None,
                    "internal",
                    "Beta talks about payments.",
                )],
                vec![edge(0, "alpha#x"), edge(0, "nowhere")],
            ),
        ]
    }

    #[test]
    fn a_segment_decodes_to_its_documents_and_reencodes_identically() {
        let docs = sample();
        let bytes = build_segment(&docs, "r1").unwrap();
        let reader = SegmentReader::open(bytes.as_slice(), bytes.len() as u64).unwrap();
        let back = reader.decode_all().unwrap();
        assert_eq!(back, docs);
        assert_eq!(build_segment(&back, "r1").unwrap(), bytes);
        assert_eq!(reader.meta().unwrap().atoms, 3);
        assert_eq!(reader.classes().unwrap().len(), 2);
    }

    #[test]
    fn point_reads_find_keys_edges_and_records() {
        let docs = sample();
        let bytes = build_segment(&docs, "r1").unwrap();
        let reader = SegmentReader::open(bytes.as_slice(), bytes.len() as u64).unwrap();
        assert_eq!(reader.doc(1).unwrap().path, "beta");
        assert_eq!(reader.atom(1).unwrap().id, "alpha#x");
        assert_eq!(
            reader.lookup("alpha#x").unwrap(),
            vec![(1, key_kind::ATOM_ID | key_kind::HEADING)]
        );
        assert_eq!(
            reader.lookup("alpha").unwrap(),
            vec![(0, key_kind::ATOM_ID | key_kind::DOC_ID | key_kind::TITLE)]
        );
        assert_eq!(
            reader.lookup("payout").unwrap(),
            vec![(0, key_kind::TERM), (2, key_kind::TERM)]
        );
        let incoming = reader.incoming("alpha#x").unwrap();
        assert_eq!(incoming.len(), 1);
        assert_eq!(incoming[0].from, 2);
        let beta = reader.doc(1).unwrap();
        let edges = reader.edges(beta.first_edge, beta.edge_count).unwrap();
        assert_eq!(edges.len(), 2);
        assert_eq!(reader.glossary(2, 1).unwrap()[0].1, "Payout");
        assert!(reader.doc(2).is_err());
    }

    #[test]
    fn unsorted_or_broken_input_is_refused() {
        let mut docs = sample();
        docs.swap(0, 1);
        assert!(build_segment(&docs, "r1").is_err());
        let mut docs = sample();
        docs[0].edges[0].from = 9;
        assert!(build_segment(&docs, "r1").is_err());
        let bytes = build_segment(&sample(), "r1").unwrap();
        assert!(SegmentReader::open(bytes.as_slice(), bytes.len() as u64 - 1).is_err());
    }
}
