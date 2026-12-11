//! The principal directory, `.kiwi/principals.yaml`: who exists, which groups they
//! belong to, how a person signs in, which autonomous agents act under whose
//! ownership, and what each client may read.
//!
//! ```yaml
//! principals:
//!   - id: alice
//!     name: Alice (engineering)
//!     groups: [eng, staff]
//!     sso: true              # may sign in (GitHub or OIDC)
//!     github: 583231         # GitHub's numeric user id
//!     emails: [alice@acme.test]
//!   - id: release-bot
//!     kind: agent            # an autonomous agent, holding an agent token
//!     owner: alice           # the person answerable for it
//!     groups: [eng]
//! clients:
//!   - id: claude-code        # a pre-registered client id or a CIMD URL
//!   - id: https://example.com/oauth/client.json
//!     labels: [public]       # the most this client reads for anyone
//! default_client:
//!   labels: []               # a client not listed reads nothing (the default)
//! dynamic:
//!   labels: []               # dynamically registered clients (none by default)
//! admins: [alice]
//! ```
//!
//! Principals are people (`kind: person`, the default) and autonomous agents
//! (`kind: agent`). A person signs in only with `sso: true` and is matched by GitHub's
//! numeric id or a verified e-mail; an agent never signs in and must name a person as
//! its `owner`. Clients are an allow-list: a client the file does not list gets
//! `default_client`, and a dynamically registered one gets `dynamic`; both read nothing
//! unless the file grants labels. A client's grant only ever narrows what its
//! principal may read.

use serde::{Deserialize, Serialize};

/// The client id of a caller whose credentials name no client.
pub const UNIDENTIFIED_CLIENT: &str = "(unidentified)";
/// The client id under which dynamically registered clients are governed.
pub const DYNAMIC_CLIENT: &str = "(dynamic)";
/// The client id plugin principals (`plugin:<name>`) act through.
pub const PLUGIN_CLIENT: &str = "plugin";
/// The prefix reserved for plugin principals.
pub const PLUGIN_PREFIX: &str = "plugin:";

/// A person or an autonomous agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrincipalKind {
    /// A person, who may sign in.
    #[default]
    Person,
    /// An autonomous agent (a bot, CI, a service), holding an agent token.
    Agent,
}

/// One principal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Principal {
    /// Stable id, the Cedar principal `Kiwi::User::"<id>"`.
    pub id: String,
    /// Person or agent.
    #[serde(default)]
    pub kind: PrincipalKind,
    /// Display name.
    #[serde(default)]
    pub name: Option<String>,
    /// Groups, each also a Cedar parent `Kiwi::Group::"<group>"`.
    #[serde(default)]
    pub groups: Vec<String>,
    /// Whether the person may sign in (people only).
    #[serde(default)]
    pub sso: bool,
    /// GitHub's numeric user id (people only).
    #[serde(default)]
    pub github: Option<u64>,
    /// Verified e-mail addresses the person signs in with (people only).
    #[serde(default)]
    pub emails: Vec<String>,
    /// The person answerable for an agent (agents only, required).
    #[serde(default)]
    pub owner: Option<String>,
}

/// One client (MCP client software) and the most it may read for anyone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientGrant {
    /// A pre-registered client id or a CIMD URL.
    pub id: String,
    /// Labels the client's grant covers; absent, the client adds no limit.
    #[serde(default)]
    pub labels: Option<Vec<String>>,
}

/// A grant that applies to every client of one kind.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupGrant {
    /// The labels such a client may read.
    pub labels: Vec<String>,
}

/// The directory file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Directory {
    /// People and agents.
    #[serde(default)]
    pub principals: Vec<Principal>,
    /// Clients, an allow-list.
    #[serde(default)]
    pub clients: Vec<ClientGrant>,
    /// The grant of a client not in `clients` (none by default).
    #[serde(default)]
    pub default_client: GroupGrant,
    /// The grant of dynamically registered clients (none by default).
    #[serde(default)]
    pub dynamic: GroupGrant,
    /// Principals who administer the deployment (people only).
    #[serde(default)]
    pub admins: Vec<String>,
}

/// Errors of the directory file.
#[derive(Debug, thiserror::Error)]
pub enum DirectoryError {
    /// Not valid YAML for a directory.
    #[error(transparent)]
    Yaml(#[from] serde_yaml_ng::Error),
    /// An entry is not allowed.
    #[error("principals.yaml: {0}")]
    Invalid(String),
}

impl Directory {
    /// Parses and checks the file.
    pub fn parse(source: &str) -> Result<Self, DirectoryError> {
        let directory: Self = if source.trim().is_empty() {
            Self::default()
        } else {
            serde_yaml_ng::from_str(source)?
        };
        directory.validate()?;
        Ok(directory)
    }

    fn validate(&self) -> Result<(), DirectoryError> {
        let bad = |message: String| Err(DirectoryError::Invalid(message));
        let mut ids = std::collections::BTreeSet::new();
        let mut githubs = std::collections::BTreeSet::new();
        let mut emails = std::collections::BTreeSet::new();
        for p in &self.principals {
            if p.id.trim().is_empty() || p.id.starts_with(PLUGIN_PREFIX) {
                return bad(format!("principal id `{}` is empty or reserved", p.id));
            }
            if !ids.insert(p.id.as_str()) {
                return bad(format!("principal `{}` is listed twice", p.id));
            }
            match p.kind {
                PrincipalKind::Person => {
                    if p.owner.is_some() {
                        return bad(format!("`{}` is a person; only an agent has an owner", p.id));
                    }
                }
                PrincipalKind::Agent => {
                    if p.sso || p.github.is_some() || !p.emails.is_empty() {
                        return bad(format!(
                            "`{}` is an agent: it holds an agent token and never signs in (no sso, github or emails)",
                            p.id
                        ));
                    }
                }
            }
            if let Some(github) = p.github
                && !githubs.insert(github)
            {
                return bad(format!("GitHub id {github} is given to two principals"));
            }
            for email in &p.emails {
                if !emails.insert(email.trim().to_ascii_lowercase()) {
                    return bad(format!("e-mail `{email}` is given to two principals"));
                }
            }
        }
        for p in &self.principals {
            if p.kind == PrincipalKind::Agent {
                let Some(owner) = &p.owner else {
                    return bad(format!("agent `{}` needs an owner", p.id));
                };
                if self.person(owner).is_none() {
                    return bad(format!("agent `{}`: owner `{owner}` is not a person here", p.id));
                }
            }
        }
        let mut clients = std::collections::BTreeSet::new();
        for client in &self.clients {
            let reserved = [UNIDENTIFIED_CLIENT, DYNAMIC_CLIENT, PLUGIN_CLIENT];
            if client.id.trim().is_empty() || reserved.contains(&client.id.as_str()) {
                return bad(format!("client id `{}` is empty or reserved", client.id));
            }
            if !clients.insert(client.id.as_str()) {
                return bad(format!("client `{}` is listed twice", client.id));
            }
        }
        for admin in &self.admins {
            if self.person(admin).is_none() {
                return bad(format!("admin `{admin}` is not a person here"));
            }
        }
        Ok(())
    }

    /// A principal by id.
    pub fn principal(&self, id: &str) -> Option<&Principal> {
        self.principals.iter().find(|p| p.id == id)
    }

    /// A person by id.
    pub fn person(&self, id: &str) -> Option<&Principal> {
        self.principal(id).filter(|p| p.kind == PrincipalKind::Person)
    }

    /// The person who signs in with this GitHub user id, if they may sign in.
    pub fn signs_in_by_github(&self, github: u64) -> Option<&Principal> {
        self.principals
            .iter()
            .find(|p| p.kind == PrincipalKind::Person && p.sso && p.github == Some(github))
    }

    /// The person who signs in with this verified e-mail (any case), if they may sign
    /// in.
    pub fn signs_in_by_email(&self, email: &str) -> Option<&Principal> {
        let email = email.trim();
        self.principals.iter().find(|p| {
            p.kind == PrincipalKind::Person && p.sso && p.emails.iter().any(|e| e.eq_ignore_ascii_case(email))
        })
    }

    /// The groups of a principal (none for an unknown one).
    pub fn groups(&self, id: &str) -> &[String] {
        self.principal(id)
            .map(|p| p.groups.as_slice())
            .unwrap_or_default()
    }

    /// The labels a client's grant covers: `None` when its grant sets no limit; the
    /// `dynamic` grant for [`DYNAMIC_CLIENT`]; the `default_client` grant when it is
    /// not listed.
    pub fn client_labels(&self, id: &str) -> Option<&[String]> {
        if id == DYNAMIC_CLIENT {
            return Some(&self.dynamic.labels);
        }
        match self.clients.iter().find(|c| c.id == id) {
            Some(client) => client.labels.as_deref(),
            None => Some(&self.default_client.labels),
        }
    }

    /// Whether a principal administers the deployment.
    pub fn is_admin(&self, id: &str) -> bool {
        self.admins.iter().any(|a| a == id)
    }
}

/// Who is asking: the principal, the client acting for them, the channel and the
/// labels the session's credential was granted.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Identity {
    /// The principal id.
    pub principal: String,
    /// The client id.
    pub client: String,
    /// The channel, e.g. `http`, `stdio`, `local`, `network`.
    pub channel: String,
    /// Labels the credential was granted (`kiwi:label:<label>` scopes); `None` adds no
    /// limit.
    pub session_labels: Option<Vec<String>>,
}

impl Identity {
    /// An identity with no session limit.
    pub fn new(principal: impl Into<String>, client: impl Into<String>, channel: impl Into<String>) -> Self {
        Self {
            principal: principal.into(),
            client: client.into(),
            channel: channel.into(),
            session_labels: None,
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    const FILE: &str = "principals:\n  - id: alice\n    groups: [eng]\n    sso: true\n    github: 42\n    emails: [Alice@Acme.test]\n  - id: carl\n    emails: [carl@x.test]\n  - id: bot\n    kind: agent\n    owner: alice\n    groups: [eng]\nclients:\n  - id: claude-code\n  - id: narrow\n    labels: [public]\ndynamic:\n  labels: [public]\nadmins: [alice]\n";

    #[test]
    fn sign_in_needs_sso_and_matches_github_or_email() {
        let dir = Directory::parse(FILE).unwrap();
        assert_eq!(dir.signs_in_by_github(42).unwrap().id, "alice");
        assert_eq!(dir.signs_in_by_email("alice@acme.test").unwrap().id, "alice");
        assert!(dir.signs_in_by_email("carl@x.test").is_none(), "no sso");
        assert!(dir.signs_in_by_github(7).is_none());
        assert_eq!(dir.groups("bot"), ["eng".to_owned()]);
        assert!(dir.is_admin("alice") && !dir.is_admin("bot"));
    }

    #[test]
    fn clients_are_an_allow_list() {
        let dir = Directory::parse(FILE).unwrap();
        assert_eq!(dir.client_labels("claude-code"), None);
        assert_eq!(dir.client_labels("narrow"), Some(&["public".to_owned()][..]));
        assert_eq!(dir.client_labels("stranger"), Some(&[][..]), "deny by default");
        assert_eq!(dir.client_labels(UNIDENTIFIED_CLIENT), Some(&[][..]));
        assert_eq!(
            dir.client_labels(DYNAMIC_CLIENT),
            Some(&["public".to_owned()][..])
        );
    }

    #[test]
    fn malformed_directories_fail_closed() {
        for bad in [
            "principals:\n  - id: a\n    unknown: 1\n",
            "principals:\n  - id: a\n    ssh_keys: [\"SHA256:x\"]\n",
            "principals:\n  - id: a\n  - id: a\n",
            "principals:\n  - id: \"plugin:x\"\n",
            "principals:\n  - id: bot\n    kind: agent\n",
            "principals:\n  - id: bot\n    kind: agent\n    owner: ghost\n",
            "principals:\n  - id: b\n    kind: agent\n    owner: a\n  - id: c\n    kind: agent\n    owner: b\n  - id: a\n",
            "principals:\n  - id: a\n    sso: true\n  - id: bot\n    kind: agent\n    owner: a\n    sso: true\n",
            "principals:\n  - id: a\n    owner: b\n  - id: b\n",
            "principals:\n  - id: a\n    github: 1\n  - id: b\n    github: 1\n",
            "principals:\n  - id: a\n    emails: [x@y]\n  - id: b\n    emails: [X@Y]\n",
            "clients:\n  - id: \"(dynamic)\"\n",
            "clients:\n  - id: c\n  - id: c\n",
            "admins: [nobody]\n",
            "default_client: {}\n",
        ] {
            assert!(Directory::parse(bad).is_err(), "{bad}");
        }
        assert_eq!(Directory::parse("").unwrap(), Directory::default());
    }
}
