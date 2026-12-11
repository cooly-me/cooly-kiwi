//! Kiwi engine: from a commit to a snapshot (the build side), and from a tool call to
//! its answer (the [`query`] side).
//!
//! 1. [`plan`](plan::plan) a commit against the served manifest: which documents
//!    compile (looked up first in the compile cache by their compile key), which keep
//!    their place, which are gone;
//! 2. [`assemble`](assemble::assemble) the changed documents into one delta segment,
//!    tombstone their old versions, check only the new keys across segments, re-run
//!    only the lint rules whose dependency keys the change touches, and write the new
//!    manifest with its live statistics, governance and lineage;
//! 3. [`merge`](merge::merge) the base and its deltas into a new base when there are
//!    too many deltas or too many dead atoms.
//!
//! The engine does no I/O: segments are read through a [`BlockSource`], compiled
//! documents through a [`CompileCache`], file bytes through a closure. It builds for
//! `wasm32-unknown-unknown` as well as natively.

#![cfg_attr(test, allow(clippy::unwrap_used))]

pub mod assemble;
#[cfg(feature = "compile")]
pub mod build;
pub mod error;
pub mod governance;
pub mod io;
pub mod logical;
pub mod merge;
pub mod passages;
pub mod plan;
#[cfg(feature = "compile")]
pub mod propose;
pub mod query;
pub mod snapshot;

pub use assemble::{
    AssembleInput, AssembleReport, Assembled, CompiledInput, LintDelta, NoVectors, RecordRules, VectorSource,
    Vectoring, assemble, backfill, index_doc, reindex,
};
#[cfg(feature = "compile")]
pub use build::{BuildCounts, Built, Commit, build, build_embedded, compile_cached};
pub use error::{EngineError, KeyConflict, Result};
pub use governance::{EmbedderSpec, Governance, compile_revision};
pub use io::{BlockSource, CompileCache, MemoryBlocks, MemoryCache, SegmentRange};
pub use logical::{Logical, logical};
pub use merge::{Merged, merge};
pub use passages::{Passage, kept_passages, passages};
pub use plan::{BuildPlan, PlannedDoc, TreeEntry, plan, refresh_candidates};
pub use snapshot::{Overlay, SnapshotView};
