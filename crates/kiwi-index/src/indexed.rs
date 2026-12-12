//! An indexed document: everything a segment stores about one document, in a form
//! independent of the segment that holds it.
//!
//! A segment is a function of its indexed documents (sorted by path), and decoding a
//! segment gives them back exactly, so merging segments re-encodes the same documents
//! and a merged segment holding every document is byte-identical to a fresh build.

use std::collections::BTreeMap;

use kiwi_core::ClassId;
use kiwi_core::codec::Writer;
use kiwi_core::markdown;
use kiwi_core::model::{AccessDecl, GlossaryDef, Meta, SymEdge, Tokens};
use kiwi_core::segment::FIELDS;
use kiwi_core::text;

use crate::analyzer::{Analyzer, is_vietnamese};
use crate::vectors::Quantized;

/// One document, ready to be written into a segment.
#[derive(Debug, Clone, PartialEq)]
pub struct IndexedDoc {
    /// Path without `.md`.
    pub path: String,
    /// The frontmatter `id`.
    pub doc_id: Option<String>,
    /// The title.
    pub title: String,
    /// Metadata.
    pub meta: Meta,
    /// BLAKE3 of the file bytes.
    pub file_hash: [u8; 32],
    /// The host's blob id.
    pub blob: String,
    /// The compile key.
    pub compile_key: String,
    /// Atoms in document order.
    pub atoms: Vec<IndexedAtom>,
    /// Outgoing edges (`from` is an atom index in the document), sorted.
    pub edges: Vec<SymEdge>,
    /// Glossary definitions (`atom` is an index in the document), in atom order.
    pub glossary: Vec<GlossaryDef>,
}

/// One atom of an indexed document.
#[derive(Debug, Clone, PartialEq)]
pub struct IndexedAtom {
    /// Atom id.
    pub id: String,
    /// Anchor (empty for the root).
    pub anchor: String,
    /// Parent index within the document.
    pub parent: Option<u32>,
    /// Depth.
    pub depth: u8,
    /// Content hash.
    pub hash: [u8; 32],
    /// Heading text.
    pub title: String,
    /// L0.
    pub l0: String,
    /// L1.
    pub l1: String,
    /// Token counts.
    pub tokens: Tokens,
    /// Access chain.
    pub chain: Vec<AccessDecl>,
    /// Ids of sections merged into it.
    pub aliases: Vec<String>,
    /// Heading line.
    pub line: u32,
    /// L2 Markdown.
    pub body: String,
    /// Analysed terms: `(term, field, frequency)`, sorted by term then field.
    pub terms: Vec<(String, u8, u32)>,
    /// Terms per field: title, breadcrumb, abstract, body.
    pub lengths: [u32; FIELDS],
    /// Its dense vector, when one was supplied.
    pub vector: Option<Quantized>,
    /// Literal-search trigrams, sorted and unique.
    pub trigrams: Vec<u32>,
    /// Hashes of its paragraphs, in order.
    pub paragraphs: Vec<[u8; 16]>,
}

impl IndexedAtom {
    /// The atom's permission class.
    pub fn class(&self) -> ClassId {
        ClassId::of_chain(&self.chain)
    }
}

/// The revision of everything indexed from an atom besides the analyzer: the plain
/// text, trigrams, paragraph hashes, passages, quantisation and the key dictionary. It
/// is part of the engine's compile revision, so a change re-indexes every document.
pub const INDEX_REVISION: &str = "index-2";

/// What an atom's index is derived from: its stored fields and body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AtomBase {
    /// Atom id.
    pub id: String,
    /// Anchor (empty for the root).
    pub anchor: String,
    /// Parent index within the document.
    pub parent: Option<u32>,
    /// Depth.
    pub depth: u8,
    /// Content hash.
    pub hash: [u8; 32],
    /// Heading text.
    pub title: String,
    /// L0.
    pub l0: String,
    /// L1.
    pub l1: String,
    /// Token counts.
    pub tokens: Tokens,
    /// Access chain.
    pub chain: Vec<AccessDecl>,
    /// Ids of sections merged into it.
    pub aliases: Vec<String>,
    /// Heading line.
    pub line: u32,
    /// L2 Markdown.
    pub body: String,
}

/// Indexes one atom: the same function for a freshly compiled atom and for one read
/// back from a segment, so a document can be indexed again (with other vectors)
/// without its source.
pub fn derive_atom(analyzer: &mut Analyzer, base: AtomBase, vector: Option<Quantized>) -> IndexedAtom {
    let plain = markdown::plain_text(&base.body);
    let (terms, lengths) = analyze_fields(analyzer, [&base.title, &base.l0, &base.l1, &plain]);
    let trigrams = trigrams(&base.body);
    let paragraphs = paragraph_hashes(&base.body);
    IndexedAtom {
        id: base.id,
        anchor: base.anchor,
        parent: base.parent,
        depth: base.depth,
        hash: base.hash,
        title: base.title,
        l0: base.l0,
        l1: base.l1,
        tokens: base.tokens,
        chain: base.chain,
        aliases: base.aliases,
        line: base.line,
        body: base.body,
        terms,
        lengths,
        vector,
        trigrams,
        paragraphs,
    }
}

/// Analyses the four BM25F fields of an atom: its terms with their frequency per
/// field, sorted by term then field, and the number of main terms of each field. An
/// atom whose text is Vietnamese ([`is_vietnamese`]) also gets its syllable bigrams.
pub fn analyze_fields(
    analyzer: &mut Analyzer,
    fields: [&str; FIELDS],
) -> (Vec<(String, u8, u32)>, [u32; FIELDS]) {
    let mut counts: BTreeMap<(String, u8), u32> = BTreeMap::new();
    let mut lengths = [0u32; FIELDS];
    let bigrams = fields.iter().any(|text| is_vietnamese(text));
    for (field, text) in fields.iter().enumerate() {
        analyzer.index_terms(text, bigrams, |term, counted| {
            if counted {
                lengths[field] += 1;
            }
            *counts.entry((term.to_owned(), field as u8)).or_insert(0) += 1;
        });
    }
    let terms = counts
        .into_iter()
        .map(|((term, field), tf)| (term, field, tf))
        .collect();
    (terms, lengths)
}

/// Characters of breadcrumb and body an embedder receives per atom: the gist of a
/// section, at a bounded cost.
pub const PASSAGE_CHARS: usize = 1_000;

/// The text an embedder receives for an atom: its breadcrumb and the start of the plain
/// text of its body.
pub fn passage(l0: &str, body: &str) -> String {
    let text = format!("{l0}\n{}", markdown::plain_text(body));
    text.chars().take(PASSAGE_CHARS).collect()
}

/// The key under which an atom's vector is supplied: BLAKE3 of the embedder's model,
/// the vectors' dimensions and the passage, so a vector is never taken for another
/// model, another size or another text.
pub fn passage_hash(model: &str, dims: u32, passage: &str) -> [u8; 32] {
    let mut w = Writer::new();
    w.str("kiwi-passage-1");
    w.str(model);
    w.u32(dims);
    w.str(passage);
    *blake3::hash(&w.into_bytes()).as_bytes()
}

/// The literal-search trigrams of a body: every three consecutive bytes of each
/// lowercased line, packed into a `u32`, sorted and unique. A literal is found within one
/// line, so no trigram spans a line break.
pub fn trigrams(body: &str) -> Vec<u32> {
    let mut out = Vec::new();
    for line in body.lines() {
        let lowered = line.to_lowercase();
        let bytes = lowered.as_bytes();
        for window in bytes.windows(3) {
            out.push(u32::from(window[0]) << 16 | u32::from(window[1]) << 8 | u32::from(window[2]));
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

/// The hashes of a body's paragraphs (blocks between blank lines outside code fences),
/// each over its words joined by single spaces, so reflowing a paragraph keeps its hash.
pub fn paragraph_hashes(body: &str) -> Vec<[u8; 16]> {
    let mut out = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut fenced = false;
    let mut flush = |current: &mut Vec<&str>| {
        if current.is_empty() {
            return;
        }
        let joined = current
            .iter()
            .flat_map(|line| line.split_whitespace())
            .collect::<Vec<_>>()
            .join(" ");
        current.clear();
        if joined.is_empty() {
            return;
        }
        let mut hash = [0u8; 16];
        hash.copy_from_slice(&blake3::hash(joined.as_bytes()).as_bytes()[..16]);
        out.push(hash);
    };
    for line in body.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fenced = !fenced;
        }
        if line.trim().is_empty() && !fenced {
            flush(&mut current);
            continue;
        }
        current.push(line);
    }
    flush(&mut current);
    out
}

/// The lookup keys of a document: `(folded key, atom index, kinds)`, the exact-match
/// dictionary's entries for it. Ids, aliases, the path and the document id name atoms;
/// titles, headings and glossary terms only point at them.
pub fn doc_keys(doc: &IndexedDoc) -> BTreeMap<String, BTreeMap<u32, u8>> {
    use kiwi_core::model::key_kind;
    let mut keys: BTreeMap<String, BTreeMap<u32, u8>> = BTreeMap::new();
    let mut add = |key: String, kind: u8, atom: u32| {
        if !key.is_empty() {
            *keys.entry(key).or_default().entry(atom).or_insert(0) |= kind;
        }
    };
    add(text::key(&doc.path), key_kind::DOC_ID, 0);
    if let Some(id) = &doc.doc_id {
        add(text::key(id), key_kind::DOC_ID, 0);
    }
    add(text::key(&doc.title), key_kind::TITLE, 0);
    for (i, atom) in doc.atoms.iter().enumerate() {
        let i = i as u32;
        add(text::key(&atom.id), key_kind::ATOM_ID, i);
        for alias in &atom.aliases {
            add(text::key(alias), key_kind::ATOM_ID, i);
        }
        if i > 0 {
            add(text::key(&atom.title), key_kind::HEADING, i);
        }
    }
    for def in &doc.glossary {
        add(text::key(&def.term), key_kind::TERM, def.atom);
        for alias in &def.aliases {
            add(text::key(alias), key_kind::TERM, def.atom);
        }
    }
    keys
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn fields_are_analysed_and_counted() {
        let mut analyzer = Analyzer::new();
        let (terms, lengths) =
            analyze_fields(&mut analyzer, ["Payments", "Doc › Payments", "", "payment rails"]);
        assert_eq!(lengths, [1, 2, 0, 2]);
        assert_eq!(
            terms,
            vec![
                ("doc".to_owned(), 1, 1),
                ("payment".to_owned(), 0, 1),
                ("payment".to_owned(), 1, 1),
                ("payment".to_owned(), 3, 1),
                ("rail".to_owned(), 3, 1),
            ]
        );
    }

    #[test]
    fn trigrams_stay_within_lines_and_ignore_case() {
        let t = trigrams("Ab\ncDe");
        assert_eq!(
            t,
            vec![u32::from(b'c') << 16 | u32::from(b'd') << 8 | u32::from(b'e')]
        );
        assert_eq!(trigrams("ABC"), trigrams("abc"));
    }

    #[test]
    fn paragraphs_hash_their_words() {
        let a = paragraph_hashes("One two\nthree.\n\nFour.");
        let b = paragraph_hashes("One   two three.\n\n\nFour.\n");
        assert_eq!(a, b);
        assert_eq!(a.len(), 2);
        assert_eq!(
            paragraph_hashes("```\na\n\nb\n```").len(),
            1,
            "a fence is one block"
        );
    }
}
