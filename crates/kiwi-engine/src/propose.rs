//! Proposals: a change to the corpus, decided on what its author can see.
//!
//! A proposal names whole files, sections or frontmatter keys. Everything its author is
//! told (accepted or refused, every message, compile errors, lint findings, whether it
//! merges directly) is a function of the request and of the author's view alone: each
//! touched file is cut to the sections the author may read, the edits apply to that
//! view, the view is compiled and linted against the snapshot as the author sees it,
//! and permissions are decided per access chain on it. Only then are the real files
//! made ([`plan`]): each hidden section is put back after the visible section it
//! followed. A hidden section that would move, change or disappear, a real file that no
//! longer compiles, a hidden document replaced or deleted, and an id that clashes with
//! hidden content never change the answer: the proposal is marked for an owner's
//! review and the conflict goes to the audit notes.
//!
//! Permissions, per access chain:
//!
//! - every touched section needs `propose` on its chain before and after the change;
//! - it merges without review (`direct`) only when the author may `merge` every touched
//!   chain, creates no file and changes no access;
//! - a change of access also needs `merge` on the new chain, and always needs review.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;

use kiwi_compile::compile::SectionInfo;
use kiwi_compile::parse::split_frontmatter;
use kiwi_compile::{CompileConfig, CompiledDoc, compile_with_outline};
use kiwi_core::manifest::Manifest;
use kiwi_core::model::{AccessDecl, Finding, ResolveMode, key_kind};
use kiwi_core::text;
use kiwi_lint::{IncomingEdge, LintDoc, LintSource, Resolved, evaluate};
use kiwi_policy::{Action, Identity, KiwiOwners, PolicyGate};
use serde::Serialize;

use crate::governance::Governance;
use crate::io::BlockSource;
use crate::snapshot::SnapshotView;

/// One requested change.
#[derive(Debug, Clone, PartialEq)]
pub enum Edit {
    /// A new body for one section: its heading line is kept, its own content (up to
    /// its first subsection) is replaced.
    Section {
        /// The section's id (`path#anchor`), or a document's path or `id` for its root.
        id: String,
        /// The new body.
        body: String,
    },
    /// Frontmatter keys to set (a JSON `null` removes the key).
    Set {
        /// The file (with `.md`).
        path: String,
        /// The keys and their values.
        keys: BTreeMap<String, serde_json::Value>,
    },
    /// A file to create or replace.
    Write {
        /// The file (with `.md`).
        path: String,
        /// Its new content.
        content: String,
    },
    /// A file to delete.
    Delete {
        /// The file (with `.md`).
        path: String,
    },
}

/// A file a proposal reads at its base: the host supplies its text to [`plan`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Target {
    /// The file (with `.md`).
    pub file: String,
    /// Its blob id in the snapshot.
    pub blob: String,
}

/// One whole-file change to commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Change {
    /// The file (with `.md`).
    pub path: String,
    /// The complete new content; `None` deletes the file.
    pub content: Option<String>,
}

/// How a proposal merges, as decided on its author's view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Merge {
    /// The author may merge every touched section without review.
    Direct,
    /// A reviewer must approve it.
    Review,
}

/// A proposal checked against its author's permissions, ready to commit.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Proposal {
    /// The whole-file changes, hidden sections put back.
    pub changes: Vec<Change>,
    /// `direct` or `review`, decided on the author's view.
    pub merge: Merge,
    /// Lint findings of the changed documents on the proposed corpus as the author
    /// sees it.
    pub lint: Vec<Finding>,
    /// The change conflicts with content its author cannot see: an owner reviews it
    /// whatever `merge` says.
    pub owner_review: bool,
    /// The owners of the files in conflict, whose review is requested.
    pub review_owners: Vec<String>,
    /// The conflicts, for the audit log only: never shown to the author.
    pub notes: Vec<String>,
    /// Documents compiled to decide the proposal.
    pub compiled: usize,
}

/// Why a proposal was not prepared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProposeError {
    /// Refused; the message reveals nothing outside the author's view.
    Refused(String),
    /// Failed for a reason that may concern content the author cannot see: the author
    /// gets a generic answer, the message goes to the audit log.
    Failed(String),
}

impl std::fmt::Display for ProposeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(message) => write!(f, "{message}"),
            Self::Failed(_) => write!(f, "the proposal could not be prepared"),
        }
    }
}

type Planned<T> = Result<T, ProposeError>;

fn refused<T>(message: impl Into<String>) -> Planned<T> {
    Err(ProposeError::Refused(message.into()))
}

fn failed(error: impl std::fmt::Display) -> ProposeError {
    ProposeError::Failed(error.to_string())
}

/// What planning a proposal reads.
pub struct ProposeInput<'a> {
    /// The served manifest (the proposal's base).
    pub manifest: &'a Manifest,
    /// Its segments.
    pub blocks: &'a dyn BlockSource,
    /// Its governance.
    pub governance: &'a Governance,
    /// The author.
    pub identity: &'a Identity,
    /// The changes, in order.
    pub edits: &'a [Edit],
    /// The text at the base of every [`Target`] of the edits.
    pub files: &'a BTreeMap<String, String>,
}

/// Checks a change path: a relative Markdown path outside dot-directories, never the
/// root README and never `KIWIOWNERS`, at most 200 bytes.
pub fn check_path(path: &str) -> Planned<()> {
    let bad = |why: &str| refused(format!("change path `{path}`: {why}"));
    if path.is_empty() || path.starts_with('/') || path.contains('\\') {
        return bad("must be relative with forward slashes");
    }
    if path
        .split('/')
        .any(|p| p == ".." || p == "." || p.is_empty() || p.starts_with('.'))
    {
        return bad("must not contain `..`, `.` or hidden segments");
    }
    if !path.ends_with(".md") || path.len() <= 3 {
        return bad("only Markdown documents can be proposed");
    }
    if path.eq_ignore_ascii_case("README.md") {
        return bad("the root README is not a document of the corpus");
    }
    if path
        .split('/')
        .any(|part| part.eq_ignore_ascii_case("KIWIOWNERS"))
    {
        return bad("KIWIOWNERS is not changed through proposals");
    }
    if path.len() > 200 {
        return bad("too long");
    }
    Ok(())
}

fn doc_path(file: &str) -> &str {
    file.strip_suffix(".md").unwrap_or(file)
}

/// The caller's permissions, decided once per action and access chain.
struct Judge<'a> {
    gate: Option<&'a PolicyGate>,
    identity: &'a Identity,
    decided: RefCell<BTreeMap<(u8, Vec<AccessDecl>), bool>>,
}

impl<'a> Judge<'a> {
    fn new(gate: Option<&'a PolicyGate>, identity: &'a Identity) -> Self {
        Self {
            gate,
            identity,
            decided: RefCell::default(),
        }
    }

    fn decide(&self, action: Action, chain: &[AccessDecl]) -> Planned<bool> {
        let code = match action {
            Action::Read => 0,
            Action::Propose => 1,
            Action::Merge => 2,
        };
        if let Some(&known) = self.decided.borrow().get(&(code, chain.to_vec())) {
            return Ok(known);
        }
        // No policy denies everything.
        let allowed = match self.gate {
            None => false,
            Some(gate) => match action {
                Action::Read => gate.allows_chain(self.identity, chain),
                write => gate.allows_write(self.identity, write, chain),
            }
            .map_err(|e| failed(format!("policy: {e}")))?,
        };
        self.decided.borrow_mut().insert((code, chain.to_vec()), allowed);
        Ok(allowed)
    }

    fn read(&self, chain: &[AccessDecl]) -> Planned<bool> {
        self.decide(Action::Read, chain)
    }
}

/// The files the edits read at their base: every existing file they name, and the
/// file of every section they name. A section id that names nothing is left out (the
/// plan refuses it).
pub fn targets(
    manifest: &Manifest,
    blocks: &dyn BlockSource,
    edits: &[Edit],
) -> kiwi_core::Result<Vec<Target>> {
    let snapshot = SnapshotView::open(manifest, blocks)?;
    let mut files = BTreeSet::new();
    for edit in edits {
        match edit {
            Edit::Section { id, .. } => {
                if let Some((file, _)) = section_holder(&snapshot, id, &mut |_, _| Ok(true))? {
                    files.insert(file);
                }
            }
            Edit::Set { path, .. } | Edit::Write { path, .. } | Edit::Delete { path } => {
                files.insert(path.clone());
            }
        }
    }
    Ok(files
        .into_iter()
        .filter_map(|file| {
            manifest.doc(doc_path(&file)).map(|doc| Target {
                blob: doc.blob.clone(),
                file,
            })
        })
        .collect())
}

/// The live atom an id names (an atom id or alias, a document path or `id`) that
/// `visible` admits, as `(file, atom id)`.
fn section_holder(
    snapshot: &SnapshotView<'_>,
    id: &str,
    visible: &mut dyn FnMut(u32, u32) -> Planned<bool>,
) -> kiwi_core::Result<Option<(String, String)>> {
    let key = text::key(id);
    if key.is_empty() {
        return Ok(None);
    }
    for holder in snapshot.holders(&key)? {
        if holder.kinds & key_kind::IDS == 0 {
            continue;
        }
        let atom = snapshot.atom_row(holder.segment, holder.local)?;
        match visible(holder.segment, atom.class) {
            Ok(true) => {}
            Ok(false) | Err(_) => continue,
        }
        let doc = snapshot.doc_row(holder.segment, atom.doc)?;
        return Ok(Some((format!("{}.md", doc.path), atom.id)));
    }
    Ok(None)
}

/// Whether the caller reads atoms of a segment's class, cached per `(segment, class)`.
struct ClassView<'s, 'a> {
    snapshot: &'s SnapshotView<'a>,
    judge: &'s Judge<'s>,
    chains: RefCell<BTreeMap<u32, Vec<Vec<AccessDecl>>>>,
}

impl ClassView<'_, '_> {
    fn readable(&self, segment: u32, class: u32) -> Planned<bool> {
        if !self.chains.borrow().contains_key(&segment) {
            let classes = self
                .snapshot
                .reader(segment)
                .and_then(|r| r.classes())
                .map_err(failed)?;
            self.chains
                .borrow_mut()
                .insert(segment, classes.into_iter().map(|(_, chain)| chain).collect());
        }
        let chain = self
            .chains
            .borrow()
            .get(&segment)
            .and_then(|chains| chains.get(class as usize).cloned())
            .ok_or_else(|| failed("an atom names a class its segment lacks"))?;
        self.judge.read(&chain)
    }

    fn atom_readable(&self, segment: u32, local: u32) -> Planned<bool> {
        let atom = self.snapshot.atom_row(segment, local).map_err(failed)?;
        self.readable(segment, atom.class)
    }
}

/// A file's sections as pieces: the text before the first section, then each section
/// from its start to the next section's start.
fn pieces(len: usize, outline: &[SectionInfo]) -> (Range<usize>, Vec<Range<usize>>) {
    let first = outline.first().map_or(len, |s| s.start);
    let ranges = outline
        .iter()
        .enumerate()
        .map(|(i, s)| s.start..outline.get(i + 1).map_or(len, |next| next.start))
        .collect();
    (0..first, ranges)
}

type Signature<'s> = (u8, &'s str, &'s [AccessDecl], &'s str);

fn signature(section: &SectionInfo) -> Signature<'_> {
    (
        section.level,
        section.title.as_str(),
        section.chain.as_slice(),
        section.markdown.trim_end(),
    )
}

/// A file at the proposal's base.
struct Base {
    text: String,
    doc: CompiledDoc,
    outline: Vec<SectionInfo>,
    readable: Vec<bool>,
}

impl Base {
    fn root_readable(&self) -> bool {
        self.readable.first().copied().unwrap_or(false)
    }

    fn all_readable(&self) -> bool {
        self.readable.iter().all(|r| *r)
    }

    /// The file cut to the sections the caller reads.
    fn view(&self) -> String {
        let (prefix, ranges) = pieces(self.text.len(), &self.outline);
        let mut out = self.text[prefix].to_owned();
        for (range, readable) in ranges.into_iter().zip(&self.readable) {
            if *readable {
                out.push_str(&self.text[range]);
            }
        }
        out
    }

    /// The hidden pieces, each after the id of the visible section it followed.
    fn hidden(&self) -> Vec<(String, String, String)> {
        let (_, ranges) = pieces(self.text.len(), &self.outline);
        let mut anchor = String::new();
        let mut out = Vec::new();
        for (i, range) in ranges.into_iter().enumerate() {
            if self.readable[i] {
                anchor.clone_from(&self.outline[i].id);
            } else {
                out.push((
                    anchor.clone(),
                    self.outline[i].id.clone(),
                    self.text[range].to_owned(),
                ));
            }
        }
        out
    }
}

fn compile_text(
    file: &str,
    text: &str,
    owners: &KiwiOwners,
    config: &CompileConfig,
) -> kiwi_compile::Result<(CompiledDoc, Vec<SectionInfo>)> {
    compile_with_outline(file, text, &owners.defaults(file), config)
}

fn find_section<'s>(
    doc: &CompiledDoc,
    outline: &'s [SectionInfo],
    id: &str,
) -> Option<(usize, &'s SectionInfo)> {
    let key = text::key(id);
    let root = key == text::key(&doc.path) || doc.doc_id.as_deref().is_some_and(|d| text::key(d) == key);
    outline
        .iter()
        .enumerate()
        .find(|(i, s)| (root && *i == 0) || s.ids.iter().any(|x| text::key(x) == key))
}

/// Replaces a section's own content (from after its heading to its first subsection).
fn replace_body(text: &str, outline: &[SectionInfo], index: usize, body: &str) -> String {
    let section = &outline[index];
    let next = outline.get(index + 1).map(|s| s.start);
    let end = next.unwrap_or(text.len());
    let mut out = text[..section.content_start].to_owned();
    if section.level > 0 {
        if !out.ends_with('\n') {
            out.push('\n');
        }
        out.push('\n');
    }
    out.push_str(body.trim_matches('\n'));
    out.push('\n');
    if next.is_some() {
        out.push('\n');
    }
    out.push_str(&text[end..]);
    out
}

/// Sets frontmatter keys; a `null` removes one, an empty frontmatter is dropped.
fn set_keys(file: &str, text: &str, keys: &BTreeMap<String, serde_json::Value>) -> Planned<String> {
    let (yaml, body_start) =
        split_frontmatter(text).map_err(|e| ProposeError::Refused(format!("{file}: {e}")))?;
    let mut map: serde_yaml_ng::Mapping = match yaml {
        Some(range) if !text[range.clone()].trim().is_empty() => serde_yaml_ng::from_str(&text[range])
            .map_err(|e| ProposeError::Refused(format!("{file}: frontmatter: {e}")))?,
        _ => serde_yaml_ng::Mapping::new(),
    };
    for (key, value) in keys {
        let name = serde_yaml_ng::Value::String(key.clone());
        if value.is_null() {
            map.remove(&name);
        } else {
            let value = serde_yaml_ng::to_value(value)
                .map_err(|e| ProposeError::Refused(format!("{file}: {key}: {e}")))?;
            map.insert(name, value);
        }
    }
    let body = &text[body_start..];
    if map.is_empty() {
        return Ok(body.to_owned());
    }
    let yaml = serde_yaml_ng::to_string(&map).map_err(failed)?;
    Ok(format!("---\n{yaml}---\n{body}"))
}

/// What lint needs of one proposed document.
struct Proposed {
    lint: LintDoc,
    keys: BTreeMap<String, BTreeMap<u32, u8>>,
    atoms: Vec<String>,
}

fn proposed(doc: &CompiledDoc) -> Proposed {
    let atom_id = |i: u32| {
        doc.atoms
            .get(i as usize)
            .map(|a| a.id.clone())
            .unwrap_or_default()
    };
    let mut keys: BTreeMap<String, BTreeMap<u32, u8>> = BTreeMap::new();
    let mut add = |key: String, kind: u8, atom: u32| {
        if !key.is_empty() {
            *keys.entry(key).or_default().entry(atom).or_insert(0) |= kind;
        }
    };
    add(text::key(&doc.path), key_kind::DOC_ID, 0);
    if let Some(id) = &doc.doc_id {
        add(text::key(id), key_kind::DOC_ID, 0);
    }
    for (i, atom) in doc.atoms.iter().enumerate() {
        let i = i as u32;
        add(text::key(&atom.id), key_kind::ATOM_ID, i);
        for alias in &atom.aliases {
            add(text::key(alias), key_kind::ATOM_ID, i);
        }
    }
    for def in &doc.glossary {
        add(text::key(&def.term), key_kind::TERM, def.atom);
        for alias in &def.aliases {
            add(text::key(alias), key_kind::TERM, def.atom);
        }
    }
    Proposed {
        lint: LintDoc {
            path: doc.path.clone(),
            doc_id: doc.doc_id.clone(),
            meta: doc.meta.clone(),
            edges: doc.edges.iter().map(|e| (atom_id(e.from), e.clone())).collect(),
            terms: doc
                .glossary
                .iter()
                .map(|d| (atom_id(d.atom), d.term.clone(), d.aliases.clone()))
                .collect(),
        },
        keys,
        atoms: doc.atoms.iter().map(|a| a.id.clone()).collect(),
    }
}

/// The snapshot as the caller sees it with the proposal applied: changed documents are
/// their proposed views, and atoms the caller cannot read do not exist.
struct ViewLint<'s, 'a> {
    snapshot: &'s SnapshotView<'a>,
    classes: &'s ClassView<'s, 'a>,
    changed: &'s BTreeMap<String, Option<Proposed>>,
}

impl ViewLint<'_, '_> {
    fn check<T>(result: Planned<T>) -> kiwi_core::Result<T> {
        result.map_err(|e| match e {
            ProposeError::Refused(m) | ProposeError::Failed(m) => kiwi_core::KiwiError::InvalidInput(m),
        })
    }

    fn readable(&self, segment: u32, local: u32) -> kiwi_core::Result<bool> {
        Self::check(self.classes.atom_readable(segment, local))
    }
}

impl LintSource for ViewLint<'_, '_> {
    fn doc(&self, path: &str) -> kiwi_core::Result<Option<LintDoc>> {
        if let Some(changed) = self.changed.get(path) {
            return Ok(changed.as_ref().map(|p| p.lint.clone()));
        }
        let Some(entry) = self.snapshot.manifest().doc(path) else {
            return Ok(None);
        };
        if !self.readable(entry.segment, entry.first_atom)? {
            return Ok(None);
        }
        let Some(mut doc) = LintSource::doc(self.snapshot, path)? else {
            return Ok(None);
        };
        let mut visible = BTreeSet::new();
        for local in entry.first_atom..entry.first_atom + entry.atom_count {
            if self.readable(entry.segment, local)? {
                visible.insert(self.snapshot.atom_row(entry.segment, local)?.id);
            }
        }
        doc.edges.retain(|(atom, _)| visible.contains(atom));
        doc.terms.retain(|(atom, _, _)| visible.contains(atom));
        Ok(Some(doc))
    }

    fn resolve(&self, key: &str, mode: ResolveMode) -> kiwi_core::Result<Option<Resolved>> {
        let wanted = match mode {
            ResolveMode::Document | ResolveMode::Mention => key_kind::DOC_ID,
            ResolveMode::Link => key_kind::IDS,
            ResolveMode::External => return Ok(None),
        };
        if key.is_empty() {
            return Ok(None);
        }
        for (path, doc) in self.changed {
            if let Some(doc) = doc
                && let Some(atoms) = doc.keys.get(key)
                && let Some((atom, _)) = atoms.iter().find(|(_, kinds)| **kinds & wanted != 0)
            {
                return Ok(Some(Resolved {
                    path: path.clone(),
                    atom: doc.atoms.get(*atom as usize).cloned().unwrap_or_default(),
                }));
            }
        }
        for holder in self.snapshot.holders(key)? {
            if holder.kinds & wanted == 0 || !self.readable(holder.segment, holder.local)? {
                continue;
            }
            let atom = self.snapshot.atom_row(holder.segment, holder.local)?;
            let doc = self.snapshot.doc_row(holder.segment, atom.doc)?;
            if self.changed.contains_key(&doc.path) {
                continue;
            }
            return Ok(Some(Resolved {
                path: doc.path,
                atom: atom.id,
            }));
        }
        Ok(None)
    }

    fn incoming(&self, key: &str) -> kiwi_core::Result<Vec<IncomingEdge>> {
        let mut out = Vec::new();
        for edge in LintSource::incoming(self.snapshot, key)? {
            if self.changed.contains_key(&edge.path) {
                continue;
            }
            let Some(entry) = self.snapshot.manifest().doc(&edge.path) else {
                continue;
            };
            if self.readable(entry.segment, entry.first_atom + edge.edge.from)? {
                out.push(edge);
            }
        }
        for (path, doc) in self.changed {
            if let Some(doc) = doc {
                for (_, edge) in &doc.lint.edges {
                    if edge.key == key {
                        out.push(IncomingEdge {
                            path: path.clone(),
                            edge: edge.clone(),
                        });
                    }
                }
            }
        }
        Ok(out)
    }

    fn definers(&self, key: &str) -> kiwi_core::Result<Vec<(String, String)>> {
        let mut out = Vec::new();
        for holder in self.snapshot.holders(key)? {
            if holder.kinds & key_kind::TERM == 0 || !self.readable(holder.segment, holder.local)? {
                continue;
            }
            let atom = self.snapshot.atom_row(holder.segment, holder.local)?;
            let doc = self.snapshot.doc_row(holder.segment, atom.doc)?;
            if !self.changed.contains_key(&doc.path) {
                out.push((doc.path, atom.id));
            }
        }
        for (path, doc) in self.changed {
            if let Some(doc) = doc
                && let Some(atoms) = doc.keys.get(key)
            {
                for (atom, kinds) in atoms {
                    if kinds & key_kind::TERM != 0 {
                        out.push((
                            path.clone(),
                            doc.atoms.get(*atom as usize).cloned().unwrap_or_default(),
                        ));
                    }
                }
            }
        }
        out.sort();
        out.dedup();
        Ok(out)
    }
}

/// One file of the proposal while it is planned.
struct FilePlan {
    file: String,
    base: Option<Base>,
    /// The caller's view at the base; `None` when the file does not exist for them.
    before: Option<String>,
    /// The caller's view with the edits applied; `None` deletes it.
    after: Option<String>,
}

/// Plans a proposal: see the module documentation.
pub fn plan(input: &ProposeInput<'_>) -> Planned<Proposal> {
    if input.edits.is_empty() {
        return refused("a proposal needs at least one change");
    }
    let governance = input.governance;
    let config = governance.compile_config();
    let owners = &governance.owners;
    let judge = Judge::new(governance.gate.as_ref(), input.identity);
    let snapshot = SnapshotView::open(input.manifest, input.blocks).map_err(failed)?;
    let classes = ClassView {
        snapshot: &snapshot,
        judge: &judge,
        chains: RefCell::default(),
    };

    // Every edit names a file the caller can see, or a new one.
    let mut order: Vec<String> = Vec::new();
    let mut edits_of: BTreeMap<String, Vec<&Edit>> = BTreeMap::new();
    for edit in input.edits {
        let file = match edit {
            Edit::Section { id, .. } => {
                let found = section_holder(&snapshot, id, &mut |segment, class| {
                    classes.readable(segment, class)
                })
                .map_err(failed)?;
                match found {
                    Some((file, _)) => file,
                    None => return refused(format!("section `{id}` is not found")),
                }
            }
            Edit::Set { path, .. } | Edit::Write { path, .. } | Edit::Delete { path } => {
                check_path(path)?;
                path.clone()
            }
        };
        if !edits_of.contains_key(&file) {
            order.push(file.clone());
        }
        edits_of.entry(file).or_default().push(edit);
    }

    let mut plans = Vec::with_capacity(order.len());
    let mut compiled = 0usize;
    for file in &order {
        let base = match input.manifest.doc(doc_path(file)) {
            None => None,
            Some(_) => {
                let text = input
                    .files
                    .get(file)
                    .ok_or_else(|| failed(format!("the text of {file} at the base was not supplied")))?
                    .clone();
                let (doc, outline) = compile_text(file, &text, owners, &config).map_err(failed)?;
                compiled += 1;
                let mut readable = Vec::with_capacity(outline.len());
                for section in &outline {
                    readable.push(judge.read(&section.chain)?);
                }
                Some(Base {
                    text,
                    doc,
                    outline,
                    readable,
                })
            }
        };
        let before = match &base {
            Some(base) if base.root_readable() && base.all_readable() => Some(base.text.clone()),
            Some(base) if base.root_readable() => {
                let view = base.view();
                // The view must parse as the visible part of the real file does; a cut
                // that changed it would make the answer differ from the real file.
                let (_, viewed) = compile_text(file, &view, owners, &config).map_err(failed)?;
                compiled += 1;
                let visible: Vec<Signature<'_>> = base
                    .outline
                    .iter()
                    .zip(&base.readable)
                    .filter(|(_, r)| **r)
                    .map(|(s, _)| signature(s))
                    .collect();
                let ids: Vec<&str> = base
                    .outline
                    .iter()
                    .zip(&base.readable)
                    .filter(|(_, r)| **r)
                    .map(|(s, _)| s.id.as_str())
                    .collect();
                if viewed.iter().map(signature).collect::<Vec<_>>() != visible
                    || viewed.iter().map(|s| s.id.as_str()).collect::<Vec<_>>() != ids
                {
                    return Err(failed(format!(
                        "{file}: the author's view does not parse as the visible part of the document"
                    )));
                }
                Some(view)
            }
            _ => None,
        };
        let mut after = before.clone();
        for edit in edits_of.get(file).into_iter().flatten() {
            after = apply(file, edit, after, owners, &config, &mut compiled)?;
        }
        plans.push(FilePlan {
            file: file.clone(),
            base,
            before,
            after,
        });
    }

    // Decide on the caller's view.
    let mut review = false;
    let mut changed: BTreeMap<String, Option<Proposed>> = BTreeMap::new();
    let mut proposed_docs: Vec<(String, CompiledDoc)> = Vec::new();
    for plan in &plans {
        let old = match &plan.before {
            Some(text) => Some(compile_text(&plan.file, text, owners, &config).map_err(failed)?),
            None => None,
        };
        let new = match &plan.after {
            Some(text) => {
                compiled += 1;
                Some(
                    compile_text(&plan.file, text, owners, &config)
                        .map_err(|e| ProposeError::Refused(e.to_string()))?,
                )
            }
            None => None,
        };
        if old.is_none() && new.is_some() {
            review = true;
        }
        let old_outline = old.as_ref().map(|(_, o)| o.as_slice()).unwrap_or_default();
        let new_outline = new.as_ref().map(|(_, o)| o.as_slice()).unwrap_or_default();
        let old_prefix = plan.before.as_deref().map(|t| &t[pieces(t.len(), old_outline).0]);
        let new_prefix = plan.after.as_deref().map(|t| &t[pieces(t.len(), new_outline).0]);
        let mut touched: Vec<(&SectionInfo, Option<&SectionInfo>)> = Vec::new();
        let mut added: Vec<&SectionInfo> = Vec::new();
        for (i, section) in old_outline.iter().enumerate() {
            let now = new_outline.iter().find(|n| n.id == section.id);
            let frontmatter = i == 0 && old_prefix != new_prefix;
            match now {
                Some(n) if !frontmatter && signature(n) == signature(section) => {}
                now => touched.push((section, now)),
            }
        }
        for section in new_outline {
            if !old_outline.iter().any(|o| o.id == section.id) {
                added.push(section);
            }
        }
        for (old_section, new_section) in &touched {
            if !judge.decide(Action::Propose, &old_section.chain)? {
                return refused(format!("you may not propose changes to `{}`", old_section.id));
            }
            if !judge.decide(Action::Merge, &old_section.chain)? {
                review = true;
            }
            if let Some(n) = new_section
                && n.chain != old_section.chain
            {
                if !judge.decide(Action::Propose, &n.chain)? {
                    return refused(format!("you may not propose changes to `{}`", n.id));
                }
                if !judge.decide(Action::Merge, &n.chain)? {
                    return refused(format!(
                        "changing the access of `{}` needs the right to merge content with its new access",
                        n.id
                    ));
                }
                review = true;
            }
        }
        for section in &added {
            if !judge.decide(Action::Propose, &section.chain)? {
                return refused(format!("you may not propose changes to `{}`", section.id));
            }
            // A section that brings an access chain the file did not have is a change of
            // access: it needs the merge right there, and review.
            let new_chain = old.is_some() && !old_outline.iter().any(|o| o.chain == section.chain);
            if new_chain {
                if !judge.decide(Action::Merge, &section.chain)? {
                    return refused(format!(
                        "adding `{}` with its own access needs the right to merge content with that access",
                        section.id
                    ));
                }
                review = true;
            }
            if !judge.decide(Action::Merge, &section.chain)? {
                review = true;
            }
        }
        let path = doc_path(&plan.file).to_owned();
        match new {
            Some((doc, _)) => {
                changed.insert(path.clone(), Some(proposed(&doc)));
                proposed_docs.push((path, doc));
            }
            None => {
                changed.insert(path, None);
            }
        }
    }

    // Lint the changed documents on the corpus as the caller sees it.
    let view = ViewLint {
        snapshot: &snapshot,
        classes: &classes,
        changed: &changed,
    };
    let mut lint = Vec::new();
    for (path, _) in &proposed_docs {
        lint.extend(evaluate(&view, path).map_err(failed)?);
    }
    let lint = kiwi_lint::merge(lint);

    // Make the real files.
    let mut notes = Vec::new();
    let mut owners_to_ask = BTreeSet::new();
    let mut changes = Vec::with_capacity(plans.len());
    let mut real_docs: Vec<CompiledDoc> = Vec::new();
    for plan in &plans {
        let owner = |base: Option<&Base>| {
            base.and_then(|b| b.doc.meta.owner.clone())
                .or_else(|| owners.owner(&plan.file).map(str::to_owned))
        };
        let mut conflict = |note: String, owners_to_ask: &mut BTreeSet<String>| {
            notes.push(note);
            if let Some(o) = owner(plan.base.as_ref()) {
                owners_to_ask.insert(o);
            }
        };
        let content = match (&plan.base, &plan.after) {
            (base, None) => {
                if base.as_ref().is_some_and(|b| !b.all_readable()) {
                    conflict(
                        format!("{}: deleting it deletes content its author cannot see", plan.file),
                        &mut owners_to_ask,
                    );
                }
                None
            }
            (None, Some(text)) => Some(text.clone()),
            (Some(base), Some(text)) if !base.root_readable() => {
                conflict(
                    format!(
                        "{}: the new file replaces a document its author cannot see",
                        plan.file
                    ),
                    &mut owners_to_ask,
                );
                Some(text.clone())
            }
            (Some(base), Some(text)) if base.all_readable() => Some(text.clone()),
            (Some(base), Some(text)) => {
                let (real, problems) = realize(&plan.file, base, text, owners, &config, &judge)?;
                compiled += 1;
                for problem in problems {
                    conflict(problem, &mut owners_to_ask);
                }
                Some(real)
            }
        };
        if let Some(text) = &content {
            match compile_text(&plan.file, text, owners, &config) {
                Ok((doc, _)) => real_docs.push(doc),
                Err(e) => conflict(
                    format!("{}: the real file does not compile: {e}", plan.file),
                    &mut owners_to_ask,
                ),
            }
        }
        changes.push(Change {
            path: plan.file.clone(),
            content,
        });
    }

    // Ids the real files claim that other documents hold.
    let mut claimed: BTreeMap<String, (String, bool)> = BTreeMap::new();
    for doc in &real_docs {
        let keys = proposed(doc).keys;
        for (key, atoms) in keys {
            for (atom, kinds) in atoms {
                if kinds & key_kind::IDS == 0 {
                    continue;
                }
                let id = doc
                    .atoms
                    .get(atom as usize)
                    .map(|a| a.id.clone())
                    .unwrap_or_default();
                let visible = match doc.atoms.get(atom as usize) {
                    Some(a) => judge.read(&a.chain)?,
                    None => false,
                };
                if let Some((other, other_visible)) = claimed.get(&key)
                    && other != &id
                {
                    if visible && *other_visible {
                        return refused(format!("`{id}` and `{other}` would share the id `{key}`"));
                    }
                    notes.push(format!("`{id}` and `{other}` would share the id `{key}`"));
                    continue;
                }
                claimed.insert(key.clone(), (id.clone(), visible));
                for holder in snapshot.holders(&key).map_err(failed)? {
                    if holder.kinds & key_kind::IDS == 0 {
                        continue;
                    }
                    let row = snapshot.atom_row(holder.segment, holder.local).map_err(failed)?;
                    let holder_doc = snapshot.doc_row(holder.segment, row.doc).map_err(failed)?;
                    if changed.contains_key(&holder_doc.path) {
                        continue;
                    }
                    let holder_visible = classes.readable(holder.segment, row.class)?;
                    if visible && holder_visible {
                        return refused(format!("`{key}` is already used by `{}`", row.id));
                    }
                    notes.push(format!("`{id}` claims `{key}`, which `{}` already holds", row.id));
                    // The owner of the document that holds the id is asked: its frontmatter
                    // owner, else its `KIWIOWNERS` owner.
                    if let Some(o) = holder_doc.meta.owner.clone().or_else(|| {
                        owners
                            .owner(&format!("{}.md", holder_doc.path))
                            .map(str::to_owned)
                    }) {
                        owners_to_ask.insert(o);
                    }
                }
            }
        }
    }

    let owner_review = !notes.is_empty();
    Ok(Proposal {
        changes,
        merge: if review { Merge::Review } else { Merge::Direct },
        lint,
        owner_review,
        review_owners: owners_to_ask.into_iter().collect(),
        notes,
        compiled,
    })
}

/// Applies one edit to the caller's view of a file.
fn apply(
    file: &str,
    edit: &Edit,
    view: Option<String>,
    owners: &KiwiOwners,
    config: &CompileConfig,
    compiled: &mut usize,
) -> Planned<Option<String>> {
    match edit {
        Edit::Write { content, .. } => Ok(Some(content.clone())),
        Edit::Delete { .. } => match view {
            Some(_) => Ok(None),
            None => refused(format!("{file} is not found")),
        },
        Edit::Set { keys, .. } => match view {
            Some(text) => set_keys(file, &text, keys).map(Some),
            None => refused(format!("{file} is not found")),
        },
        Edit::Section { id, body } => {
            let Some(text) = view else {
                return refused(format!("section `{id}` is not found"));
            };
            let (doc, outline) = compile_text(file, &text, owners, config)
                .map_err(|e| ProposeError::Refused(e.to_string()))?;
            *compiled += 1;
            match find_section(&doc, &outline, id) {
                Some((index, _)) => Ok(Some(replace_body(&text, &outline, index, body))),
                None => refused(format!("section `{id}` is not found")),
            }
        }
    }
}

/// The real file: the caller's new view with every hidden section put back after the
/// visible section it followed, and what about it conflicts with hidden content.
fn realize(
    file: &str,
    base: &Base,
    text: &str,
    owners: &KiwiOwners,
    config: &CompileConfig,
    judge: &Judge<'_>,
) -> Planned<(String, Vec<String>)> {
    let mut problems = Vec::new();
    // The view compiled when it was decided, so this cannot fail.
    let (_, outline) = compile_text(file, text, owners, config).map_err(failed)?;
    let mut hidden = base.hidden();
    let (prefix, ranges) = pieces(text.len(), &outline);
    let mut out = text[prefix].to_owned();
    let push = |out: &mut String, piece: &str| {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(piece);
    };
    for (section, range) in outline.iter().zip(ranges) {
        push(&mut out, &text[range]);
        let (here, rest): (Vec<_>, Vec<_>) = hidden
            .into_iter()
            .partition(|(anchor, _, _)| *anchor == section.id);
        hidden = rest;
        for (_, _, piece) in here {
            push(&mut out, &piece);
        }
    }
    for (anchor, id, piece) in hidden {
        problems.push(format!(
            "{file}: `{id}` followed `{anchor}`, which the change removes"
        ));
        push(&mut out, &piece);
    }
    match compile_text(file, &out, owners, config) {
        Err(e) => problems.push(format!(
            "{file}: with its hidden sections the file does not compile: {e}"
        )),
        Ok((_, real)) => {
            for (section, readable) in base.outline.iter().zip(&base.readable) {
                if *readable {
                    continue;
                }
                match real.iter().find(|r| r.id == section.id) {
                    Some(r) if signature(r) == signature(section) => {}
                    _ => problems.push(format!(
                        "{file}: the change alters the hidden section `{}`",
                        section.id
                    )),
                }
            }
            let mut visible = Vec::new();
            for section in &real {
                if judge.read(&section.chain)? {
                    visible.push((section.id.as_str(), signature(section)));
                }
            }
            let expected: Vec<_> = outline.iter().map(|s| (s.id.as_str(), signature(s))).collect();
            if visible != expected {
                problems.push(format!(
                    "{file}: with its hidden sections the file reads differently to its author"
                ));
            }
        }
    }
    Ok((out, problems))
}

/// An id a document of a batch claims that another live document, or an earlier document
/// of the batch, already holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Claim {
    /// The index of the claiming document in the batch.
    pub doc: usize,
    /// The folded key.
    pub key: String,
    /// The atom that holds it.
    pub holder: String,
}

/// The ids documents written over a snapshot would share with other documents: each
/// document's ids, aliases, path and frontmatter `id` against the live atoms of every
/// document the batch does not replace, and against the batch's earlier documents. A
/// record corpus refuses the claiming documents and keeps the rest.
pub fn claims(
    manifest: Option<&Manifest>,
    blocks: &dyn BlockSource,
    docs: &[CompiledDoc],
) -> kiwi_core::Result<Vec<Claim>> {
    let snapshot = manifest.map(|m| SnapshotView::open(m, blocks)).transpose()?;
    let replaced: BTreeSet<&str> = docs.iter().map(|d| d.path.as_str()).collect();
    let mut taken: BTreeMap<String, String> = BTreeMap::new();
    let mut out = Vec::new();
    for (index, doc) in docs.iter().enumerate() {
        let mut mine = Vec::new();
        let mut clash: Option<(String, String)> = None;
        for (key, atoms) in proposed(doc).keys {
            let Some((atom, _)) = atoms.iter().find(|(_, kinds)| **kinds & key_kind::IDS != 0) else {
                continue;
            };
            let id = doc
                .atoms
                .get(*atom as usize)
                .map(|a| a.id.clone())
                .unwrap_or_default();
            if let Some(holder) = taken.get(&key) {
                clash.get_or_insert((key.clone(), holder.clone()));
                continue;
            }
            if let Some(snapshot) = &snapshot {
                for holder in snapshot.holders(&key)? {
                    if holder.kinds & key_kind::IDS == 0 {
                        continue;
                    }
                    let row = snapshot.atom_row(holder.segment, holder.local)?;
                    let path = snapshot.doc_row(holder.segment, row.doc)?.path;
                    if !replaced.contains(path.as_str()) {
                        clash.get_or_insert((key.clone(), row.id));
                    }
                }
            }
            mine.push((key, id));
        }
        match clash {
            Some((key, holder)) => out.push(Claim {
                doc: index,
                key,
                holder,
            }),
            None => taken.extend(mine),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn change_paths_are_checked() {
        for bad in [
            "",
            "/a.md",
            "a/../b.md",
            ".kiwi/x.md",
            "a.txt",
            "README.md",
            "KIWIOWNERS/x.md",
            ".md",
        ] {
            assert!(check_path(bad).is_err(), "{bad}");
        }
        assert!(check_path("docs/a.md").is_ok());
        assert!(check_path(&format!("{}.md", "a".repeat(200))).is_err());
    }

    #[test]
    fn frontmatter_keys_are_set_and_removed() {
        let keys = BTreeMap::from([
            ("status".to_owned(), serde_json::json!("approved")),
            ("summary".to_owned(), serde_json::Value::Null),
        ]);
        let out = set_keys("a.md", "---\nid: A\nsummary: S.\n---\n# A\n", &keys).unwrap();
        assert_eq!(out, "---\nid: A\nstatus: approved\n---\n# A\n");
        let out = set_keys(
            "a.md",
            "# A\n",
            &BTreeMap::from([("id".to_owned(), serde_json::json!("A"))]),
        )
        .unwrap();
        assert_eq!(out, "---\nid: A\n---\n# A\n");
        let out = set_keys(
            "a.md",
            "---\nid: A\n---\n# A\n",
            &BTreeMap::from([("id".to_owned(), serde_json::Value::Null)]),
        )
        .unwrap();
        assert_eq!(out, "# A\n");
    }
}
