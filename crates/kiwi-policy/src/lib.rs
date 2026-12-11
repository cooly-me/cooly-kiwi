//! Kiwi governance: access declarations (`KIWIOWNERS`, frontmatter, heading attributes)
//! and their chains, the principal directory (`principals.yaml`), the Cedar gate that
//! decides which permission classes an identity may read, and policy unit tests.
//!
//! The crate does no I/O: callers hand it the governance files' text.

#![cfg_attr(test, allow(clippy::unwrap_used))]

pub mod access;
pub mod directory;
pub mod gate;
pub mod policytest;

pub use access::{AccessError, FrontmatterAccess, KiwiOwners, PathDefaults};
pub use directory::{
    ClientGrant, DYNAMIC_CLIENT, Directory, DirectoryError, Identity, PLUGIN_CLIENT, Principal,
    PrincipalKind, UNIDENTIFIED_CLIENT,
};
pub use gate::{Action, MATCHING_REVISION, PolicyError, PolicyGate, SCHEMA};
