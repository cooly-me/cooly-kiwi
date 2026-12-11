//! The policy gate: Cedar decides which permission classes an identity may read. A
//! query then works on those classes only, so no ranking tier ever sees anything else.
//!
//! The effective permission is the intersection of three things (on-behalf-of):
//! what Cedar allows the *principal*, the labels the *client's* grant covers, and the
//! labels the *session's credential* was granted. A client never sees more than the
//! principal it acts for.
//!
//! Cedar sees principals as `Kiwi::User` entities (with `groups` and `kind`
//! attributes, members of their `Kiwi::Group`s), content as `Kiwi::Content` entities
//! with a `label` and `groups`, actions `read`, `propose` and `merge`, and a context
//! with the `client` and the `channel`.

use std::str::FromStr;

use cedar_policy::{
    Authorizer, Context, Decision, Entities, EntityUid, PolicySet, Request, Schema, ValidationMode, Validator,
};
use kiwi_core::ClassId;
use kiwi_core::model::AccessDecl;
use serde_json::json;

use crate::directory::{Directory, Identity, PLUGIN_CLIENT, PrincipalKind};

/// The Cedar schema every policy is validated against: what principals, content,
/// actions and the context are. A policy that names anything else (an attribute that
/// does not exist, such as the 0.2 `context.agent`) is refused rather than left to
/// fail open.
pub const SCHEMA: &str = r#"
namespace Kiwi {
  entity Group;
  entity User in [Group] { groups: Set<String>, kind: String };
  entity Content { label: String, groups: Set<String> };
  action read, propose, merge appliesTo {
    principal: [User],
    resource: [Content],
    context: { client: String, channel: String }
  };
}
"#;

/// The revision of how access is matched and decided (`KIWIOWNERS` patterns, chains,
/// the schema): part of the engine's compile revision.
pub const MATCHING_REVISION: &str = "access-1";

/// Errors of the policy gate.
#[derive(Debug, thiserror::Error)]
pub enum PolicyError {
    /// The Cedar policy does not parse.
    #[error("policy: {0}")]
    Parse(String),
    /// The Cedar policy does not validate against [`SCHEMA`].
    #[error("policy does not validate against the Kiwi schema: {0}")]
    Invalid(String),
    /// An entity or request could not be built.
    #[error("policy request: {0}")]
    Request(String),
}

/// A Cedar action Kiwi asks about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Read content with a given access declaration.
    Read,
    /// Propose a change (open a branch and a pull request).
    Propose,
    /// Merge a proposal without review.
    Merge,
}

impl Action {
    fn uid(self) -> &'static str {
        match self {
            Action::Read => r#"Kiwi::Action::"read""#,
            Action::Propose => r#"Kiwi::Action::"propose""#,
            Action::Merge => r#"Kiwi::Action::"merge""#,
        }
    }
}

/// The compiled policy plus the principal directory.
pub struct PolicyGate {
    policies: PolicySet,
    directory: Directory,
    authorizer: Authorizer,
}

impl std::fmt::Debug for PolicyGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PolicyGate")
            .field("principals", &self.directory.principals.len())
            .field("clients", &self.directory.clients.len())
            .finish()
    }
}

fn resource_id(decl: &AccessDecl) -> String {
    format!("{}|{}", decl.label, decl.groups.join(","))
}

impl PolicyGate {
    /// Compiles a Cedar policy source with a directory.
    pub fn new(policy: &str, directory: Directory) -> Result<Self, PolicyError> {
        let policies = PolicySet::from_str(policy).map_err(|e| PolicyError::Parse(e.to_string()))?;
        let (schema, _) =
            Schema::from_cedarschema_str(SCHEMA).map_err(|e| PolicyError::Parse(e.to_string()))?;
        let result = Validator::new(schema).validate(&policies, ValidationMode::Strict);
        if !result.validation_passed() {
            let errors: Vec<String> = result.validation_errors().map(|e| e.to_string()).collect();
            return Err(PolicyError::Invalid(errors.join("; ")));
        }
        Ok(Self {
            policies,
            directory,
            authorizer: Authorizer::new(),
        })
    }

    /// The directory.
    pub fn directory(&self) -> &Directory {
        &self.directory
    }

    fn entities(&self, identity: &Identity, decl: &AccessDecl) -> Result<Entities, PolicyError> {
        let groups: Vec<String> = self.directory.groups(&identity.principal).to_vec();
        let kind = match self.directory.principal(&identity.principal).map(|p| p.kind) {
            Some(PrincipalKind::Agent) => "agent",
            Some(PrincipalKind::Person) => "person",
            None => "unknown",
        };
        let mut entities = vec![json!({
            "uid": { "type": "Kiwi::User", "id": identity.principal },
            "attrs": { "groups": groups, "kind": kind },
            "parents": groups.iter().map(|g| json!({ "type": "Kiwi::Group", "id": g })).collect::<Vec<_>>(),
        })];
        for group in &groups {
            entities
                .push(json!({ "uid": { "type": "Kiwi::Group", "id": group }, "attrs": {}, "parents": [] }));
        }
        entities.push(json!({
            "uid": { "type": "Kiwi::Content", "id": resource_id(decl) },
            "attrs": { "label": decl.label, "groups": decl.groups },
            "parents": [],
        }));
        Entities::from_json_value(serde_json::Value::Array(entities), None)
            .map_err(|e| PolicyError::Request(e.to_string()))
    }

    /// Whether Cedar allows `action` for `identity` on content declared `decl`
    /// (before the client and session limits).
    pub fn cedar_allows(
        &self,
        identity: &Identity,
        action: Action,
        decl: &AccessDecl,
    ) -> Result<bool, PolicyError> {
        let principal = EntityUid::from_str(&format!(
            "Kiwi::User::{}",
            serde_json::Value::String(identity.principal.clone())
        ))
        .map_err(|e| PolicyError::Request(e.to_string()))?;
        let action_uid =
            EntityUid::from_str(action.uid()).map_err(|e| PolicyError::Request(e.to_string()))?;
        let resource = EntityUid::from_str(&format!(
            "Kiwi::Content::{}",
            serde_json::Value::String(resource_id(decl))
        ))
        .map_err(|e| PolicyError::Request(e.to_string()))?;
        let context = Context::from_json_value(
            json!({ "client": identity.client, "channel": identity.channel }),
            None,
        )
        .map_err(|e| PolicyError::Request(e.to_string()))?;
        let request = Request::new(principal, action_uid, resource, context, None)
            .map_err(|e| PolicyError::Request(e.to_string()))?;
        let entities = self.entities(identity, decl)?;
        let response = self.authorizer.is_authorized(&request, &self.policies, &entities);
        Ok(response.decision() == Decision::Allow)
    }

    /// Whether the client's grant and the session's scope cover a label. A client the
    /// directory does not list has its default grant (none by default).
    fn scopes_allow(&self, identity: &Identity, label: &str) -> bool {
        let client_ok = self
            .directory
            .client_labels(&identity.client)
            .is_none_or(|l| l.iter().any(|x| x == label));
        let session_ok = identity
            .session_labels
            .as_ref()
            .is_none_or(|l| l.iter().any(|x| x == label));
        client_ok && session_ok
    }

    /// Whether `identity` may read content behind a whole access chain.
    pub fn allows_chain(&self, identity: &Identity, chain: &[AccessDecl]) -> Result<bool, PolicyError> {
        for decl in chain {
            if !self.scopes_allow(identity, &decl.label)
                || !self.cedar_allows(identity, Action::Read, decl)?
            {
                return Ok(false);
            }
        }
        Ok(!chain.is_empty())
    }

    /// The classes of `classes` (each with its access chain) that `identity` may read,
    /// in the order given. Callers cache the answer per governance version.
    pub fn allowed_classes(
        &self,
        classes: &[(ClassId, Vec<AccessDecl>)],
        identity: &Identity,
    ) -> Result<Vec<ClassId>, PolicyError> {
        let mut allowed = Vec::new();
        for (id, chain) in classes {
            if self.allows_chain(identity, chain)? {
                allowed.push(*id);
            }
        }
        Ok(allowed)
    }

    /// Whether the policy alone (no client grant, no session limit) lets the principal
    /// of `identity` do `action` on content behind `chain`; `kiwi policy test` checks
    /// this for cases that name no client. Writes also need the read.
    pub fn user_allows(
        &self,
        identity: &Identity,
        action: Action,
        chain: &[AccessDecl],
    ) -> Result<bool, PolicyError> {
        for decl in chain {
            if !self.cedar_allows(identity, Action::Read, decl)?
                || (action != Action::Read && !self.cedar_allows(identity, action, decl)?)
            {
                return Ok(false);
            }
        }
        Ok(!chain.is_empty())
    }

    /// Whether `identity` may propose, or merge without review, a change to content
    /// declared `chain` (it must also be able to read it).
    pub fn allows_write(
        &self,
        identity: &Identity,
        action: Action,
        chain: &[AccessDecl],
    ) -> Result<bool, PolicyError> {
        if !self.allows_chain(identity, chain)? {
            return Ok(false);
        }
        for decl in chain {
            if !self.cedar_allows(identity, action, decl)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Governance over plugins (an embedder, a reranker): a plugin is the principal
    /// `Kiwi::User::"plugin:<name>"` acting through the client `plugin`, on the
    /// `network` channel when it sends content off the machine, else `local`.
    pub fn plugin_allows(&self, name: &str, network: bool, chain: &[AccessDecl]) -> bool {
        let identity = Identity::new(
            format!("plugin:{name}"),
            PLUGIN_CLIENT,
            if network { "network" } else { "local" },
        );
        !chain.is_empty()
            && chain
                .iter()
                .all(|decl| self.cedar_allows(&identity, Action::Read, decl).unwrap_or(false))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    const POLICY: &str = r#"
permit (principal, action == Kiwi::Action::"read", resource) when { resource.label == "public" };
permit (principal in Kiwi::Group::"staff", action == Kiwi::Action::"read", resource) when { resource.label == "internal" };
permit (principal, action == Kiwi::Action::"read", resource) when { context.client == "plugin" && context.channel == "local" };
"#;

    fn gate() -> PolicyGate {
        let directory = Directory::parse(
            "principals:\n  - id: alice\n    groups: [staff]\nclients:\n  - id: claude-code\n  - id: narrow\n    labels: [public]\n",
        )
        .unwrap();
        PolicyGate::new(POLICY, directory).unwrap()
    }

    #[test]
    fn chains_need_every_declaration() {
        let gate = gate();
        let alice = Identity::new("alice", "claude-code", "stdio");
        let internal = AccessDecl::new("internal", Vec::new());
        let secret = AccessDecl::new("confidential", ["finance".to_owned()]);
        assert!(
            gate.allows_chain(&alice, std::slice::from_ref(&internal))
                .unwrap()
        );
        assert!(!gate.allows_chain(&alice, &[internal.clone(), secret]).unwrap());
        assert!(
            !gate.allows_chain(&alice, &[]).unwrap(),
            "an empty chain is denied"
        );
        let narrow = Identity::new("alice", "narrow", "stdio");
        assert!(
            !gate
                .allows_chain(&narrow, std::slice::from_ref(&internal))
                .unwrap(),
            "client grant"
        );
        let mut session = alice.clone();
        session.session_labels = Some(vec!["public".into()]);
        assert!(
            !gate
                .allows_chain(&session, std::slice::from_ref(&internal))
                .unwrap(),
            "session scope"
        );
        // A client the directory does not list, a credential that names no client, and
        // a dynamically registered client read nothing: their default grants are empty.
        let public = [AccessDecl::new("public", Vec::new())];
        for client in [
            "unlisted-client",
            crate::directory::UNIDENTIFIED_CLIENT,
            crate::directory::DYNAMIC_CLIENT,
        ] {
            let stranger = Identity::new("alice", client, "http");
            assert!(!gate.allows_chain(&stranger, &public).unwrap(), "{client}");
            assert!(
                !gate
                    .allows_chain(&stranger, std::slice::from_ref(&internal))
                    .unwrap()
            );
        }
        assert!(gate.user_allows(&alice, Action::Read, &[internal]).unwrap());
    }

    #[test]
    fn network_plugins_read_public_only() {
        let gate = gate();
        let internal = [AccessDecl::new("internal", Vec::new())];
        let public = [AccessDecl::new("public", Vec::new())];
        assert!(gate.plugin_allows("p", false, &internal));
        assert!(!gate.plugin_allows("p", true, &internal));
        assert!(gate.plugin_allows("p", true, &public));
    }

    #[test]
    fn allowed_classes_follow_their_chains() {
        let gate = gate();
        let chains = [
            vec![AccessDecl::new("public", Vec::new())],
            vec![AccessDecl::new("internal", Vec::new())],
            vec![
                AccessDecl::new("internal", Vec::new()),
                AccessDecl::new("confidential", ["finance".to_owned()]),
            ],
        ];
        let classes: Vec<(ClassId, Vec<AccessDecl>)> =
            chains.iter().map(|c| (ClassId::of_chain(c), c.clone())).collect();
        let alice = Identity::new("alice", "claude-code", "stdio");
        assert_eq!(
            gate.allowed_classes(&classes, &alice).unwrap(),
            vec![classes[0].0, classes[1].0]
        );
        let carl = Identity::new("carl", "claude-code", "stdio");
        assert_eq!(gate.allowed_classes(&classes, &carl).unwrap(), vec![classes[0].0]);
    }

    #[test]
    fn policies_must_validate_against_the_schema() {
        let directory = Directory::default();
        // The 0.2 context key: a `forbid` on it would never match, so it is refused.
        let old = r#"forbid (principal, action, resource) when { context.agent == "untrusted" };"#;
        let err = PolicyGate::new(old, directory.clone()).unwrap_err();
        assert!(matches!(err, PolicyError::Invalid(_)), "{err}");
        for bad in [
            r#"permit (principal, action, resource) when { resource.owner == "x" };"#,
            r#"permit (principal, action == Kiwi::Action::"delete", resource);"#,
            r#"permit (principal, action, resource) when { principal.groups == "eng" };"#,
        ] {
            assert!(PolicyGate::new(bad, directory.clone()).is_err(), "{bad}");
        }
        assert!(PolicyGate::new(POLICY, directory).is_ok());
    }
}
