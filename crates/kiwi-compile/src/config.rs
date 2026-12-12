//! The engine's part of `.kiwi/kiwi.toml`, and the compile configuration it yields.
//!
//! ```toml
//! [corpus]
//! namespace = "acme"        # ids carry it when a server federates several corpora
//!
//! [atoms]
//! min_tokens = 50           # shorter sections merge into their parent
//! max_tokens = 800          # longer sections split at paragraph boundaries
//! ```
//!
//! The file's other tables (`retrieval`, `signin`, `telemetry`, `tokens`, `records`)
//! belong to the server; the engine checks them with the server's rules
//! ([`crate::server_tables`]), so a check or a build refuses what the server would, and
//! refuses any other key, so a misspelt table is never ignored. A change to `[atoms]` (or
//! to the compile revision) changes every compile key, so it rebuilds every document; a
//! change to any other table compiles nothing.

use kiwi_core::codec::Writer;
use kiwi_policy::PathDefaults;
use serde::Deserialize;

use crate::error::{CompileError, Result};

/// The path of the configuration file inside the corpus.
pub const CONFIG_PATH: &str = ".kiwi/kiwi.toml";

/// The revision of how documents compile. It is part of every compile key and of every
/// manifest; the engine extends it with the analyzer's revision.
pub const COMPILE_REVISION: &str = "compile-8";

/// Atom sizing.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AtomConfig {
    /// Sections below this many tokens merge into their parent (same access only).
    pub min_tokens: u32,
    /// Sections above this many tokens split at paragraph boundaries.
    pub max_tokens: u32,
}

impl Default for AtomConfig {
    fn default() -> Self {
        Self {
            min_tokens: 50,
            max_tokens: 800,
        }
    }
}

/// The `[corpus]` table.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CorpusConfig {
    /// The corpus namespace.
    pub namespace: String,
}

impl Default for CorpusConfig {
    fn default() -> Self {
        Self {
            namespace: "default".into(),
        }
    }
}

/// What the engine reads of `kiwi.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct KiwiToml {
    /// `[corpus]`.
    pub corpus: CorpusConfig,
    /// `[atoms]`.
    pub atoms: AtomConfig,
}

/// The whole file: the engine's tables, and the server's taken as they are.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    #[serde(default)]
    corpus: CorpusConfig,
    #[serde(default)]
    atoms: AtomConfig,
    #[serde(default, rename = "retrieval")]
    _retrieval: Option<toml::Table>,
    #[serde(default, rename = "signin")]
    _signin: Option<toml::Table>,
    #[serde(default, rename = "telemetry")]
    _telemetry: Option<toml::Table>,
    #[serde(default, rename = "tokens")]
    _tokens: Option<toml::Table>,
    #[serde(default, rename = "records")]
    _records: Option<toml::Value>,
}

impl KiwiToml {
    /// Parses `kiwi.toml`.
    pub fn parse(source: &str) -> Result<Self> {
        let file: File =
            toml::from_str(source).map_err(|e| CompileError::Config(format!("{CONFIG_PATH}: {e}")))?;
        let tables: toml::Table =
            toml::from_str(source).map_err(|e| CompileError::Config(format!("{CONFIG_PATH}: {e}")))?;
        crate::server_tables::check(&tables)?;
        let config = Self {
            corpus: file.corpus,
            atoms: file.atoms,
        };
        config.validate()?;
        Ok(config)
    }

    fn validate(&self) -> Result<()> {
        check_namespace(&self.corpus.namespace)?;
        if self.atoms.min_tokens >= self.atoms.max_tokens {
            return Err(CompileError::Config(
                "atoms.min_tokens must be below atoms.max_tokens".into(),
            ));
        }
        if self.atoms.max_tokens < 64 {
            return Err(CompileError::Config(
                "atoms.max_tokens must be at least 64".into(),
            ));
        }
        Ok(())
    }

    /// The compile configuration at `revision`.
    pub fn compile_config(&self, revision: &str) -> CompileConfig {
        CompileConfig {
            revision: revision.to_owned(),
            atoms: self.atoms.clone(),
        }
    }
}

/// Everything a compiled document depends on besides its path, bytes and defaults.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompileConfig {
    /// The compile revision (with the analyzer's).
    pub revision: String,
    /// Atom sizing.
    pub atoms: AtomConfig,
}

impl Default for CompileConfig {
    fn default() -> Self {
        Self {
            revision: COMPILE_REVISION.to_owned(),
            atoms: AtomConfig::default(),
        }
    }
}

impl CompileConfig {
    /// BLAKE3 of the configuration: equal configurations compile alike.
    pub fn hash(&self) -> [u8; 32] {
        let mut w = Writer::new();
        w.str("kiwi-compile-config-1");
        w.str(&self.revision);
        w.u32(self.atoms.min_tokens);
        w.u32(self.atoms.max_tokens);
        *blake3::hash(&w.into_bytes()).as_bytes()
    }
}

/// The compile key: the content address of everything a compiled document depends on
/// (the compile configuration and revision, its path, its `KIWIOWNERS` defaults and its
/// bytes, named by their hash). Equal keys compile to equal documents, so a document
/// compiles once for every build, check and proposal that needs it.
pub fn compile_key(file: &str, bytes_hash: &str, defaults: &PathDefaults, config: &CompileConfig) -> String {
    let mut w = Writer::new();
    w.str("kiwi-compile-key-1");
    w.raw(&config.hash());
    w.str(file);
    w.str(&defaults.access.label);
    w.strs(&defaults.access.groups);
    w.opt_str(defaults.owner.as_deref());
    w.str(bytes_hash);
    blake3::hash(&w.into_bytes()).to_hex().to_string()
}

/// Checks a namespace: lowercase letters, digits, `-` and `_`, starting with a letter or
/// digit, at most 63 characters; `code` is reserved (it prefixes code paths in traces).
pub fn check_namespace(namespace: &str) -> Result<()> {
    let valid = (1..=63).contains(&namespace.len())
        && namespace.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && namespace
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && namespace != "code";
    if valid {
        Ok(())
    } else {
        Err(CompileError::Config(format!(
            "namespace `{namespace}` must be 1-63 lowercase letters, digits, - or _ (and not `code`)"
        )))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn defaults_overrides_and_server_tables() {
        let config = KiwiToml::parse(
            "[corpus]\nnamespace = \"acme\"\n[atoms]\nmax_tokens = 600\n[retrieval]\nhidden = \"stub\"\n[records.tickets]\nprefixes = [\"tickets/\"]\n",
        )
        .unwrap();
        assert_eq!(config.corpus.namespace, "acme");
        assert_eq!(config.atoms.max_tokens, 600);
        assert_eq!(config.atoms.min_tokens, 50);
        assert_eq!(KiwiToml::parse("").unwrap(), KiwiToml::default());
        for bad in [
            "[atoms]\nmin_tokens = 900\n",
            "[atoms]\nmax_tokens = 10\n",
            "[atom]\nmax_tokens = 600\n",
            "[atoms]\nmax_token = 600\n",
            "unknown = 1\n",
            "[corpus]\nnamespace = \"Acme\"\n",
            "[corpus]\nnamespace = \"code\"\n",
        ] {
            assert!(KiwiToml::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn only_compile_settings_change_the_hash() {
        let a = KiwiToml::parse("[retrieval]\nrrf_k = 1\n")
            .unwrap()
            .compile_config("r1");
        let b = KiwiToml::parse("").unwrap().compile_config("r1");
        assert_eq!(a.hash(), b.hash());
        let c = KiwiToml::parse("[atoms]\nmin_tokens = 40\n")
            .unwrap()
            .compile_config("r1");
        assert_ne!(a.hash(), c.hash());
        let d = KiwiToml::parse("").unwrap().compile_config("r2");
        assert_ne!(a.hash(), d.hash());
    }
}
