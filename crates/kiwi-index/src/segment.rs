//! Writing a segment from indexed documents, and reading it back by range.
//!
//! The layouts of the index sections (kinds from `kiwi_core::segment::section`):
//!
//! - **postings** (7): a [keyed table](crate::keyed) from term to its partitions:
//!   `count varint`, then the directory, per partition sorted by `(class, field)`:
//!   `class varint`, `field u8`, `postings varint`, `bytes varint`; then each
//!   partition's `(atom delta varint, tf varint)` pairs by local atom id, in directory
//!   order. A reader reads the directory alone, then only the partitions it wants
//!   ([`postings_directory`]). Document frequency per class is the partition's length
//!   before tombstones; queries count only live postings. (Revision 2 interleaved each
//!   partition's pairs after its directory entry.)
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
//! - **paragraph index** (15): a keyed table from a paragraph hash (32 hex digits) to
//!   `count varint` and the delta-varint local ids of the atoms holding it.

use std::borrow::Cow;
use std::cell::{OnceCell, RefCell};
use std::collections::{BTreeMap, HashMap};

use kiwi_core::codec::{Reader, RecordTableWriter, Writer};
use kiwi_core::container::{ContainerHeader, ContainerWriter, FIXED_HEADER, SEGMENT_MAGIC};
use kiwi_core::model::{AccessDecl, EdgeKind, GlossaryDef, ResolveMode, SymEdge};
use kiwi_core::segment::{
    self as fmt, AtomRow, Bodies, DocRow, FIELDS, NO_ATOM, SEGMENT_REVISION, SEGMENT_REVISION_READ,
    SegmentMeta, section,
};
use kiwi_core::{ClassId, KiwiError, Result};

use crate::indexed::{IndexedAtom, IndexedDoc, doc_keys};
use crate::keyed::{self, KeyedTable, KeyedTableWriter, record_by_range};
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
    let mut paragraph_index: BTreeMap<[u8; 16], Vec<u32>> = BTreeMap::new();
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
                let holders = paragraph_index.entry(*hash).or_default();
                if holders.last() != Some(&local) {
                    holders.push(local);
                }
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

    let mut table = KeyedTableWriter::new();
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
        let mut data = Writer::new();
        for (class, field, items) in partitions {
            let mut pairs = Writer::new();
            let mut last = 0u32;
            for (_, _, atom, tf) in items {
                put_varint_u32(&mut pairs, atom - last);
                put_varint_u32(&mut pairs, *tf);
                last = *atom;
            }
            let pairs = pairs.into_bytes();
            put_varint_u32(&mut w, class);
            w.u8(field);
            w.varint(items.len() as u64);
            w.varint(pairs.len() as u64);
            data.raw(&pairs);
        }
        w.raw(&data.into_bytes());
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

    let mut table = KeyedTableWriter::new();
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

    let mut table = KeyedTableWriter::new();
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
    let mut table = KeyedTableWriter::new();
    for (hash, atoms) in &paragraph_index {
        let mut w = Writer::new();
        w.varint(atoms.len() as u64);
        let mut last = 0u32;
        for atom in atoms {
            put_varint_u32(&mut w, atom - last);
            last = *atom;
        }
        table.push(&kiwi_core::ids::hex(hash), &w.into_bytes())?;
    }
    c.section(section::PARAGRAPH_INDEX, table.finish()?)?;
    Ok(c.finish())
}

/// One partition of a term's postings, as its directory gives it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PartitionHead {
    /// The class's index in the segment's class table.
    pub class: u32,
    /// The field.
    pub field: u8,
    /// Its postings.
    pub len: u32,
    /// Where its pairs start, from the record's start.
    pub offset: u64,
    /// Their bytes.
    pub bytes: u64,
}

/// The partition directory of a postings record of segment revision `revision`, from
/// the record's first bytes: `None` when `prefix` is too short to hold the directory
/// (revision 3), or is not the whole record (revision 2, whose directory is interleaved
/// with the pairs).
pub fn postings_directory(
    prefix: &[u8],
    revision: u32,
    record_len: u64,
) -> Result<Option<Vec<PartitionHead>>> {
    let mut r = Reader::new(prefix);
    let Ok(count) = r.varint() else {
        return Ok(None);
    };
    let count = usize::try_from(count).map_err(|_| corrupt("a postings directory"))?;
    if count as u64 > record_len {
        return Err(corrupt("a postings directory is longer than its record"));
    }
    let mut heads = Vec::with_capacity(count.min(1_024));
    if revision >= 3 {
        let mut sizes = Vec::with_capacity(count.min(1_024));
        for _ in 0..count {
            let entry = (|| -> Result<(u32, u8, u32, u64)> {
                Ok((r.varint_u32()?, r.u8()?, r.varint_u32()?, r.varint()?))
            })();
            let Ok((class, field, len, bytes)) = entry else {
                return Ok(None);
            };
            sizes.push((class, field, len, bytes));
        }
        let mut offset = r.position() as u64;
        for (class, field, len, bytes) in sizes {
            if usize::from(field) >= FIELDS {
                return Err(corrupt("a postings field is out of range"));
            }
            heads.push(PartitionHead {
                class,
                field,
                len,
                offset,
                bytes,
            });
            offset = offset
                .checked_add(bytes)
                .filter(|end| *end <= record_len)
                .ok_or_else(|| corrupt("a postings partition is out of its record"))?;
        }
        return Ok(Some(heads));
    }
    if (prefix.len() as u64) < record_len {
        return Ok(None);
    }
    for _ in 0..count {
        let class = r.varint_u32()?;
        let field = r.u8()?;
        let len = r.varint_u32()?;
        let bytes = r.count()? as u64;
        if usize::from(field) >= FIELDS {
            return Err(corrupt("a postings field is out of range"));
        }
        heads.push(PartitionHead {
            class,
            field,
            len,
            offset: r.position() as u64,
            bytes,
        });
        r.take(bytes as usize)?;
    }
    r.finish("postings")?;
    Ok(Some(heads))
}

/// Calls `each(local atom, tf)` for each of a partition's `len` pairs.
pub fn postings_pairs(pairs: &[u8], len: u32, mut each: impl FnMut(u32, u32) -> Result<()>) -> Result<()> {
    let mut r = Reader::new(pairs);
    let mut atom = 0u32;
    for _ in 0..len {
        atom = atom
            .checked_add(r.varint_u32()?)
            .ok_or_else(|| corrupt("a posting overflows"))?;
        let tf = r.varint_u32()?;
        each(atom, tf)?;
    }
    r.finish("posting pairs")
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

/// One document of a segment, read by range: everything its index derives from.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredDoc {
    /// Its row.
    pub row: DocRow,
    /// Its atoms' rows.
    pub atoms: Vec<AtomRow>,
    /// Each atom's access chain.
    pub chains: Vec<Vec<AccessDecl>>,
    /// Each atom's L2 body.
    pub bodies: Vec<String>,
    /// Its edges (`from` is the atom's index in the document).
    pub edges: Vec<SymEdge>,
    /// Its glossary definitions (`atom` is an index in the document).
    pub glossary: Vec<GlossaryDef>,
    /// Each atom's stored vector.
    pub vectors: Vec<Option<Quantized>>,
}

const KINDS: usize = 16;

/// The decompressed body block a scan read last (see [`SegmentReader::body_cached`]).
#[derive(Debug, Default)]
pub struct BodyBlock {
    index: Option<u64>,
    bytes: Vec<u8>,
}

/// Reads a segment through a [`RangeSource`]: the header first, then single records and
/// keys by range. Every lookup a build or a query makes per key or per atom reads a
/// few small ranges; only [`SegmentReader::decode_all`] (a merge) and
/// [`SegmentReader::section`] read whole sections, which are then kept.
pub struct SegmentReader<'s, S: RangeSource<'s>> {
    source: S,
    revision: u32,
    header: ContainerHeader,
    sections: [OnceCell<Cow<'s, [u8]>>; KINDS],
    counts: RefCell<BTreeMap<(u32, u64), u32>>,
}

impl<'s, S: RangeSource<'s>> std::fmt::Debug for SegmentReader<'s, S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SegmentReader")
            .field("header", &self.header)
            .finish()
    }
}

fn u32_at(bytes: &[u8], at: usize) -> Result<u32> {
    let end = at
        .checked_add(4)
        .ok_or_else(|| KiwiError::Corrupt("an offset".into()))?;
    let slot = bytes
        .get(at..end)
        .ok_or_else(|| KiwiError::Corrupt("a u32 is out of range".into()))?;
    let mut out = [0u8; 4];
    out.copy_from_slice(slot);
    Ok(u32::from_le_bytes(out))
}

fn corrupt(what: &str) -> KiwiError {
    KiwiError::Corrupt(what.to_owned())
}

/// `a × b` for sizes read from untrusted bytes.
fn mul(a: usize, b: usize) -> Result<usize> {
    a.checked_mul(b).ok_or_else(|| corrupt("a size overflows"))
}

impl<'s, S: RangeSource<'s>> SegmentReader<'s, S> {
    /// Opens a segment of `total` bytes, reading its header.
    pub fn open(source: S, total: u64) -> Result<Self> {
        let prefix = source.read(0, FIXED_HEADER)?;
        let (revision, count) = ContainerHeader::section_count(&prefix, SEGMENT_MAGIC)?;
        if !(SEGMENT_REVISION_READ..=SEGMENT_REVISION).contains(&revision) {
            return Err(KiwiError::Format(format!(
                "segment revision {revision} (this engine reads {SEGMENT_REVISION_READ} and {SEGMENT_REVISION})"
            )));
        }
        let head = source.read(0, FIXED_HEADER + ContainerHeader::table_len(count))?;
        let header = ContainerHeader::parse(&head, SEGMENT_MAGIC, total)?;
        Ok(Self {
            source,
            revision,
            header,
            sections: Default::default(),
            counts: RefCell::default(),
        })
    }

    /// The container header (section offsets).
    pub fn header(&self) -> &ContainerHeader {
        &self.header
    }

    /// The segment format revision it was written in.
    pub fn revision(&self) -> u32 {
        self.revision
    }

    /// The whole bytes of section `kind`, read once and kept.
    pub fn section(&self, kind: u32) -> Result<&[u8]> {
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

    /// `len` bytes at `offset` of section `kind`.
    pub fn range(&self, kind: u32, offset: u64, len: u64) -> Result<Cow<'s, [u8]>> {
        let range = self.header.require(kind)?;
        if offset.checked_add(len).is_none_or(|end| end > range.len) {
            return Err(KiwiError::Corrupt(format!("a read past section {kind}")));
        }
        self.source.read(range.offset + offset, len)
    }

    fn u32_in(&self, kind: u32, offset: u64) -> Result<u32> {
        u32_at(&self.range(kind, offset, 4)?, 0)
    }

    fn count(&self, kind: u32, base: u64) -> Result<u32> {
        if let Some(count) = self.counts.borrow().get(&(kind, base)) {
            return Ok(*count);
        }
        let count = self.u32_in(kind, base)?;
        self.counts.borrow_mut().insert((kind, base), count);
        Ok(count)
    }

    /// Record `index` of the record table that starts at `base` within section `kind`,
    /// read by range (two small reads).
    fn record(&self, kind: u32, base: u64, index: u32) -> Result<Cow<'s, [u8]>> {
        let count = self.count(kind, base)?;
        let read = |offset: u64, len: u64| self.range(kind, offset, len);
        record_by_range(&read, base, count, index)
    }

    fn keyed(&self, kind: u32, key: &str) -> Result<Option<Vec<u8>>> {
        let range = self.header.require(kind)?;
        let read = |offset: u64, len: u64| self.range(kind, offset, len);
        keyed::lookup(&read, range.len, key)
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

    /// The L2 body of atom `local`, read by range (one block).
    pub fn body(&self, local: u32) -> Result<String> {
        self.body_cached(local, &mut BodyBlock::default())
    }

    /// The body of atom `local`, reusing the decompressed block `last` holds when the
    /// body is in it, and leaving its own block there: a scan in atom order then reads
    /// and decompresses each block once.
    pub fn body_cached(&self, local: u32, last: &mut BodyBlock) -> Result<String> {
        let kind = section::BODIES;
        let (atoms, blocks) = (u64::from(self.u32_in(kind, 0)?), u64::from(self.u32_in(kind, 4)?));
        if u64::from(local) >= atoms {
            return Err(KiwiError::Corrupt(format!("body {local} of {atoms}")));
        }
        let entry = self.range(kind, 8 + 12 * u64::from(local), 12)?;
        let (block, start, len) = (
            u64::from(u32_at(&entry, 0)?),
            u32_at(&entry, 4)?,
            u32_at(&entry, 8)?,
        );
        if block >= blocks {
            return Err(corrupt("a body names a missing block"));
        }
        if last.index != Some(block) {
            let info = self.range(kind, 8 + 12 * atoms + 16 * block, 16)?;
            let mut r = Reader::new(&info);
            let (offset, compressed, raw) = (r.u64()?, r.u32()?, r.u32()?);
            let data_start = 8 + 12 * atoms + 16 * blocks;
            let data = self.range(
                kind,
                data_start
                    .checked_add(offset)
                    .ok_or_else(|| corrupt("a body block is out of range"))?,
                u64::from(compressed),
            )?;
            last.bytes = fmt::decompress_block(&data, raw as usize)?;
            last.index = Some(block);
        }
        fmt::slice_body(&last.bytes, start as usize, len as usize)
    }

    /// The field lengths of atom `local`.
    pub fn lengths(&self, local: u32) -> Result<[u32; FIELDS]> {
        let bytes = self.range(
            section::FIELD_LENGTHS,
            u64::from(local) * (FIELDS as u64) * 4,
            FIELDS as u64 * 4,
        )?;
        let mut out = [0u32; FIELDS];
        for (f, slot) in out.iter_mut().enumerate() {
            *slot = u32_at(&bytes, f * 4)?;
        }
        Ok(out)
    }

    fn edges_base(&self) -> Result<u64> {
        let atoms = u64::from(self.u32_in(section::EDGES, 0)?);
        Ok(4 + 4 * (atoms + 1))
    }

    /// The edges whose index is in `first..first + count`, read by range.
    pub fn edges(&self, first: u32, count: u32) -> Result<Vec<StoredEdge>> {
        let base = self.edges_base()?;
        let end = first
            .checked_add(count)
            .ok_or_else(|| corrupt("an edge range overflows"))?;
        (first..end).map(|index| self.edge_at(base, index)).collect()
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

    /// The atoms, with their kinds, that key `key` names in this segment (by range).
    pub fn lookup(&self, key: &str) -> Result<Vec<(u32, u8)>> {
        let Some(record) = self.keyed(section::KEYS, key)? else {
            return Ok(Vec::new());
        };
        let mut r = Reader::new(&record);
        let count = r.count()?;
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push((r.varint_u32()?, r.u8()?));
        }
        r.finish("key targets")?;
        Ok(out)
    }

    /// The edges of this segment whose target key is `key` (by range).
    pub fn incoming(&self, key: &str) -> Result<Vec<StoredEdge>> {
        let Some(record) = self.keyed(section::REVERSE_EDGES, key)? else {
            return Ok(Vec::new());
        };
        let mut r = Reader::new(&record);
        let count = r.count()?;
        let mut indexes = Vec::with_capacity(count);
        let mut last = 0u32;
        for _ in 0..count {
            last = last
                .checked_add(r.varint_u32()?)
                .ok_or_else(|| corrupt("an edge index overflows"))?;
            indexes.push(last);
        }
        r.finish("reverse edges")?;
        let base = self.edges_base()?;
        indexes
            .into_iter()
            .map(|index| self.edge_at(base, index))
            .collect()
    }

    /// The postings record of `term` (its partitions), by range.
    pub fn postings(&self, term: &str) -> Result<Option<Vec<u8>>> {
        self.keyed(section::POSTINGS, term)
    }

    /// Where the postings record of `term` is in the postings section: `(offset,
    /// length)`, found by range without reading it.
    pub fn postings_location(&self, term: &str) -> Result<Option<(u64, u64)>> {
        let range = self.header.require(section::POSTINGS)?;
        let read = |offset: u64, len: u64| self.range(section::POSTINGS, offset, len);
        keyed::locate(&read, range.len, term)
    }

    /// The local ids of the atoms holding paragraph `hash`, from the paragraph index;
    /// `None` for a segment of a revision without one.
    pub fn paragraph_holders(&self, hash: &[u8; 16]) -> Result<Option<Vec<u32>>> {
        if self.header.get(section::PARAGRAPH_INDEX).is_none() {
            return Ok(None);
        }
        let Some(record) = self.keyed(section::PARAGRAPH_INDEX, &kiwi_core::ids::hex(hash))? else {
            return Ok(Some(Vec::new()));
        };
        let mut r = Reader::new(&record);
        let count = r.count()?;
        let mut out = Vec::with_capacity(count);
        let mut last = 0u32;
        for _ in 0..count {
            last = last
                .checked_add(r.varint_u32()?)
                .ok_or_else(|| corrupt("a paragraph index overflows"))?;
            out.push(last);
        }
        r.finish("paragraph holders")?;
        Ok(Some(out))
    }

    /// The glossary definitions of the atoms `first..first + count`, as
    /// `(local atom, term, aliases)`, by range.
    pub fn glossary(&self, first: u32, count: u32) -> Result<Vec<(u32, String, Vec<String>)>> {
        let kind = section::GLOSSARY;
        let entries = self.count(kind, 0)?;
        let end = first
            .checked_add(count)
            .ok_or_else(|| corrupt("a glossary range overflows"))?;
        let atom_of = |index: u32| -> Result<u32> { u32_at(&self.record(kind, 0, index)?, 0) };
        // Entries are sorted by atom: find the first at or after `first`.
        let (mut lo, mut hi) = (0u32, entries);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if atom_of(mid)? < first {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let mut out = Vec::new();
        for index in lo..entries {
            let record = self.record(kind, 0, index)?;
            let mut r = Reader::new(&record);
            let atom = r.u32()?;
            if atom >= end {
                break;
            }
            out.push((atom, r.string()?, r.strings()?));
        }
        Ok(out)
    }

    /// The stored vector of atom `local`, whose class index in the segment is `class`,
    /// by range.
    pub fn vector(&self, local: u32, class: u32) -> Result<Option<Quantized>> {
        let kind = section::VECTORS;
        if self.u32_in(kind, 0)? as usize != vectors::DIMS {
            return Err(corrupt("vectors of another dimension"));
        }
        let classes = u64::from(self.u32_in(kind, 4)?);
        let table = self.range(kind, 8, 12 * classes)?;
        let mut entry = None;
        for i in 0..classes as usize {
            if u32_at(&table, i * 12)? == class {
                entry = Some((u32_at(&table, i * 12 + 4)?, u32_at(&table, i * 12 + 8)?));
                break;
            }
        }
        let Some((first, count)) = entry else {
            return Ok(None);
        };
        let total = u64::from(self.u32_in(kind, 8 + 12 * classes)?);
        let atoms_base = 12 + 12 * classes;
        let end = first
            .checked_add(count)
            .filter(|end| u64::from(*end) <= total)
            .ok_or_else(|| corrupt("vector classes are out of range"))?;
        let (mut lo, mut hi) = (first, end);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let atom = self.u32_in(kind, atoms_base + 4 * u64::from(mid))?;
            match atom.cmp(&local) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    let i = u64::from(mid);
                    let (cb, dims) = (vectors::CODE_BYTES as u64, vectors::DIMS as u64);
                    let codes = atoms_base + 4 * total;
                    let values = codes + cb * total;
                    let scales = values + dims * total;
                    let code = self.range(kind, codes + cb * i, cb)?;
                    let vals = self.range(kind, values + dims * i, dims)?;
                    let scale = self.range(kind, scales + 4 * i, 4)?;
                    let mut out = Quantized {
                        code: [0; vectors::CODE_BYTES],
                        values: [0; vectors::DIMS],
                        scale: f32::from_bits(u32_at(&scale, 0)?),
                    };
                    out.code.copy_from_slice(&code);
                    for (slot, byte) in out.values.iter_mut().zip(vals.iter()) {
                        *slot = *byte as i8;
                    }
                    return Ok(Some(out));
                }
            }
        }
        Ok(None)
    }

    /// Document `index` with everything its index derives from, read by range: a
    /// document can be indexed again (new vectors) without its source or a compile.
    pub fn stored_doc(&self, index: u32) -> Result<StoredDoc> {
        let row = self.doc(index)?;
        let classes = self.classes()?;
        let end = row
            .first_atom
            .checked_add(row.atom_count)
            .ok_or_else(|| corrupt("a document's atoms overflow"))?;
        let mut atoms = Vec::new();
        let mut chains = Vec::new();
        let mut bodies = Vec::new();
        let mut vectors = Vec::new();
        for local in row.first_atom..end {
            let atom = self.atom(local)?;
            let chain = classes
                .get(atom.class as usize)
                .ok_or_else(|| corrupt("an atom names a missing class"))?
                .1
                .clone();
            chains.push(chain);
            bodies.push(self.body(local)?);
            vectors.push(self.vector(local, atom.class)?);
            atoms.push(atom);
        }
        let edges = self
            .edges(row.first_edge, row.edge_count)?
            .into_iter()
            .map(|stored| relative_edge(stored, row.first_atom, row.atom_count))
            .collect::<Result<_>>()?;
        let glossary = self
            .glossary(row.first_atom, row.atom_count)?
            .into_iter()
            .map(|(atom, term, aliases)| {
                Ok(GlossaryDef {
                    term,
                    aliases,
                    atom: relative(atom, row.first_atom, row.atom_count)?,
                })
            })
            .collect::<Result<_>>()?;
        Ok(StoredDoc {
            row,
            atoms,
            chains,
            bodies,
            edges,
            glossary,
            vectors,
        })
    }

    /// Decodes every document back into its indexed form (for a merge), from the
    /// stored index sections.
    pub fn decode_all(&self) -> Result<Vec<IndexedDoc>> {
        let classes = self.classes()?;
        let docs = self.docs()?;
        let atoms = fmt::decode_table(self.section(section::ATOMS)?, AtomRow::decode)?;
        let bodies = Bodies::parse(self.section(section::BODIES)?)?.all()?;
        if bodies.len() != atoms.len() {
            return Err(corrupt("bodies and atoms disagree"));
        }
        let n = atoms.len();
        let lengths_bytes = self.section(section::FIELD_LENGTHS)?;
        if lengths_bytes.len() != mul(mul(n, FIELDS)?, 4)? {
            return Err(corrupt("field lengths and atoms disagree"));
        }
        let mut terms: Vec<Vec<(String, u8, u32)>> = vec![Vec::new(); n];
        let postings = KeyedTable::parse(self.section(section::POSTINGS)?)?;
        for (term, record) in postings.entries()? {
            let heads = postings_directory(record, self.revision, record.len() as u64)?
                .ok_or_else(|| corrupt("a postings record is truncated"))?;
            for head in heads {
                let start = usize::try_from(head.offset).map_err(|_| corrupt("a postings offset"))?;
                let end = start + usize::try_from(head.bytes).map_err(|_| corrupt("a postings length"))?;
                let pairs = record
                    .get(start..end)
                    .ok_or_else(|| corrupt("a postings partition"))?;
                postings_pairs(pairs, head.len, |atom, tf| {
                    terms
                        .get_mut(atom as usize)
                        .ok_or_else(|| corrupt("a posting names a missing atom"))?
                        .push((term.clone(), head.field, tf));
                    Ok(())
                })?;
            }
        }
        for list in &mut terms {
            list.sort();
        }
        let mut vectors: Vec<Option<Quantized>> = vec![None; n];
        for (_, atom, vector) in vectors::decode(self.section(section::VECTORS)?)? {
            *vectors
                .get_mut(atom as usize)
                .ok_or_else(|| corrupt("a vector names a missing atom"))? = Some(vector);
        }
        let mut trigrams: Vec<Vec<u32>> = vec![Vec::new(); n];
        {
            let bytes = self.section(section::TRIGRAMS)?;
            let mut r = Reader::new(bytes);
            let count = r.u32()? as usize;
            let grams = r.take(mul(count, 4)?)?;
            let offsets = r.take(mul(count.checked_add(1).ok_or_else(|| corrupt("trigrams"))?, 4)?)?;
            let data = &bytes[r.position()..];
            for i in 0..count {
                let gram = u32_at(grams, i * 4)?;
                let (start, end) = (
                    u32_at(offsets, i * 4)? as usize,
                    u32_at(offsets, i * 4 + 4)? as usize,
                );
                let mut list = Reader::new(
                    data.get(start..end)
                        .ok_or_else(|| corrupt("a trigram list is out of range"))?,
                );
                let mut atom = 0u32;
                while !list.is_done() {
                    atom = atom
                        .checked_add(list.varint_u32()?)
                        .ok_or_else(|| corrupt("a trigram list overflows"))?;
                    trigrams
                        .get_mut(atom as usize)
                        .ok_or_else(|| corrupt("a trigram names a missing atom"))?
                        .push(gram);
                }
            }
        }
        let mut paragraphs: Vec<Vec<[u8; 16]>> = Vec::with_capacity(n);
        {
            let bytes = self.section(section::PARAGRAPHS)?;
            let mut r = Reader::new(bytes);
            if r.u32()? as usize != n {
                return Err(corrupt("paragraphs and atoms disagree"));
            }
            let offsets = r.take(mul(n + 1, 4)?)?;
            let data = &bytes[r.position()..];
            for i in 0..n {
                let (start, end) = (
                    u32_at(offsets, i * 4)? as usize,
                    u32_at(offsets, i * 4 + 4)? as usize,
                );
                let slice = data
                    .get(mul(start, 16)?..mul(end, 16)?)
                    .ok_or_else(|| corrupt("paragraph hashes are out of range"))?;
                paragraphs.push(slice.as_chunks::<16>().0.to_vec());
            }
        }
        let mut out = Vec::with_capacity(docs.len());
        for row in docs {
            let (first, count) = (row.first_atom as usize, row.atom_count as usize);
            let end = first
                .checked_add(count)
                .ok_or_else(|| corrupt("a document overflows"))?;
            let mut doc_atoms = Vec::with_capacity(count.min(n));
            for local in first..end {
                let atom = atoms
                    .get(local)
                    .ok_or_else(|| corrupt("a document's atoms are out of range"))?;
                let chain = classes
                    .get(atom.class as usize)
                    .ok_or_else(|| corrupt("an atom names a missing class"))?
                    .1
                    .clone();
                let mut lengths = [0u32; FIELDS];
                for (f, slot) in lengths.iter_mut().enumerate() {
                    *slot = u32_at(lengths_bytes, (local * FIELDS + f) * 4)?;
                }
                let parent = if atom.parent == NO_ATOM {
                    None
                } else {
                    let parent = relative(atom.parent, row.first_atom, row.atom_count)?;
                    if parent as usize >= local - first {
                        return Err(corrupt("a parent after its child"));
                    }
                    Some(parent)
                };
                doc_atoms.push(IndexedAtom {
                    id: atom.id.clone(),
                    anchor: atom.anchor.clone(),
                    parent,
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
                .map(|stored| relative_edge(stored, row.first_atom, row.atom_count))
                .collect::<Result<_>>()?;
            let glossary = self
                .glossary(row.first_atom, row.atom_count)?
                .into_iter()
                .map(|(atom, term, aliases)| {
                    Ok(GlossaryDef {
                        term,
                        aliases,
                        atom: relative(atom, row.first_atom, row.atom_count)?,
                    })
                })
                .collect::<Result<_>>()?;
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

/// A local atom id as an index within a document of `count` atoms from `first`.
fn relative(local: u32, first: u32, count: u32) -> Result<u32> {
    local
        .checked_sub(first)
        .filter(|i| *i < count)
        .ok_or_else(|| corrupt("an atom lies outside its document"))
}

fn relative_edge(stored: StoredEdge, first: u32, count: u32) -> Result<SymEdge> {
    Ok(SymEdge {
        from: relative(stored.from, first, count)?,
        ..stored.edge
    })
}

/// The live document frequency of one postings partition: its postings minus those of
/// tombstoned atoms. A partition stores its length, so a segment without tombstones
/// answers at once; otherwise the walk is bounded by the partition's length (and a
/// merge bounds the dead share of a snapshot).
pub fn live_df(
    partition_len: u32,
    atoms: impl Iterator<Item = u32>,
    dead: &dyn Fn(u32) -> bool,
    any_dead: bool,
) -> u32 {
    if !any_dead {
        return partition_len;
    }
    atoms.filter(|atom| !dead(*atom)).count() as u32
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use kiwi_core::model::{Meta, Tokens, key_kind};

    use super::*;
    use crate::analyzer::Analyzer;

    /// Partitions as `(class, field, pairs)`.
    type Parts = Vec<(u32, u8, Vec<(u32, u32)>)>;

    fn pairs_bytes(pairs: &[(u32, u32)]) -> Vec<u8> {
        let mut w = kiwi_core::codec::Writer::new();
        let mut last = 0;
        for (atom, tf) in pairs {
            w.varint(u64::from(atom - last));
            w.varint(u64::from(*tf));
            last = *atom;
        }
        w.into_bytes()
    }

    fn decoded(record: &[u8], revision: u32) -> Parts {
        postings_directory(record, revision, record.len() as u64)
            .unwrap()
            .unwrap()
            .into_iter()
            .map(|head| {
                let start = head.offset as usize;
                let mut pairs = Vec::new();
                postings_pairs(&record[start..start + head.bytes as usize], head.len, |a, tf| {
                    pairs.push((a, tf));
                    Ok(())
                })
                .unwrap();
                (head.class, head.field, pairs)
            })
            .collect()
    }

    #[test]
    fn both_postings_revisions_read_the_same_partitions() {
        let parts: Parts = vec![
            (0, 0, vec![(1, 2), (5, 1), (300, 4)]),
            (0, 3, vec![(2, 1)]),
            (7, 1, vec![(9, 9), (10, 1)]),
        ];
        // Revision 2: each partition's head, then its pairs.
        let mut v2 = kiwi_core::codec::Writer::new();
        v2.varint(parts.len() as u64);
        for (class, field, pairs) in &parts {
            let bytes = pairs_bytes(pairs);
            v2.varint(u64::from(*class));
            v2.u8(*field);
            v2.varint(pairs.len() as u64);
            v2.bytes(&bytes);
        }
        // Revision 3: the directory, then every partition's pairs.
        let mut v3 = kiwi_core::codec::Writer::new();
        v3.varint(parts.len() as u64);
        for (class, field, pairs) in &parts {
            v3.varint(u64::from(*class));
            v3.u8(*field);
            v3.varint(pairs.len() as u64);
            v3.varint(pairs_bytes(pairs).len() as u64);
        }
        for (_, _, pairs) in &parts {
            v3.raw(&pairs_bytes(pairs));
        }
        let (v2, v3) = (v2.into_bytes(), v3.into_bytes());
        assert_eq!(decoded(&v2, 2), parts);
        assert_eq!(decoded(&v3, 3), parts);
        // The revision-3 directory reads from a prefix; revision 2 needs the record.
        let directory = 1 + parts.len() * 4;
        assert!(
            postings_directory(&v3[..directory], 3, v3.len() as u64)
                .unwrap()
                .is_some()
        );
        assert!(
            postings_directory(&v2[..directory], 2, v2.len() as u64)
                .unwrap()
                .is_none()
        );
        assert!(
            postings_directory(&v3[..2], 3, v3.len() as u64)
                .unwrap()
                .is_none()
        );
    }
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

    /// A range source that counts what it reads.
    struct Counting<'a>(&'a [u8], std::cell::Cell<u64>);

    impl<'a> RangeSource<'a> for &Counting<'a> {
        fn read(&self, offset: u64, len: u64) -> Result<Cow<'a, [u8]>> {
            self.1.set(self.1.get() + len);
            self.0.read(offset, len)
        }
    }

    #[test]
    fn lookups_read_a_few_ranges_not_whole_sections() {
        let mut a = Analyzer::new();
        let docs: Vec<IndexedDoc> = (0..400)
            .map(|i| {
                let path = format!("docs/d{i:04}");
                let edges = vec![SymEdge {
                    from: 0,
                    kind: EdgeKind::Mentions,
                    mode: ResolveMode::Link,
                    key: format!("docs/d{:04}", (i + 1) % 400),
                    target: String::new(),
                }];
                doc(
                    &path,
                    vec![atom(&mut a, &path, None, "internal", "Some body text.")],
                    edges,
                )
            })
            .collect();
        let bytes = build_segment(&docs, "r1").unwrap();
        let counting = Counting(&bytes, std::cell::Cell::new(0));
        let reader = SegmentReader::open(&counting, bytes.len() as u64).unwrap();
        let keys_len = reader.header().require(section::KEYS).unwrap().len;
        counting.1.set(0);
        assert_eq!(reader.lookup("docs/d0123").unwrap().len(), 1);
        let read = counting.1.get();
        assert!(read * 5 < keys_len, "a lookup read {read} of {keys_len} bytes");
        counting.1.set(0);
        assert_eq!(reader.incoming("docs/d0123").unwrap().len(), 1);
        assert_eq!(reader.glossary(5, 1).unwrap().len(), 1);
        assert!(reader.lookup("nothing").unwrap().is_empty());
        let stored = reader.stored_doc(7).unwrap();
        assert_eq!(stored.row.path, "docs/d0007");
        assert_eq!(stored.bodies, vec!["Some body text.".to_owned()]);
        assert!(counting.1.get() < bytes.len() as u64 / 10);
    }

    #[test]
    fn live_document_frequency_skips_the_dead_and_is_free_without_them() {
        let dead = |atom: u32| atom.is_multiple_of(2);
        assert_eq!(live_df(4, [0, 1, 2, 3].into_iter(), &dead, true), 2);
        assert_eq!(live_df(4, std::iter::empty(), &dead, false), 4);
    }
}
