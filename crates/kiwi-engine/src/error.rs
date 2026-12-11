//! Errors of the engine.

use serde::Serialize;

/// Result alias for the engine.
pub type Result<T, E = EngineError> = std::result::Result<T, E>;

/// Two or more live atoms that one id names (ids, aliases, document ids and paths must
/// name one atom each, ignoring case).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct KeyConflict {
    /// The folded key.
    pub key: String,
    /// The ids of the atoms it names, sorted.
    pub atoms: Vec<String>,
    /// The documents (`path.md`) they belong to, sorted.
    pub files: Vec<String>,
}

impl std::fmt::Display for KeyConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "`{}` names {}; ids, aliases, document ids and paths must name one atom each, ignoring case ({})",
            self.key,
            self.atoms
                .iter()
                .map(|a| format!("`{a}`"))
                .collect::<Vec<_>>()
                .join(" and "),
            self.files.join(", ")
        )
    }
}

/// Everything that stops a build. The snapshot served before keeps serving.
#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    /// Stored bytes are malformed or inconsistent, or the input is invalid.
    #[error(transparent)]
    Core(#[from] kiwi_core::KiwiError),
    /// A document or the configuration failed to compile.
    #[error(transparent)]
    Compile(#[from] kiwi_compile::CompileError),
    /// `KIWIOWNERS` is malformed.
    #[error(transparent)]
    Access(#[from] kiwi_policy::AccessError),
    /// A governance file is malformed.
    #[error("governance: {0}")]
    Governance(String),
    /// New keys collide with live ones (key checks).
    #[error("{} duplicate id(s): {}", .0.len(), .0.iter().map(ToString::to_string).collect::<Vec<_>>().join("; "))]
    KeyConflicts(Vec<KeyConflict>),
    /// The build's input is inconsistent.
    #[error("invalid build input: {0}")]
    Invalid(String),
}
