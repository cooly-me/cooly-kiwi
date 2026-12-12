//! The segment format: a [container](crate::container) of sections, each with its
//! offset in the header so it can be read by range.
//!
//! A segment holds whole documents, sorted by path, and their atoms in document order;
//! an atom's *local id* is its position in the segment. This module defines the
//! section kinds and the tables every reader needs (documents, atoms, classes, bodies);
//! the index sections (postings, vectors, trigrams, paragraph hashes, keys, edges,
//! glossary) are encoded by `kiwi-index`, whose module docs give their layouts.
//!
//! | Kind | Section | Layout |
//! | --- | --- | --- |
//! | 1 | meta | compile revision, counts |
//! | 2 | classes | the classes of the segment's atoms, sorted by id, with their chains |
//! | 3 | docs | record table of [`DocRow`], by path |
//! | 4 | atoms | record table of [`AtomRow`], by local id |
//! | 5 | bodies | L2 text in `lz4` blocks, see [`encode_bodies`] |
//! | 6 | field lengths | `atoms × 4 × u32`: title, breadcrumb, abstract, body |
//! | 7 | postings | BM25F postings by term, partitioned by class and field |
//! | 8 | vectors | binary and int8 vectors laid out by class |
//! | 9 | trigrams | literal-search trigrams to atoms |
//! | 10 | paragraphs | paragraph hashes per atom |
//! | 11 | keys | a keyed table from folded key to atoms with their kinds |
//! | 12 | edges | symbolic outgoing edges by source atom |
//! | 13 | reverse edges | a keyed table from target key to the edges that name it |
//! | 14 | glossary | the glossary definitions by atom |
//! | 15 | paragraph index | a keyed table from paragraph hash to the atoms holding it (revision 3) |

use crate::codec::{Reader, RecordTable, Writer};
use crate::error::{KiwiError, Result};
use crate::ids::{ClassId, decode_chain, encode_chain};
use crate::model::{AccessDecl, Meta, Tokens};

/// The revision of the segment format (how segments are read). Revision 2 replaced the
/// FST tables of revision 1, which never shipped, with keyed tables read by range.
/// Revision 3 puts a postings record's partition directory ahead of its pairs, so a
/// reader reads the directory alone and then only the partitions it wants, and adds the
/// paragraph index. A reader also reads the revision before its own.
pub const SEGMENT_REVISION: u32 = 3;

/// The oldest segment revision this engine reads.
pub const SEGMENT_REVISION_READ: u32 = SEGMENT_REVISION - 1;

/// Sentinel for "no atom" in `u32` fields (no parent).
pub const NO_ATOM: u32 = u32::MAX;

/// Section kinds of a segment.
pub mod section {
    /// Compile revision and counts.
    pub const META: u32 = 1;
    /// The class table.
    pub const CLASSES: u32 = 2;
    /// The document table.
    pub const DOCS: u32 = 3;
    /// The atom table.
    pub const ATOMS: u32 = 4;
    /// L2 bodies.
    pub const BODIES: u32 = 5;
    /// Field lengths per atom.
    pub const FIELD_LENGTHS: u32 = 6;
    /// BM25F postings.
    pub const POSTINGS: u32 = 7;
    /// Dense vectors.
    pub const VECTORS: u32 = 8;
    /// The trigram index.
    pub const TRIGRAMS: u32 = 9;
    /// Paragraph hashes.
    pub const PARAGRAPHS: u32 = 10;
    /// The key dictionary.
    pub const KEYS: u32 = 11;
    /// Outgoing symbolic edges.
    pub const EDGES: u32 = 12;
    /// Edges by target key.
    pub const REVERSE_EDGES: u32 = 13;
    /// Glossary definitions.
    pub const GLOSSARY: u32 = 14;
    /// Paragraph hashes to the atoms holding them (revision 3).
    pub const PARAGRAPH_INDEX: u32 = 15;
}

/// The BM25F fields, in their stored order.
pub const FIELDS: usize = 4;
/// Field index of the atom title.
pub const FIELD_TITLE: u8 = 0;
/// Field index of the breadcrumb (L0).
pub const FIELD_BREADCRUMB: u8 = 1;
/// Field index of the abstract (L1).
pub const FIELD_ABSTRACT: u8 = 2;
/// Field index of the body (plain text of L2).
pub const FIELD_BODY: u8 = 3;

/// The meta section.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SegmentMeta {
    /// The compile revision the documents were compiled with.
    pub compile_revision: String,
    /// Number of documents.
    pub docs: u32,
    /// Number of atoms.
    pub atoms: u32,
}

impl SegmentMeta {
    /// Encodes the section.
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::new();
        w.str(&self.compile_revision);
        w.u32(self.docs);
        w.u32(self.atoms);
        w.into_bytes()
    }

    /// Decodes the section.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let meta = Self {
            compile_revision: r.string()?,
            docs: r.u32()?,
            atoms: r.u32()?,
        };
        r.finish("segment meta")?;
        Ok(meta)
    }
}

/// Encodes a class table: `(id, chain)` pairs sorted by id.
pub fn encode_classes(classes: &[(ClassId, Vec<AccessDecl>)]) -> Vec<u8> {
    let mut w = Writer::new();
    w.u32(classes.len() as u32);
    for (id, chain) in classes {
        w.raw(&id.0);
        encode_chain(&mut w, chain);
    }
    w.into_bytes()
}

/// Decodes a class table, checking that it is sorted by id and that each id is the
/// hash of its chain.
pub fn decode_classes(bytes: &[u8]) -> Result<Vec<(ClassId, Vec<AccessDecl>)>> {
    let mut r = Reader::new(bytes);
    let count = r.u32()? as usize;
    let mut out: Vec<(ClassId, Vec<AccessDecl>)> = Vec::with_capacity(count.min(r.remaining()));
    for _ in 0..count {
        let id = ClassId(r.array()?);
        let chain = decode_chain(&mut r)?;
        if ClassId::of_chain(&chain) != id {
            return Err(KiwiError::Corrupt(format!("class {id} does not match its chain")));
        }
        if out.last().is_some_and(|(last, _)| *last >= id) {
            return Err(KiwiError::Corrupt("classes are not sorted".into()));
        }
        out.push((id, chain));
    }
    r.finish("class table")?;
    Ok(out)
}

/// One document of a segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocRow {
    /// Path relative to the corpus root, without `.md`.
    pub path: String,
    /// The frontmatter `id`.
    pub doc_id: Option<String>,
    /// The document title.
    pub title: String,
    /// Frontmatter metadata.
    pub meta: Meta,
    /// BLAKE3 of the file bytes.
    pub file_hash: [u8; 32],
    /// The host's id of the file's blob (a Git blob id, or a content hash).
    pub blob: String,
    /// The compile key the document was compiled under.
    pub compile_key: String,
    /// Local id of the document's first atom (its root).
    pub first_atom: u32,
    /// Number of atoms.
    pub atom_count: u32,
    /// Index of the document's first edge in the edge section.
    pub first_edge: u32,
    /// Number of edges.
    pub edge_count: u32,
}

impl DocRow {
    /// Encodes the row.
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::new();
        w.str(&self.path);
        w.opt_str(self.doc_id.as_deref());
        w.str(&self.title);
        self.meta.encode(&mut w);
        w.raw(&self.file_hash);
        w.str(&self.blob);
        w.str(&self.compile_key);
        for value in [self.first_atom, self.atom_count, self.first_edge, self.edge_count] {
            w.u32(value);
        }
        w.into_bytes()
    }

    /// Decodes a row.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let row = Self {
            path: r.string()?,
            doc_id: r.opt_string()?,
            title: r.string()?,
            meta: Meta::decode(&mut r)?,
            file_hash: r.array()?,
            blob: r.string()?,
            compile_key: r.string()?,
            first_atom: r.u32()?,
            atom_count: r.u32()?,
            first_edge: r.u32()?,
            edge_count: r.u32()?,
        };
        r.finish("document row")?;
        Ok(row)
    }
}

/// One atom of a segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AtomRow {
    /// Stable id `path#anchor`; the document root is the bare `path`.
    pub id: String,
    /// The anchor part of the id (empty for the root).
    pub anchor: String,
    /// The local index of its document.
    pub doc: u32,
    /// The local id of its parent atom, or [`NO_ATOM`] for a root.
    pub parent: u32,
    /// Depth in the document tree (0 for the root).
    pub depth: u8,
    /// BLAKE3 of the atom's content and access chain.
    pub hash: [u8; 32],
    /// The heading text.
    pub title: String,
    /// L0: the title with its breadcrumb.
    pub l0: String,
    /// L1: the abstract.
    pub l1: String,
    /// Token counts.
    pub tokens: Tokens,
    /// The index of its class in the segment's class table.
    pub class: u32,
    /// Other ids that name this atom (sections merged into it).
    pub aliases: Vec<String>,
    /// 1-based line of the heading in the source.
    pub line: u32,
}

impl AtomRow {
    /// Encodes the row.
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::new();
        w.str(&self.id);
        w.str(&self.anchor);
        w.u32(self.doc);
        w.u32(self.parent);
        w.u8(self.depth);
        w.raw(&self.hash);
        w.str(&self.title);
        w.str(&self.l0);
        w.str(&self.l1);
        self.tokens.encode(&mut w);
        w.u32(self.class);
        w.strs(&self.aliases);
        w.u32(self.line);
        w.into_bytes()
    }

    /// Decodes a row.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let row = Self {
            id: r.string()?,
            anchor: r.string()?,
            doc: r.u32()?,
            parent: r.u32()?,
            depth: r.u8()?,
            hash: r.array()?,
            title: r.string()?,
            l0: r.string()?,
            l1: r.string()?,
            tokens: Tokens::decode(&mut r)?,
            class: r.u32()?,
            aliases: r.strings()?,
            line: r.u32()?,
        };
        r.finish("atom row")?;
        Ok(row)
    }
}

/// Decodes every row of a record table with `decode`.
pub fn decode_table<T>(bytes: &[u8], decode: impl Fn(&[u8]) -> Result<T>) -> Result<Vec<T>> {
    let table = RecordTable::parse(bytes)?;
    (0..table.len()).map(|i| table.get(i).and_then(&decode)).collect()
}

/// Bodies are packed into blocks of about this many raw bytes; a block holds whole
/// bodies, so one body is one block read and one decompression.
pub const BODY_BLOCK_BYTES: usize = 32 * 1024;

/// Encodes L2 bodies, by local atom id, into `lz4` blocks.
///
/// ```text
/// atoms      u32
/// blocks     u32
/// per atom   (block u32, start u32, len u32)        12 bytes at 8 + 12·i
/// per block  (offset u64, compressed u32, raw u32)  16 bytes after the atom entries
/// data       the compressed blocks; offsets are relative to the data
/// ```
pub fn encode_bodies<S: AsRef<str>>(bodies: &[S]) -> Vec<u8> {
    let mut entries: Vec<(u32, u32, u32)> = Vec::with_capacity(bodies.len());
    let mut blocks: Vec<(u64, u32, u32)> = Vec::new();
    let mut data: Vec<u8> = Vec::new();
    let mut raw: Vec<u8> = Vec::new();
    let flush = |raw: &mut Vec<u8>, blocks: &mut Vec<(u64, u32, u32)>, data: &mut Vec<u8>| {
        if raw.is_empty() {
            return;
        }
        let compressed = lz4_flex::block::compress(raw);
        blocks.push((data.len() as u64, compressed.len() as u32, raw.len() as u32));
        data.extend_from_slice(&compressed);
        raw.clear();
    };
    for body in bodies {
        let body = body.as_ref().as_bytes();
        if !raw.is_empty() && raw.len() + body.len() > BODY_BLOCK_BYTES {
            flush(&mut raw, &mut blocks, &mut data);
        }
        entries.push((blocks.len() as u32, raw.len() as u32, body.len() as u32));
        raw.extend_from_slice(body);
    }
    flush(&mut raw, &mut blocks, &mut data);
    let mut w = Writer::with_capacity(8 + 12 * entries.len() + 16 * blocks.len() + data.len());
    w.u32(entries.len() as u32);
    w.u32(blocks.len() as u32);
    for (block, start, len) in &entries {
        w.u32(*block);
        w.u32(*start);
        w.u32(*len);
    }
    for (offset, compressed, raw) in &blocks {
        w.u64(*offset);
        w.u32(*compressed);
        w.u32(*raw);
    }
    w.raw(&data);
    w.into_bytes()
}

/// Reads bodies from a whole bodies section.
#[derive(Debug, Clone, Copy)]
pub struct Bodies<'a> {
    atoms: usize,
    blocks: usize,
    bytes: &'a [u8],
}

impl<'a> Bodies<'a> {
    /// Parses the section header.
    pub fn parse(bytes: &'a [u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let atoms = r.u32()? as usize;
        let blocks = r.u32()? as usize;
        let header = 8usize
            .checked_add(
                atoms
                    .checked_mul(12)
                    .ok_or_else(|| KiwiError::Corrupt("bodies".into()))?,
            )
            .and_then(|n| n.checked_add(blocks.checked_mul(16)?))
            .ok_or_else(|| KiwiError::Corrupt("bodies".into()))?;
        if header > bytes.len() {
            return Err(KiwiError::Corrupt("the bodies header is truncated".into()));
        }
        Ok(Self { atoms, blocks, bytes })
    }

    /// Number of bodies.
    pub fn len(&self) -> usize {
        self.atoms
    }

    /// Whether there are none.
    pub fn is_empty(&self) -> bool {
        self.atoms == 0
    }

    fn data_start(&self) -> usize {
        8 + 12 * self.atoms + 16 * self.blocks
    }

    /// The `(block, start, len)` entry of atom `index`.
    pub fn entry(&self, index: usize) -> Result<(usize, usize, usize)> {
        if index >= self.atoms {
            return Err(KiwiError::Corrupt(format!("body {index} of {}", self.atoms)));
        }
        let mut r = Reader::new(&self.bytes[8 + 12 * index..]);
        Ok((r.u32()? as usize, r.u32()? as usize, r.u32()? as usize))
    }

    /// The decompressed block `index`.
    pub fn block(&self, index: usize) -> Result<Vec<u8>> {
        if index >= self.blocks {
            return Err(KiwiError::Corrupt(format!("block {index} of {}", self.blocks)));
        }
        let mut r = Reader::new(&self.bytes[8 + 12 * self.atoms + 16 * index..]);
        let (offset, compressed, raw) = (r.u64()?, u64::from(r.u32()?), r.u32()?);
        let out_of_range = || KiwiError::Corrupt("a body block is out of range".into());
        let start = (self.data_start() as u64)
            .checked_add(offset)
            .ok_or_else(out_of_range)?;
        let end = start.checked_add(compressed).ok_or_else(out_of_range)?;
        let data = self
            .bytes
            .get(
                usize::try_from(start).map_err(|_| out_of_range())?
                    ..usize::try_from(end).map_err(|_| out_of_range())?,
            )
            .ok_or_else(out_of_range)?;
        decompress_block(data, raw as usize)
    }

    /// The body of atom `index`.
    pub fn body(&self, index: usize) -> Result<String> {
        let (block, start, len) = self.entry(index)?;
        let raw = self.block(block)?;
        slice_body(&raw, start, len)
    }

    /// Every body, decompressing each block once.
    pub fn all(&self) -> Result<Vec<String>> {
        let mut out = Vec::with_capacity(self.atoms);
        let mut cached: Option<(usize, Vec<u8>)> = None;
        for index in 0..self.atoms {
            let (block, start, len) = self.entry(index)?;
            if cached.as_ref().is_none_or(|(b, _)| *b != block) {
                cached = Some((block, self.block(block)?));
            }
            let raw = cached.as_ref().map(|(_, raw)| raw.as_slice()).unwrap_or_default();
            out.push(slice_body(raw, start, len)?);
        }
        Ok(out)
    }
}

/// Decompresses one body block of `raw` bytes.
///
/// `lz4` expands at most 255 times, so a block claiming more is corrupt and never
/// allocated.
pub fn decompress_block(data: &[u8], raw: usize) -> Result<Vec<u8>> {
    if raw as u64 > (data.len() as u64).saturating_mul(255).saturating_add(16) {
        return Err(KiwiError::Corrupt(
            "a body block claims more than lz4 can expand to".into(),
        ));
    }
    lz4_flex::block::decompress(data, raw).map_err(|e| KiwiError::Corrupt(format!("a body block: {e}")))
}

/// One body out of a decompressed block.
pub fn slice_body(block: &[u8], start: usize, len: usize) -> Result<String> {
    let bytes = block
        .get(
            start
                ..start
                    .checked_add(len)
                    .ok_or_else(|| KiwiError::Corrupt("a body overflows".into()))?,
        )
        .ok_or_else(|| KiwiError::Corrupt("a body is out of its block".into()))?;
    String::from_utf8(bytes.to_vec()).map_err(|_| KiwiError::Corrupt("a body is not UTF-8".into()))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn bodies_round_trip_across_blocks() {
        let big = "x".repeat(BODY_BLOCK_BYTES + 10);
        let bodies = vec![
            "alpha".to_owned(),
            String::new(),
            big.clone(),
            "omega é".to_owned(),
        ];
        let bytes = encode_bodies(&bodies);
        let reader = Bodies::parse(&bytes).unwrap();
        assert_eq!(reader.len(), 4);
        assert_eq!(reader.body(2).unwrap(), big);
        assert_eq!(reader.body(3).unwrap(), "omega é");
        assert_eq!(reader.all().unwrap(), bodies);
        assert!(reader.body(4).is_err());
        assert_eq!(encode_bodies(&bodies), bytes, "the encoding is canonical");
    }

    #[test]
    fn rows_round_trip() {
        let doc = DocRow {
            path: "a/b".into(),
            doc_id: Some("ADR-1".into()),
            title: "T".into(),
            meta: Meta::default(),
            file_hash: [7; 32],
            blob: "abc".into(),
            compile_key: "k".into(),
            first_atom: 3,
            atom_count: 2,
            first_edge: 0,
            edge_count: 5,
        };
        assert_eq!(DocRow::decode(&doc.encode()).unwrap(), doc);
        let atom = AtomRow {
            id: "a/b#c".into(),
            anchor: "c".into(),
            doc: 0,
            parent: 3,
            depth: 1,
            hash: [1; 32],
            title: "C".into(),
            l0: "T › C".into(),
            l1: "One.".into(),
            tokens: Tokens {
                l0: 3,
                l1: 2,
                l2: 9,
                id: 4,
            },
            class: 0,
            aliases: vec!["a/b#d".into()],
            line: 7,
        };
        assert_eq!(AtomRow::decode(&atom.encode()).unwrap(), atom);
        let chain = vec![AccessDecl::new("internal", Vec::new())];
        let classes = vec![(ClassId::of_chain(&chain), chain)];
        assert_eq!(decode_classes(&encode_classes(&classes)).unwrap(), classes);
    }
}
