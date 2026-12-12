//! Kiwi engine, query side: shards answer operations over the segments they hold, and
//! a coordinator turns a tool call into rounds of those operations and merges them.
//!
//! - [`ShardEngine`] opens the segments of one snapshot a shard holds, over a
//!   synchronous [`BlockSource`](crate::BlockSource) read by range through a bounded
//!   cache ([`cache`]), and answers [`ops`] as JSON.
//! - [`coord::run`] answers `kiwi_map`, `kiwi_search` (ranked or `literal`),
//!   `kiwi_read`, `kiwi_trace` and the atom resource over one corpus or several
//!   (federation), and [`coord::step`] runs it round by round for a host whose shards
//!   answer asynchronously.
//!
//! Search is two-phase: the shards' live statistics of the view are summed first, then
//! every shard scores with the global statistics, so results do not depend on how the
//! segments are spread over shards. The tool requests and responses ([`api`]) keep the
//! shapes of Kiwi 0.2.

pub mod api;
pub mod cache;
pub mod common;
pub mod config;
pub mod coord;
pub mod embed;
pub mod layout;
pub mod ops;
pub mod shard;

pub use config::{HiddenMode, QueryConfig};
pub use coord::{
    Answer, AuditPart, Call, Cluster, Corpus, Cursor, DecodeCache, LocalCluster, Pinned, Replay, Reply, Step,
    Stop, Target, Tool, run, step,
};
pub use layout::{Judge, Layout, Ords, Snapshot, View, embedder_view, view_of};
pub use shard::ShardEngine;
