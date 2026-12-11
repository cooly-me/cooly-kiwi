//! Governance as code: the files of `.kiwi/` and `KIWIOWNERS`, parsed and checked
//! together, carried by every manifest as bytes.

use kiwi_compile::{COMPILE_REVISION, CompileConfig, KiwiToml};
use kiwi_policy::policytest::{self, PolicyTests};
use kiwi_policy::{Directory, KiwiOwners, PolicyGate};

use crate::error::{EngineError, Result};

/// `KIWIOWNERS`.
pub const KIWIOWNERS: &str = "KIWIOWNERS";
/// `.kiwi/kiwi.toml`.
pub const KIWI_TOML: &str = ".kiwi/kiwi.toml";
/// `.kiwi/policy.cedar`.
pub const POLICY: &str = ".kiwi/policy.cedar";
/// `.kiwi/policy.tests.yaml`.
pub const POLICY_TESTS: &str = ".kiwi/policy.tests.yaml";
/// `.kiwi/principals.yaml`.
pub const PRINCIPALS: &str = ".kiwi/principals.yaml";

/// Every governance file, sorted by path.
pub const GOVERNANCE_FILES: [&str; 5] = [KIWI_TOML, POLICY, POLICY_TESTS, PRINCIPALS, KIWIOWNERS];

/// The compile revision of this engine: how documents compile, how atoms are analysed
/// and indexed, and how access is matched. A snapshot of another revision is rebuilt
/// in full.
pub fn compile_revision() -> String {
    format!(
        "{COMPILE_REVISION}+{}+{}+{}",
        kiwi_index::ANALYZER_REVISION,
        kiwi_index::INDEX_REVISION,
        kiwi_policy::MATCHING_REVISION
    )
}

/// The embedder of a deployment, as the build sees it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmbedderSpec {
    /// Its plugin name: the policy governs it as `plugin:<name>`.
    pub name: String,
    /// The model.
    pub model: String,
    /// The dimensions of the vectors it supplies.
    pub dims: u32,
    /// Whether it sends text off the machine.
    pub network: bool,
}

impl EmbedderSpec {
    /// Whether this is the embedder a snapshot's vectors came from.
    pub fn same_as(&self, state: &kiwi_core::manifest::EmbedderState) -> bool {
        self.name == state.name
            && self.model == state.model
            && self.dims == state.dims
            && self.network == state.network
    }
}

/// Whether a corpus path is a governance file.
pub fn is_governance(path: &str) -> bool {
    GOVERNANCE_FILES.contains(&path)
}

/// Whether a corpus path is a document: a `.md` file outside dot-directories, other
/// than the root `README.md`.
pub fn is_document(path: &str) -> bool {
    path.ends_with(".md")
        && !path.split('/').any(|part| part.starts_with('.'))
        && !path.eq_ignore_ascii_case("README.md")
}

/// The governance of a snapshot, parsed.
pub struct Governance {
    files: Vec<(String, Vec<u8>)>,
    /// `kiwi.toml`'s engine tables.
    pub config: KiwiToml,
    /// `KIWIOWNERS`.
    pub owners: KiwiOwners,
    /// `principals.yaml`.
    pub directory: Directory,
    /// `policy.cedar` with the directory, when the corpus has a policy.
    pub gate: Option<PolicyGate>,
    /// `policy.tests.yaml`, when present.
    pub tests: Option<PolicyTests>,
}

impl std::fmt::Debug for Governance {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Governance")
            .field("files", &self.files.iter().map(|(p, _)| p).collect::<Vec<_>>())
            .finish()
    }
}

fn text<'a>(path: &str, bytes: &'a [u8]) -> Result<&'a str> {
    std::str::from_utf8(bytes).map_err(|e| EngineError::Governance(format!("{path} is not UTF-8: {e}")))
}

impl Governance {
    /// Parses governance files `(path, bytes)`; a file absent means its default (no
    /// policy denies everything). Anything that fails to parse fails the snapshot.
    pub fn parse(files: Vec<(String, Vec<u8>)>) -> Result<Self> {
        let mut files = files;
        files.sort_by(|a, b| a.0.cmp(&b.0));
        for pair in files.windows(2) {
            if pair[0].0 == pair[1].0 {
                return Err(EngineError::Governance(format!("{} is given twice", pair[0].0)));
            }
        }
        if let Some((path, _)) = files.iter().find(|(p, _)| !is_governance(p)) {
            return Err(EngineError::Governance(format!(
                "{path} is not a governance file"
            )));
        }
        let get = |path: &str| files.iter().find(|(p, _)| p == path).map(|(_, b)| b.as_slice());
        let config = match get(KIWI_TOML) {
            Some(bytes) => KiwiToml::parse(text(KIWI_TOML, bytes)?)?,
            None => KiwiToml::default(),
        };
        let owners = match get(KIWIOWNERS) {
            Some(bytes) => KiwiOwners::parse(text(KIWIOWNERS, bytes)?)?,
            None => KiwiOwners::default(),
        };
        let directory = match get(PRINCIPALS) {
            Some(bytes) => Directory::parse(text(PRINCIPALS, bytes)?)
                .map_err(|e| EngineError::Governance(e.to_string()))?,
            None => Directory::default(),
        };
        let gate = match get(POLICY) {
            Some(bytes) => Some(
                PolicyGate::new(text(POLICY, bytes)?, directory.clone())
                    .map_err(|e| EngineError::Governance(e.to_string()))?,
            ),
            None => None,
        };
        let tests = match get(POLICY_TESTS) {
            Some(bytes) => Some(
                policytest::parse(text(POLICY_TESTS, bytes)?)
                    .map_err(|e| EngineError::Governance(format!("{POLICY_TESTS}: {e}")))?,
            ),
            None => None,
        };
        Ok(Self {
            files,
            config,
            owners,
            directory,
            gate,
            tests,
        })
    }

    /// The files, sorted by path.
    pub fn files(&self) -> &[(String, Vec<u8>)] {
        &self.files
    }

    /// The compile configuration of this engine under this governance.
    pub fn compile_config(&self) -> CompileConfig {
        self.config.compile_config(&compile_revision())
    }

    /// Whether `embedder`'s policy lets it read content behind `chain` (no policy: no).
    pub fn embedder_allows(&self, embedder: &EmbedderSpec, chain: &[kiwi_core::model::AccessDecl]) -> bool {
        self.gate
            .as_ref()
            .is_some_and(|gate| gate.plugin_allows(&embedder.name, embedder.network, chain))
    }

    /// The governance hash.
    pub fn hash(&self) -> [u8; 32] {
        kiwi_core::manifest::governance_hash(&self.files)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn documents_and_governance_files() {
        assert!(is_document("a/b.md"));
        assert!(!is_document("README.md"));
        assert!(is_document("docs/README.md"));
        assert!(!is_document(".kiwi/x.md"));
        assert!(!is_document("a/.hidden/x.md"));
        assert!(!is_document("a.txt"));
        assert!(is_governance(".kiwi/policy.cedar") && !is_governance("policy.cedar"));
    }

    #[test]
    fn broken_governance_fails_the_snapshot() {
        let file = |p: &str, t: &str| (p.to_owned(), t.as_bytes().to_vec());
        assert!(Governance::parse(vec![]).is_ok());
        for bad in [
            vec![file(KIWIOWNERS, "x unknown=1\n")],
            vec![file(KIWI_TOML, "[atoms]\nmin_tokens = 9000\n")],
            vec![file(POLICY, "permit (")],
            vec![file(PRINCIPALS, "principals: 3\n")],
            vec![file(POLICY_TESTS, "tests: [{}]\n")],
            vec![file("notes.md", "")],
            vec![file(KIWIOWNERS, "* label=a\n"), file(KIWIOWNERS, "* label=b\n")],
        ] {
            assert!(Governance::parse(bad).is_err());
        }
        let ok =
            Governance::parse(vec![file(KIWIOWNERS, "* label=internal\n"), file(KIWI_TOML, "")]).unwrap();
        assert_eq!(ok.files()[0].0, KIWI_TOML, "sorted by path");
    }
}
