//! Kiwi core: identifiers, the knowledge model, and the formats of snapshots — the
//! manifest and its segments — with the text and date helpers every crate shares.
//!
//! Nothing here touches the file system, the network, a clock or randomness: callers
//! hand in bytes and read bytes back, so the same code runs natively and in wasm.

#![cfg_attr(test, allow(clippy::unwrap_used))]

pub mod codec;
pub mod container;
pub mod date;
pub mod error;
pub mod ids;
pub mod manifest;
pub mod markdown;
pub mod model;
pub mod segment;
pub mod text;

pub use error::{KiwiError, Result};
pub use ids::{ClassId, ContentId};

/// The engine version, recorded in every manifest.
pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
