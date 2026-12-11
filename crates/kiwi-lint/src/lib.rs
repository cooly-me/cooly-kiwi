//! Kiwi lint: the corpus rules, each finding carrying the dependency keys of the rule
//! that produced it.
//!
//! Lint is state per snapshot. Every rule is evaluated for one *subject* document at a
//! time, as a pure function of the snapshot read through a [`LintSource`]; its findings
//! name the keys they depend on ([`Dep`]):
//!
//! | Rule | Severity | Subject | Depends on |
//! | --- | --- | --- | --- |
//! | `broken-link` | error | the linking document | itself, each link's target key |
//! | `broken-reference` | error | the referring document | itself, each reference's key |
//! | `missing-owner`, `missing-summary` | warning | the document | itself |
//! | `review-overdue` | warning | the document | itself and the snapshot date: rescanned every snapshot |
//! | `conflicting-decisions` | warning | the superseded document | itself, the edges that target its keys, its successors |
//! | `deprecated-without-successor` | warning | the document | itself, the edges that target its keys |
//! | `amendment-unmatched` | warning | the amending (or amended) side | itself, the target key, the other side |
//! | `duplicate-term` | error | each defining document | itself, the term |
//!
//! A change re-evaluates only the subjects whose keys it touches (the engine finds them
//! through the snapshot's key dictionary, reverse-edge table and the findings' own
//! dependency keys); `review-overdue` rescans document metadata, which the manifest
//! holds, at every snapshot. Lint never blocks publishing.

#![cfg_attr(test, allow(clippy::unwrap_used))]

use std::collections::{BTreeMap, BTreeSet};

use kiwi_core::Result;
use kiwi_core::model::{Dep, EdgeKind, Finding, Meta, ResolveMode, Severity, SymEdge};
use kiwi_core::text;

/// What lint needs to know about one live document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LintDoc {
    /// Path without `.md`; also the id of its root atom.
    pub path: String,
    /// The frontmatter `id`.
    pub doc_id: Option<String>,
    /// Metadata.
    pub meta: Meta,
    /// Outgoing edges, each with the id of its source atom.
    pub edges: Vec<(String, SymEdge)>,
    /// Glossary definitions: the defining atom's id, the term and its aliases.
    pub terms: Vec<(String, String, Vec<String>)>,
}

impl LintDoc {
    /// The folded keys that name this document: its path and its `id`.
    pub fn doc_keys(&self) -> BTreeSet<String> {
        std::iter::once(text::key(&self.path))
            .chain(self.doc_id.iter().map(|id| text::key(id)))
            .collect()
    }
}

/// The atom a key resolved to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    /// The path of its document.
    pub path: String,
    /// The atom's id.
    pub atom: String,
}

/// An edge that targets a key, with where it comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncomingEdge {
    /// The path of the source document.
    pub path: String,
    /// The edge.
    pub edge: SymEdge,
}

/// The snapshot as lint reads it: live documents only.
pub trait LintSource {
    /// The live document at `path`.
    fn doc(&self, path: &str) -> Result<Option<LintDoc>>;
    /// The live atom that `key` names under `mode`: for [`ResolveMode::Document`] and
    /// [`ResolveMode::Mention`] a document (path or `id`), for [`ResolveMode::Link`] an
    /// atom id or alias, else a document; [`ResolveMode::External`] never resolves.
    fn resolve(&self, key: &str, mode: ResolveMode) -> Result<Option<Resolved>>;
    /// The live edges whose target key is `key`.
    fn incoming(&self, key: &str) -> Result<Vec<IncomingEdge>>;
    /// The live atoms that define the folded term `key`, as `(path, atom id)`.
    fn definers(&self, key: &str) -> Result<Vec<(String, String)>>;
}

fn finding(
    severity: Severity,
    rule: &str,
    id: &str,
    message: String,
    subject: &str,
    deps: Vec<Dep>,
) -> Finding {
    Finding {
        severity,
        rule: rule.to_owned(),
        id: id.to_owned(),
        message,
        subject: subject.to_owned(),
        deps,
    }
}

/// Every finding of the subject at `path` except `review-overdue`, sorted, with
/// findings that differ only in their dependency keys merged. A path with no live
/// document has none.
pub fn evaluate(source: &dyn LintSource, path: &str) -> Result<Vec<Finding>> {
    let Some(doc) = source.doc(path)? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    let me = || Dep::Doc(doc.path.clone());
    let root = doc.path.as_str();

    // Broken links and references.
    for (atom, edge) in &doc.edges {
        let resolved = match edge.mode {
            ResolveMode::External => None,
            mode => source.resolve(&edge.key, mode)?,
        };
        if resolved.is_some() {
            continue;
        }
        let deps = vec![me(), Dep::Key(edge.key.clone())];
        match (edge.kind, edge.mode) {
            (EdgeKind::Code, _) | (_, ResolveMode::Mention) => {}
            (EdgeKind::Mentions, _) => out.push(finding(
                Severity::Error,
                "broken-link",
                atom,
                format!("link to `{}` resolves to no document or section", edge.target),
                root,
                deps,
            )),
            (kind, _) => out.push(finding(
                Severity::Error,
                "broken-reference",
                atom,
                format!("`{}: {}` names no document", kind.name(), edge.target),
                root,
                deps,
            )),
        }
    }

    if doc.meta.owner.is_none() {
        out.push(finding(
            Severity::Warning,
            "missing-owner",
            root,
            "no `owner` in frontmatter and no `owner=` in KIWIOWNERS".into(),
            root,
            vec![me()],
        ));
    }
    if doc.meta.summary.is_none() {
        out.push(finding(
            Severity::Warning,
            "missing-summary",
            root,
            "no `summary` in frontmatter; L1 falls back to the first sentence".into(),
            root,
            vec![me()],
        ));
    }

    // Successors: documents whose `supersedes` names one of this document's keys.
    let keys = doc.doc_keys();
    let mut successors: BTreeSet<String> = BTreeSet::new();
    for key in &keys {
        for incoming in source.incoming(key)? {
            if incoming.edge.kind == EdgeKind::Supersedes {
                successors.insert(incoming.path);
            }
        }
    }
    let incoming_deps = || -> Vec<Dep> {
        let mut deps = vec![me()];
        deps.extend(keys.iter().map(|k| Dep::Incoming(k.clone())));
        deps
    };
    if successors.is_empty() {
        if doc.meta.status == "deprecated" {
            out.push(finding(
                Severity::Warning,
                "deprecated-without-successor",
                root,
                "deprecated but nothing supersedes it".into(),
                root,
                incoming_deps(),
            ));
        }
    } else {
        let mut deps = incoming_deps();
        deps.extend(successors.iter().map(|p| Dep::Doc(p.clone())));
        if doc.meta.status != "deprecated" {
            out.push(finding(
                Severity::Warning,
                "conflicting-decisions",
                root,
                format!("superseded but still `{}`; mark it deprecated", doc.meta.status),
                root,
                deps.clone(),
            ));
        }
        let mut approved = Vec::new();
        for successor in &successors {
            if let Some(other) = source.doc(successor)?
                && other.meta.status == "approved"
            {
                approved.push(successor.as_str());
            }
        }
        if approved.len() > 1 {
            out.push(finding(
                Severity::Warning,
                "conflicting-decisions",
                root,
                format!(
                    "superseded by several approved documents: {}",
                    approved.join(", ")
                ),
                root,
                deps,
            ));
        }
    }

    // Amendments: each declared side needs the other.
    for (_, edge) in &doc.edges {
        let (converse, other) = match edge.kind {
            EdgeKind::Amends => (EdgeKind::AmendedBy, "amended_by"),
            EdgeKind::AmendedBy => (EdgeKind::Amends, "amends"),
            _ => continue,
        };
        let Some(target) = source.resolve(&edge.key, ResolveMode::Document)? else {
            continue;
        };
        let answered = match source.doc(&target.path)? {
            Some(t) => t
                .edges
                .iter()
                .any(|(_, back)| back.kind == converse && keys.contains(&back.key)),
            None => false,
        };
        if !answered {
            out.push(finding(
                Severity::Warning,
                "amendment-unmatched",
                root,
                format!(
                    "`{}` names {}, whose `{other}` does not name this document",
                    edge.kind.name(),
                    target.atom
                ),
                root,
                vec![me(), Dep::Key(edge.key.clone()), Dep::Doc(target.path.clone())],
            ));
        }
    }

    // Terms defined twice.
    for (atom, term, aliases) in &doc.terms {
        for name in std::iter::once(term).chain(aliases) {
            let key = text::key(name);
            let mut ids: BTreeSet<String> = source.definers(&key)?.into_iter().map(|(_, id)| id).collect();
            ids.insert(atom.clone());
            if ids.len() > 1 {
                let others: Vec<&str> = ids.iter().filter(|o| *o != atom).map(String::as_str).collect();
                out.push(finding(
                    Severity::Error,
                    "duplicate-term",
                    atom,
                    format!("`{key}` is also defined by {}", others.join(", ")),
                    root,
                    vec![me(), Dep::Term(key.clone())],
                ));
            }
        }
    }
    Ok(merge(out))
}

/// The `review-overdue` finding of a document due for review before the snapshot date.
pub fn review_overdue(path: &str, review_by: Option<&str>, as_of: &str) -> Option<Finding> {
    let review_by = review_by?;
    (review_by < as_of).then(|| {
        finding(
            Severity::Warning,
            "review-overdue",
            path,
            format!("review was due {review_by} (snapshot date {as_of})"),
            path,
            vec![Dep::Doc(path.to_owned())],
        )
    })
}

/// Sorts findings and merges those that differ only in their dependency keys (two
/// references that resolve alike give one finding, depending on both keys).
pub fn merge(findings: Vec<Finding>) -> Vec<Finding> {
    let mut merged: BTreeMap<(Severity, String, String, String, String), BTreeSet<Dep>> = BTreeMap::new();
    for f in findings {
        merged
            .entry((f.severity, f.rule, f.id, f.message, f.subject))
            .or_default()
            .extend(f.deps);
    }
    let mut out: Vec<Finding> = merged
        .into_iter()
        .map(|((severity, rule, id, message, subject), deps)| Finding {
            severity,
            rule,
            id,
            message,
            subject,
            deps: deps.into_iter().collect(),
        })
        .collect();
    out.sort();
    out
}

/// Whether a finding depends on any of `changed`.
pub fn touches(finding: &Finding, changed: &BTreeSet<Dep>) -> bool {
    finding.deps.iter().any(|dep| changed.contains(dep))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A snapshot held in memory, resolving keys as the engine does.
    #[derive(Default)]
    struct Snapshot {
        docs: BTreeMap<String, LintDoc>,
    }

    impl Snapshot {
        fn add(&mut self, path: &str, id: Option<&str>, status: &str, edges: &[(EdgeKind, &str)]) {
            self.docs.insert(
                path.into(),
                LintDoc {
                    path: path.into(),
                    doc_id: id.map(str::to_owned),
                    meta: Meta {
                        status: status.into(),
                        owner: Some("@o".into()),
                        summary: Some("s".into()),
                        ..Meta::default()
                    },
                    edges: edges
                        .iter()
                        .map(|(kind, target)| {
                            (
                                path.to_owned(),
                                SymEdge {
                                    from: 0,
                                    kind: *kind,
                                    mode: ResolveMode::Document,
                                    key: text::key(target),
                                    target: (*target).to_owned(),
                                },
                            )
                        })
                        .collect(),
                    terms: Vec::new(),
                },
            );
        }
    }

    impl LintSource for Snapshot {
        fn doc(&self, path: &str) -> Result<Option<LintDoc>> {
            Ok(self.docs.get(path).cloned())
        }

        fn resolve(&self, key: &str, _mode: ResolveMode) -> Result<Option<Resolved>> {
            Ok(self
                .docs
                .values()
                .find(|d| d.doc_keys().contains(key))
                .map(|d| Resolved {
                    path: d.path.clone(),
                    atom: d.path.clone(),
                }))
        }

        fn incoming(&self, key: &str) -> Result<Vec<IncomingEdge>> {
            Ok(self
                .docs
                .values()
                .flat_map(|d| {
                    d.edges
                        .iter()
                        .filter(|(_, e)| e.key == key)
                        .map(|(_, e)| IncomingEdge {
                            path: d.path.clone(),
                            edge: e.clone(),
                        })
                })
                .collect())
        }

        fn definers(&self, key: &str) -> Result<Vec<(String, String)>> {
            Ok(self
                .docs
                .values()
                .flat_map(|d| {
                    d.terms
                        .iter()
                        .filter(|(_, t, a)| std::iter::once(t).chain(a).any(|n| text::key(n) == key))
                        .map(|(atom, _, _)| (d.path.clone(), atom.clone()))
                })
                .collect())
        }
    }

    fn rules(source: &Snapshot, path: &str) -> Vec<(String, String)> {
        evaluate(source, path)
            .unwrap()
            .into_iter()
            .map(|f| (f.rule, f.message))
            .collect()
    }

    #[test]
    fn decisions_and_amendments() {
        let mut s = Snapshot::default();
        s.add(
            "adr/1",
            Some("ADR-1"),
            "approved",
            &[(EdgeKind::AmendedBy, "ADR-2")],
        );
        s.add(
            "adr/2",
            Some("ADR-2"),
            "approved",
            &[(EdgeKind::Amends, "ADR-1"), (EdgeKind::Supersedes, "ADR-1")],
        );
        s.add(
            "adr/3",
            Some("ADR-3"),
            "approved",
            &[(EdgeKind::Supersedes, "adr/1"), (EdgeKind::Amends, "ADR-9")],
        );
        s.add("adr/4", None, "deprecated", &[]);
        assert_eq!(
            rules(&s, "adr/1"),
            vec![
                (
                    "conflicting-decisions".into(),
                    "superseded but still `approved`; mark it deprecated".into()
                ),
                (
                    "conflicting-decisions".into(),
                    "superseded by several approved documents: adr/2, adr/3".into()
                ),
            ]
        );
        assert!(rules(&s, "adr/2").is_empty(), "both sides of the amendment agree");
        assert_eq!(
            rules(&s, "adr/3"),
            vec![(
                "broken-reference".into(),
                "`amends: ADR-9` names no document".into()
            )]
        );
        assert_eq!(
            rules(&s, "adr/4"),
            vec![(
                "deprecated-without-successor".into(),
                "deprecated but nothing supersedes it".into()
            )]
        );
        let deps = &evaluate(&s, "adr/1").unwrap()[0].deps;
        assert!(deps.contains(&Dep::Incoming("adr-1".into())));
        assert!(
            deps.contains(&Dep::Doc("adr/3".into())),
            "a successor's status counts"
        );
    }

    #[test]
    fn two_keys_for_one_target_give_one_finding() {
        let mut s = Snapshot::default();
        s.add(
            "a",
            Some("A-1"),
            "approved",
            &[(EdgeKind::Amends, "B-1"), (EdgeKind::Amends, "b")],
        );
        s.add("b", Some("B-1"), "approved", &[]);
        let findings = evaluate(&s, "a").unwrap();
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].rule, "amendment-unmatched");
        assert!(findings[0].deps.contains(&Dep::Key("b".into())));
        assert!(findings[0].deps.contains(&Dep::Key("b-1".into())));
    }

    #[test]
    fn reviews_are_due_before_the_snapshot_date() {
        assert!(review_overdue("a", Some("2026-01-01"), "2026-06-01").is_some());
        assert!(review_overdue("a", Some("2026-06-01"), "2026-06-01").is_none());
        assert!(review_overdue("a", None, "2026-06-01").is_none());
    }
}
