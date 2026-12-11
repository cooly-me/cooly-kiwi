//! Errors of the core crate.

/// Result alias for the core crate.
pub type Result<T, E = KiwiError> = std::result::Result<T, E>;

/// What can fail in the core: bytes in the wrong format, corrupt data, bad input.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KiwiError {
    /// The bytes are not a supported Kiwi format (wrong magic or revision).
    #[error("not a supported Kiwi format: {0}")]
    Format(String),
    /// The data failed validation or is inconsistent.
    #[error("corrupt data: {0}")]
    Corrupt(String),
    /// The caller passed invalid input.
    #[error("invalid input: {0}")]
    InvalidInput(String),
}
