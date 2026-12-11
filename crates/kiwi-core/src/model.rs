//! The knowledge model shared by the compiler, the index, lint and the engine:
//! access declarations, document metadata, token counts, symbolic edges, lookup-key
//! kinds and lint findings, each with its canonical encoding.

use serde::{Deserialize, Serialize};

use crate::codec::{Reader, Writer};
use crate::error::{KiwiError, Result};

/// One access declaration: a sensitivity label and the groups it is limited to.
///
/// An empty `groups` list means "everyone allowed to see this label".
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct AccessDecl {
    /// Sensitivity label, e.g. `public`, `internal`, `confidential`, `restricted`.
    pub label: String,
    /// Groups the content is limited to, sorted and deduplicated.
    pub groups: Vec<String>,
}

impl AccessDecl {
    /// Builds a declaration with sorted, deduplicated groups.
    pub fn new(label: impl Into<String>, groups: impl IntoIterator<Item = String>) -> Self {
        let mut groups: Vec<String> = groups.into_iter().collect();
        groups.sort();
        groups.dedup();
        Self {
            label: label.into(),
            groups,
        }
    }
}

/// Document metadata taken from frontmatter (the owner falling back to `KIWIOWNERS`);
/// every atom of a document inherits it.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Meta {
    /// `vision`, `prd`, `rfc`, `adr`, `runbook`, `standard`, `glossary` or a corpus's
    /// own type, folded to lowercase.
    pub doc_type: String,
    /// `draft`, `review`, `approved` or `deprecated`.
    pub status: String,
    /// Owning team or person: the frontmatter `owner`, or else the `owner=` of the last
    /// matching `KIWIOWNERS` line that names one.
    pub owner: Option<String>,
    /// Date (`YYYY-MM-DD`) by which the document must be reviewed again.
    pub review_by: Option<String>,
    /// Tags, folded, sorted and deduplicated.
    pub tags: Vec<String>,
    /// The frontmatter `summary`, used as the L1 of the document root.
    pub summary: Option<String>,
}

impl Meta {
    /// Writes the metadata.
    pub fn encode(&self, w: &mut Writer) {
        w.str(&self.doc_type);
        w.str(&self.status);
        w.opt_str(self.owner.as_deref());
        w.opt_str(self.review_by.as_deref());
        w.strs(&self.tags);
        w.opt_str(self.summary.as_deref());
    }

    /// Reads metadata written by [`Meta::encode`].
    pub fn decode(r: &mut Reader<'_>) -> Result<Self> {
        Ok(Self {
            doc_type: r.string()?,
            status: r.string()?,
            owner: r.opt_string()?,
            review_by: r.opt_string()?,
            tags: r.strings()?,
            summary: r.opt_string()?,
        })
    }
}

/// Token counts of one atom, precomputed at build time (`cl100k`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Tokens {
    /// Tokens of the L0 line (title with breadcrumb).
    pub l0: u32,
    /// Tokens of the L1 abstract.
    pub l1: u32,
    /// Tokens of the L2 full text.
    pub l2: u32,
    /// Tokens of the atom id itself.
    pub id: u32,
}

impl Tokens {
    /// Writes the counts.
    pub fn encode(&self, w: &mut Writer) {
        for value in [self.l0, self.l1, self.l2, self.id] {
            w.varint(u64::from(value));
        }
    }

    /// Reads counts written by [`Tokens::encode`].
    pub fn decode(r: &mut Reader<'_>) -> Result<Self> {
        Ok(Self {
            l0: r.varint_u32()?,
            l1: r.varint_u32()?,
            l2: r.varint_u32()?,
            id: r.varint_u32()?,
        })
    }
}

/// The kinds of typed edges between atoms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum EdgeKind {
    /// An RFC implements a PRD.
    Implements,
    /// A document replaces an older one.
    Supersedes,
    /// A document was decided by an ADR.
    DecidedBy,
    /// A document depends on another.
    DependsOn,
    /// A section mentions or links to another document.
    Mentions,
    /// A document governs a code path (an external target).
    Code,
    /// A document changes part of another without replacing it.
    Amends,
    /// A document names a later one that amends it (the other side of [`Amends`]).
    ///
    /// [`Amends`]: EdgeKind::Amends
    AmendedBy,
}

impl EdgeKind {
    /// All kinds in their stable order.
    pub const ALL: [EdgeKind; 8] = [
        EdgeKind::Implements,
        EdgeKind::Supersedes,
        EdgeKind::DecidedBy,
        EdgeKind::DependsOn,
        EdgeKind::Mentions,
        EdgeKind::Code,
        EdgeKind::Amends,
        EdgeKind::AmendedBy,
    ];

    /// The stable byte stored in segments.
    pub fn as_u8(self) -> u8 {
        match self {
            EdgeKind::Implements => 0,
            EdgeKind::Supersedes => 1,
            EdgeKind::DecidedBy => 2,
            EdgeKind::DependsOn => 3,
            EdgeKind::Mentions => 4,
            EdgeKind::Code => 5,
            EdgeKind::Amends => 6,
            EdgeKind::AmendedBy => 7,
        }
    }

    /// Decodes a stored byte.
    pub fn from_u8(value: u8) -> Option<Self> {
        Self::ALL.get(value as usize).copied()
    }

    /// The name used in frontmatter and in tool output.
    pub fn name(self) -> &'static str {
        match self {
            EdgeKind::Implements => "implements",
            EdgeKind::Supersedes => "supersedes",
            EdgeKind::DecidedBy => "decided_by",
            EdgeKind::DependsOn => "depends_on",
            EdgeKind::Mentions => "mentions",
            EdgeKind::Code => "code",
            EdgeKind::Amends => "amends",
            EdgeKind::AmendedBy => "amended_by",
        }
    }

    /// Parses a name used in frontmatter or tool input.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }
}

/// How the target of a symbolic edge resolves against the snapshot's keys.
///
/// Edges are stored with their target written as a folded lookup key, never as a
/// position, so a segment's edges never change when another document changes; they
/// resolve when read (a query, a lint rule) against the keys of the live documents.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ResolveMode {
    /// A frontmatter reference: the key names a document (its path or its `id`); it
    /// resolves to the document's root atom. Unresolved, it is a broken reference.
    Document,
    /// A Markdown link: the key names an atom (its id or an alias), else a document.
    /// Unresolved, it is a broken link.
    Link,
    /// A document id written in the text (`ADR-005`): it resolves like
    /// [`ResolveMode::Document`], and when it resolves nowhere it is no edge at all.
    Mention,
    /// A target that never resolves: a `code` glob, or a relative link that leaves the
    /// corpus (a broken link).
    External,
}

impl ResolveMode {
    /// The stable byte stored in segments.
    pub fn as_u8(self) -> u8 {
        match self {
            ResolveMode::Document => 0,
            ResolveMode::Link => 1,
            ResolveMode::Mention => 2,
            ResolveMode::External => 3,
        }
    }

    /// Decodes a stored byte.
    pub fn from_u8(value: u8) -> Result<Self> {
        Ok(match value {
            0 => ResolveMode::Document,
            1 => ResolveMode::Link,
            2 => ResolveMode::Mention,
            3 => ResolveMode::External,
            other => return Err(KiwiError::Corrupt(format!("resolve mode {other}"))),
        })
    }
}

/// A typed edge whose target is a lookup key, resolved when read.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SymEdge {
    /// The source atom's index within its document.
    pub from: u32,
    /// The edge kind.
    pub kind: EdgeKind,
    /// How the target resolves.
    pub mode: ResolveMode,
    /// The folded lookup key of the target (empty for [`ResolveMode::External`]).
    pub key: String,
    /// The target as written (a reference, a corpus path, a code glob), shown when it
    /// does not resolve.
    pub target: String,
}

impl SymEdge {
    /// Writes the edge.
    pub fn encode(&self, w: &mut Writer) {
        w.varint(u64::from(self.from));
        w.u8(self.kind.as_u8());
        w.u8(self.mode.as_u8());
        w.str(&self.key);
        w.str(&self.target);
    }

    /// Reads an edge written by [`SymEdge::encode`].
    pub fn decode(r: &mut Reader<'_>) -> Result<Self> {
        let from = r.varint_u32()?;
        let kind = r.u8()?;
        let kind = EdgeKind::from_u8(kind).ok_or_else(|| KiwiError::Corrupt(format!("edge kind {kind}")))?;
        let mode = ResolveMode::from_u8(r.u8()?)?;
        Ok(Self {
            from,
            kind,
            mode,
            key: r.string()?,
            target: r.string()?,
        })
    }
}

/// A glossary term defined by one atom of a `type: glossary` document.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct GlossaryDef {
    /// The term as written.
    pub term: String,
    /// Its aliases as written.
    pub aliases: Vec<String>,
    /// The defining atom's index within its document.
    pub atom: u32,
}

impl GlossaryDef {
    /// Writes the definition.
    pub fn encode(&self, w: &mut Writer) {
        w.str(&self.term);
        w.strs(&self.aliases);
        w.varint(u64::from(self.atom));
    }

    /// Reads a definition written by [`GlossaryDef::encode`].
    pub fn decode(r: &mut Reader<'_>) -> Result<Self> {
        Ok(Self {
            term: r.string()?,
            aliases: r.strings()?,
            atom: r.varint_u32()?,
        })
    }
}

/// Bit flags describing why a key is in the exact-match dictionary.
pub mod key_kind {
    /// An atom id or alias.
    pub const ATOM_ID: u8 = 1;
    /// A document id from frontmatter (`RFC-042`) or a document path.
    pub const DOC_ID: u8 = 2;
    /// A document title.
    pub const TITLE: u8 = 4;
    /// A glossary term or alias.
    pub const TERM: u8 = 8;
    /// A section heading.
    pub const HEADING: u8 = 16;
    /// The kinds that name exactly one atom across the snapshot.
    pub const IDS: u8 = ATOM_ID | DOC_ID;
}

/// How serious a lint finding is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// Something is broken (`kiwi lint` and `kiwi check` exit with 1).
    Error,
    /// Something deserves attention.
    Warning,
}

/// A dependency key of a lint finding: when a change touches it, the finding's subject
/// is evaluated again.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "on", content = "key")]
pub enum Dep {
    /// The document at this path: its metadata, keys and edges.
    Doc(String),
    /// What this folded key resolves to.
    Key(String),
    /// The edges that target this folded key.
    Incoming(String),
    /// The glossary definitions of this folded term.
    Term(String),
}

impl Dep {
    fn encode(&self, w: &mut Writer) {
        let (tag, value) = match self {
            Dep::Doc(v) => (0, v),
            Dep::Key(v) => (1, v),
            Dep::Incoming(v) => (2, v),
            Dep::Term(v) => (3, v),
        };
        w.u8(tag);
        w.str(value);
    }

    fn decode(r: &mut Reader<'_>) -> Result<Self> {
        let tag = r.u8()?;
        let value = r.string()?;
        Ok(match tag {
            0 => Dep::Doc(value),
            1 => Dep::Key(value),
            2 => Dep::Incoming(value),
            3 => Dep::Term(value),
            other => return Err(KiwiError::Corrupt(format!("dependency tag {other}"))),
        })
    }
}

/// One lint finding, with the document it is about and the keys it depends on.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Finding {
    /// Error or warning.
    pub severity: Severity,
    /// The rule, e.g. `broken-link`.
    pub rule: String,
    /// The atom the finding is about.
    pub id: String,
    /// What is wrong.
    pub message: String,
    /// The path of the document the finding is about (its subject).
    pub subject: String,
    /// The dependency keys of the rule that produced it, sorted.
    pub deps: Vec<Dep>,
}

impl Finding {
    /// Writes the finding.
    pub fn encode(&self, w: &mut Writer) {
        w.u8(match self.severity {
            Severity::Error => 0,
            Severity::Warning => 1,
        });
        w.str(&self.rule);
        w.str(&self.id);
        w.str(&self.message);
        w.str(&self.subject);
        w.varint(self.deps.len() as u64);
        for dep in &self.deps {
            dep.encode(w);
        }
    }

    /// Reads a finding written by [`Finding::encode`].
    pub fn decode(r: &mut Reader<'_>) -> Result<Self> {
        let severity = match r.u8()? {
            0 => Severity::Error,
            1 => Severity::Warning,
            other => return Err(KiwiError::Corrupt(format!("severity {other}"))),
        };
        let rule = r.string()?;
        let id = r.string()?;
        let message = r.string()?;
        let subject = r.string()?;
        let count = r.count()?;
        let mut deps = Vec::with_capacity(count);
        for _ in 0..count {
            deps.push(Dep::decode(r)?);
        }
        Ok(Self {
            severity,
            rule,
            id,
            message,
            subject,
            deps,
        })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn edge_kind_round_trips() {
        for kind in EdgeKind::ALL {
            assert_eq!(EdgeKind::from_u8(kind.as_u8()), Some(kind));
            assert_eq!(EdgeKind::parse(kind.name()), Some(kind));
        }
        assert_eq!(EdgeKind::from_u8(42), None);
    }

    #[test]
    fn access_decl_sorts_groups() {
        let decl = AccessDecl::new("internal", ["b".to_owned(), "a".to_owned(), "a".to_owned()]);
        assert_eq!(decl.groups, vec!["a", "b"]);
    }

    #[test]
    fn records_round_trip() {
        let edge = SymEdge {
            from: 3,
            kind: EdgeKind::Supersedes,
            mode: ResolveMode::Document,
            key: "adr-001".into(),
            target: "ADR-001".into(),
        };
        let finding = Finding {
            severity: Severity::Warning,
            rule: "missing-owner".into(),
            id: "a/b".into(),
            message: "m".into(),
            subject: "a/b".into(),
            deps: vec![Dep::Doc("a/b".into()), Dep::Incoming("adr-001".into())],
        };
        let meta = Meta {
            doc_type: "adr".into(),
            status: "approved".into(),
            owner: Some("@x".into()),
            review_by: None,
            tags: vec!["t".into()],
            summary: Some("s".into()),
        };
        let mut w = Writer::new();
        edge.encode(&mut w);
        finding.encode(&mut w);
        meta.encode(&mut w);
        let bytes = w.into_bytes();
        let mut r = Reader::new(&bytes);
        assert_eq!(SymEdge::decode(&mut r).unwrap(), edge);
        assert_eq!(Finding::decode(&mut r).unwrap(), finding);
        assert_eq!(Meta::decode(&mut r).unwrap(), meta);
        r.finish("records").unwrap();
    }
}
