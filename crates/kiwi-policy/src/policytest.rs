//! `kiwi policy test`: unit tests for the Cedar policy, run in CI.
//!
//! ```yaml
//! tests:
//!   - name: contractors only read public content
//!     principal: carl
//!     client: claude-code     # optional: without it, the policy alone is tested
//!     channel: oauth          # oauth | token | stdio (default stdio)
//!     action: read            # read | propose | merge (default read)
//!     label: internal
//!     groups: []
//!     expect: deny
//!   - name: the embedder is sent public content
//!     principal: plugin:embedder   # a plugin: asked through the client `plugin`
//!     channel: network        # network | local
//!     label: public
//!     expect: allow
//! ```

use kiwi_core::model::AccessDecl;
use serde::Deserialize;

use crate::directory::{Identity, PLUGIN_PREFIX};
use crate::gate::{Action, PolicyError, PolicyGate};

/// One policy test case.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyCase {
    /// Name shown in the report.
    pub name: String,
    /// The principal id.
    pub principal: String,
    /// The client id; with one, its grant in the directory applies too.
    #[serde(default)]
    pub client: Option<String>,
    /// The channel Cedar sees: `oauth`, `token` or `stdio`; for a plugin, `network` or `local`.
    #[serde(default = "default_channel")]
    pub channel: String,
    /// `read`, `propose` or `merge`.
    #[serde(default = "default_action")]
    pub action: String,
    /// Content label.
    pub label: String,
    /// Content groups.
    #[serde(default)]
    pub groups: Vec<String>,
    /// `allow` or `deny`.
    pub expect: String,
}

fn default_channel() -> String {
    "stdio".into()
}

/// The client Cedar sees in a case that names none.
const NO_CLIENT: &str = "test";

fn default_action() -> String {
    "read".into()
}

/// Parses `policy.tests.yaml`.
pub fn parse(source: &str) -> Result<PolicyTests, serde_yaml_ng::Error> {
    serde_yaml_ng::from_str(source)
}

/// The test file.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyTests {
    /// Cases.
    pub tests: Vec<PolicyCase>,
}

/// The outcome of one case.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaseResult {
    /// Case name.
    pub name: String,
    /// Whether the decision matched.
    pub passed: bool,
    /// The decision.
    pub actual: String,
    /// The expectation.
    pub expected: String,
}

/// Runs every case against the gate (client grants included).
pub fn run(gate: &PolicyGate, tests: &PolicyTests) -> Result<Vec<CaseResult>, PolicyError> {
    let mut results = Vec::with_capacity(tests.tests.len());
    for case in &tests.tests {
        let action = match case.action.as_str() {
            "read" => Action::Read,
            "propose" => Action::Propose,
            "merge" => Action::Merge,
            other => return Err(PolicyError::Request(format!("unknown action `{other}`"))),
        };
        let decl = AccessDecl::new(case.label.clone(), case.groups.clone());
        let chain = std::slice::from_ref(&decl);
        if let Some(name) = case.principal.strip_prefix(PLUGIN_PREFIX) {
            // A plugin is asked as the engine asks it: read only, through the client `plugin`.
            let network = match case.channel.as_str() {
                "network" => true,
                "local" | "stdio" => false,
                other => {
                    return Err(PolicyError::Request(format!(
                        "case `{}`: a plugin's channel is network or local, not `{other}`",
                        case.name
                    )));
                }
            };
            if action != Action::Read || case.client.is_some() {
                return Err(PolicyError::Request(format!(
                    "case `{}`: a plugin only reads, through no client of its own",
                    case.name
                )));
            }
            let allowed = gate.plugin_allows(name, network, chain);
            results.push(result(case, allowed));
            continue;
        }
        let client = case.client.as_deref().unwrap_or(NO_CLIENT);
        let identity = Identity::new(case.principal.clone(), client, case.channel.clone());
        let allowed = match (action, &case.client) {
            (_, None) => gate.user_allows(&identity, action, chain)?,
            (Action::Read, Some(_)) => gate.allows_chain(&identity, chain)?,
            (other, Some(_)) => gate.allows_write(&identity, other, chain)?,
        };
        results.push(result(case, allowed));
    }
    Ok(results)
}

fn result(case: &PolicyCase, allowed: bool) -> CaseResult {
    let actual = if allowed { "allow" } else { "deny" }.to_owned();
    CaseResult {
        name: case.name.clone(),
        passed: actual == case.expect,
        actual,
        expected: case.expect.clone(),
    }
}
