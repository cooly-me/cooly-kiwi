//! Kiwi compiler: one Markdown document, with the access and default owner
//! `KIWIOWNERS` gives its path and the compile configuration, into a [`CompiledDoc`]:
//! heading-bounded atoms with three zoom levels, access chains, token counts, symbolic
//! edges and glossary terms.
//!
//! Compiling is pure: a compiled document depends only on its path, its bytes, its
//! `KIWIOWNERS` defaults and the compile configuration, so it is cached by the
//! [compile key](compile_key) of those four and compiled once whoever asks (a build, a
//! pull-request check, a proposal).

#![cfg_attr(test, allow(clippy::unwrap_used))]

#[cfg(feature = "compile")]
pub mod compile;
pub mod config;
pub mod doc;
pub mod error;
#[cfg(feature = "compile")]
pub mod parse;
pub mod server_tables;

#[cfg(feature = "compile")]
pub use compile::{SectionInfo, compile, compile_doc, compile_with_outline, count_tokens};
pub use config::compile_key;
pub use config::{AtomConfig, COMPILE_REVISION, CONFIG_PATH, CompileConfig, KiwiToml};
pub use doc::{CompiledAtom, CompiledDoc, SectionSpan};
pub use error::{CompileError, Result};
