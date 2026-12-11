//! Kiwi index structures, build side: from indexed documents to the sections of a
//! segment, and back.
//!
//! - BM25F postings by term, partitioned by permission class and field, with each
//!   atom's field lengths (title, breadcrumb, abstract, body), so a query reads only
//!   the partitions of the classes its view allows and its statistics count only them;
//! - binary and int8 vectors laid out by class, from vectors the host supplies;
//! - a trigram index for literal search, and paragraph hashes per atom;
//! - the key dictionary (a keyed table read by range), symbolic outgoing edges and the reverse-edge table
//!   keyed by target, and the glossary.
//!
//! The text analyzer is shared by indexing and querying.

#![cfg_attr(test, allow(clippy::unwrap_used))]

pub mod analyzer;
mod fold_table;
pub mod indexed;
pub mod keyed;
pub mod segment;
pub mod vectors;

pub use analyzer::{
    ANALYZER_REVISION, Analyzer, BIGRAM_WEIGHT, FOLDED_PREFIX, FOLDED_WEIGHT, MAIN_WEIGHT, QueryTerm,
    is_vietnamese,
};
pub use indexed::{
    AtomBase, INDEX_REVISION, IndexedAtom, IndexedDoc, analyze_fields, derive_atom, doc_keys,
    paragraph_hashes, passage, passage_hash, trigrams,
};
pub use segment::{RangeSource, SegmentReader, StoredDoc, StoredEdge, build_segment, live_df};
pub use vectors::{DIMS, Quantized};
