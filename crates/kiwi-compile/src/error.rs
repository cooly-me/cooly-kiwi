//! Errors of the compiler.

/// Result alias for the compiler.
pub type Result<T, E = CompileError> = std::result::Result<T, E>;

/// Everything that can stop a document or a configuration from compiling.
#[derive(Debug, thiserror::Error)]
pub enum CompileError {
    /// A document is malformed.
    #[error("{path}:{line}: {message}")]
    Document {
        /// Corpus-relative path.
        path: String,
        /// 1-based line.
        line: usize,
        /// What is wrong.
        message: String,
    },
    /// The configuration is invalid.
    #[error("config: {0}")]
    Config(String),
    /// An access declaration is invalid.
    #[error(transparent)]
    Access(#[from] kiwi_policy::AccessError),
    /// Bytes in a Kiwi format could not be read or written.
    #[error(transparent)]
    Core(#[from] kiwi_core::KiwiError),
}
