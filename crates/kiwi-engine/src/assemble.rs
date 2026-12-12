//! Assembling a snapshot: the changed documents become one delta segment, their old
//! versions tombstones, and a new manifest records the result with its live
//! statistics, key checks and lint state.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

use roaring::RoaringBitmap;
use serde::Serialize;

use kiwi_compile::CompiledDoc;
use kiwi_core::manifest::{
    ClassStats, EmbedderState, Manifest, ManifestDoc, MergePolicy, SegmentEntry, SourceKind, Tier,
    VectorCounts,
};
use kiwi_core::model::{AccessDecl, Dep, Finding, key_kind};
use kiwi_core::text;
use kiwi_core::{ClassId, ContentId, ENGINE_VERSION};
use kiwi_index::{
    Analyzer, AtomBase, IndexedDoc, Quantized, StoredDoc, build_segment, derive_atom, doc_keys, passage,
    passage_hash,
};
use kiwi_lint::{LintSource, evaluate, review_overdue, touches};

use crate::error::{EngineError, KeyConflict, Result};
use crate::governance::{EmbedderSpec, Governance};
use crate::io::BlockSource;
use crate::plan::refresh_candidates;
use crate::snapshot::{Overlay, SnapshotView};

/// Supplies dense vectors by passage hash (see [`kiwi_index::passage`]).
pub trait VectorSource {
    /// The vector of the passage with this hash, if the host embedded it.
    fn vector(&self, passage_hash: &[u8; 32]) -> Option<&[f32]>;
}

/// No vectors: every atom is lexical-only.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoVectors;

impl VectorSource for NoVectors {
    fn vector(&self, _: &[u8; 32]) -> Option<&[f32]> {
        None
    }
}

impl VectorSource for BTreeMap<[u8; 32], Vec<f32>> {
    fn vector(&self, passage_hash: &[u8; 32]) -> Option<&[f32]> {
        self.get(passage_hash).map(Vec::as_slice)
    }
}

/// A compiled document with the blob and compile key it came from.
#[derive(Debug, Clone)]
pub struct CompiledInput {
    /// The document.
    pub doc: CompiledDoc,
    /// Its blob id.
    pub blob: String,
    /// Its compile key.
    pub key: String,
}

/// Rules a record corpus adds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordRules {
    /// Every record path must start with one of these prefixes.
    pub prefixes: Vec<String>,
}

/// What [`assemble`] builds from.
pub struct AssembleInput<'a> {
    /// The served snapshot, if any.
    pub previous: Option<&'a Manifest>,
    /// Its segments.
    pub blocks: &'a dyn BlockSource,
    /// Drop the previous snapshot's segments and build every document anew (a change
    /// of compile configuration or revision); its commit is still the parent.
    pub full: bool,
    /// Where the documents come from.
    pub source: SourceKind,
    /// The commit (or flush) being built.
    pub commit: String,
    /// The snapshot date (`YYYY-MM-DD`).
    pub as_of: String,
    /// The snapshot's governance.
    pub governance: &'a Governance,
    /// The tracked governance files and their blobs.
    pub files: Vec<(String, String)>,
    /// Added and changed documents.
    pub docs: Vec<CompiledInput>,
    /// Paths (without `.md`) of removed documents.
    pub removed: Vec<String>,
    /// The corpus's embedder, if any.
    pub embedder: Option<EmbedderSpec>,
    /// Vectors by passage hash, for the new atoms and the documents whose vectors are
    /// refreshed (see [`crate::plan::BuildPlan::refresh`]).
    pub vectors: &'a dyn VectorSource,
    /// For a record corpus, its rules.
    pub records: Option<RecordRules>,
    /// When deltas merge.
    pub merge: MergePolicy,
}

/// Lint findings that appeared and disappeared with this snapshot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct LintDelta {
    /// New findings.
    pub added: Vec<Finding>,
    /// Findings gone.
    pub removed: Vec<Finding>,
}

/// Counts of what an assembly did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct AssembleReport {
    /// Documents written to the new segment.
    pub written: usize,
    /// Documents removed.
    pub removed: usize,
    /// Live documents.
    pub docs: usize,
    /// Live atoms.
    pub atoms: u64,
    /// Segments in the snapshot.
    pub segments: usize,
    /// Keys checked against the snapshot.
    pub keys_checked: usize,
    /// Kept documents written again with new vectors.
    pub refreshed: usize,
    /// Atoms that want a vector and have none (the embedder was unavailable).
    pub vectors_missing: u64,
    /// Lint subjects evaluated.
    pub lint_evaluated: usize,
}

/// The result of an assembly.
#[derive(Debug, Clone)]
pub struct Assembled {
    /// The new segment, when documents changed: its id and bytes.
    pub segment: Option<(ContentId, Vec<u8>)>,
    /// The new manifest.
    pub manifest: Manifest,
    /// Its bytes.
    pub manifest_bytes: Vec<u8>,
    /// Its content address.
    pub manifest_id: ContentId,
    /// Lint changes since the previous snapshot.
    pub lint: LintDelta,
    /// Whether the deltas should now be merged into a new base.
    pub merge_due: bool,
    /// What was done.
    pub report: AssembleReport,
}

/// Which atoms get a vector, and where it comes from: an atom wants one when the
/// corpus has an embedder whose policy lets it read the atom's class, and has one when
/// the host supplied it under the passage's hash.
pub struct Vectoring<'a> {
    embedder: Option<&'a EmbedderSpec>,
    governance: &'a Governance,
    vectors: &'a dyn VectorSource,
    allowed: RefCell<BTreeMap<ClassId, bool>>,
}

impl<'a> Vectoring<'a> {
    /// Vectors from `vectors` for `embedder` under `governance`.
    pub fn new(
        embedder: Option<&'a EmbedderSpec>,
        governance: &'a Governance,
        vectors: &'a dyn VectorSource,
    ) -> Self {
        Self {
            embedder,
            governance,
            vectors,
            allowed: RefCell::default(),
        }
    }

    /// Whether the embedder may read content behind `chain`.
    pub fn allows(&self, chain: &[AccessDecl]) -> bool {
        let Some(embedder) = self.embedder else {
            return false;
        };
        let class = ClassId::of_chain(chain);
        if let Some(allowed) = self.allowed.borrow().get(&class) {
            return *allowed;
        }
        let allowed = self.governance.embedder_allows(embedder, chain);
        self.allowed.borrow_mut().insert(class, allowed);
        allowed
    }

    /// The passage of an atom and the hash its vector is supplied under, when the
    /// embedder may read it.
    pub fn passage(&self, l0: &str, body: &str, chain: &[AccessDecl]) -> Option<(String, [u8; 32])> {
        let embedder = self.embedder.filter(|_| self.allows(chain))?;
        let text = passage(l0, body);
        let hash = passage_hash(&embedder.model, embedder.dims, &text);
        Some((text, hash))
    }

    /// Whether the atom wants a vector, and its vector when supplied.
    fn vector(&self, l0: &str, body: &str, chain: &[AccessDecl]) -> Result<(bool, Option<Quantized>)> {
        let (Some(embedder), Some((_, hash))) = (self.embedder, self.passage(l0, body, chain)) else {
            return Ok((false, None));
        };
        match self.vectors.vector(&hash) {
            Some(vector) if vector.len() != embedder.dims as usize => Err(EngineError::Invalid(format!(
                "a vector has {} dimensions, the embedder {}",
                vector.len(),
                embedder.dims
            ))),
            Some(vector) => Ok((true, Some(Quantized::from_f32(vector)?))),
            None => Ok((true, None)),
        }
    }

    fn count(counts: &mut VectorCounts, wanted: bool, vector: &Option<Quantized>) {
        counts.wanted += u32::from(wanted);
        counts.present += u32::from(vector.is_some());
    }
}

/// Indexes a compiled document: analysis, vectors, trigrams and paragraph hashes.
pub fn index_doc(
    input: &CompiledInput,
    vectoring: &Vectoring<'_>,
    analyzer: &mut Analyzer,
) -> Result<(IndexedDoc, VectorCounts)> {
    let doc = &input.doc;
    let mut atoms = Vec::with_capacity(doc.atoms.len());
    let mut counts = VectorCounts::default();
    for atom in &doc.atoms {
        let (wanted, vector) = vectoring.vector(&atom.l0, &atom.body, &atom.chain)?;
        Vectoring::count(&mut counts, wanted, &vector);
        let base = AtomBase {
            id: atom.id.clone(),
            anchor: atom.anchor.clone(),
            parent: atom.parent,
            depth: atom.depth,
            hash: atom.hash,
            title: atom.title.clone(),
            l0: atom.l0.clone(),
            l1: atom.l1.clone(),
            tokens: atom.tokens,
            chain: atom.chain.clone(),
            aliases: atom.aliases.clone(),
            line: atom.line,
            body: atom.body.clone(),
        };
        atoms.push(derive_atom(analyzer, base, vector));
    }
    let indexed = IndexedDoc {
        path: doc.path.clone(),
        doc_id: doc.doc_id.clone(),
        title: doc.title.clone(),
        meta: doc.meta.clone(),
        file_hash: doc.file_hash,
        blob: input.blob.clone(),
        compile_key: input.key.clone(),
        atoms,
        edges: doc.edges.clone(),
        glossary: doc.glossary.clone(),
    };
    Ok((indexed, counts))
}

/// Indexes a stored document again with the vectors `vectoring` gives it now, without
/// its source or a compile. Returns `None` when its vectors would not change.
pub fn reindex(
    stored: StoredDoc,
    vectoring: &Vectoring<'_>,
    analyzer: &mut Analyzer,
) -> Result<(Option<IndexedDoc>, VectorCounts)> {
    let mut counts = VectorCounts::default();
    let mut vectors = Vec::with_capacity(stored.atoms.len());
    for ((atom, body), chain) in stored.atoms.iter().zip(&stored.bodies).zip(&stored.chains) {
        let (wanted, vector) = vectoring.vector(&atom.l0, body, chain)?;
        Vectoring::count(&mut counts, wanted, &vector);
        vectors.push(vector);
    }
    if vectors == stored.vectors {
        return Ok((None, counts));
    }
    let first = stored.row.first_atom;
    let mut atoms = Vec::with_capacity(stored.atoms.len());
    for (((atom, body), chain), vector) in stored
        .atoms
        .into_iter()
        .zip(stored.bodies)
        .zip(stored.chains)
        .zip(vectors)
    {
        let parent = match atom.parent {
            kiwi_core::segment::NO_ATOM => None,
            parent => Some(
                parent
                    .checked_sub(first)
                    .ok_or_else(|| kiwi_core::KiwiError::Corrupt("a parent outside its document".into()))?,
            ),
        };
        let base = AtomBase {
            id: atom.id,
            anchor: atom.anchor,
            parent,
            depth: atom.depth,
            hash: atom.hash,
            title: atom.title,
            l0: atom.l0,
            l1: atom.l1,
            tokens: atom.tokens,
            chain,
            aliases: atom.aliases,
            line: atom.line,
            body,
        };
        atoms.push(derive_atom(analyzer, base, vector));
    }
    let row = stored.row;
    let indexed = IndexedDoc {
        path: row.path,
        doc_id: row.doc_id,
        title: row.title,
        meta: row.meta,
        file_hash: row.file_hash,
        blob: row.blob,
        compile_key: row.compile_key,
        atoms,
        edges: stored.edges,
        glossary: stored.glossary,
    };
    Ok((Some(indexed), counts))
}

/// A document's contribution to the live statistics, by class.
pub fn doc_stats(doc: &IndexedDoc) -> Vec<(ClassId, ClassStats)> {
    let mut stats: BTreeMap<ClassId, ClassStats> = BTreeMap::new();
    for atom in &doc.atoms {
        let entry = stats.entry(atom.class()).or_default();
        entry.live += 1;
        for (total, length) in entry.lengths.iter_mut().zip(atom.lengths) {
            *total += u64::from(length);
        }
    }
    stats.into_iter().collect()
}

/// The live statistics per `(segment, class)` of a document table.
pub fn live_stats(docs: &[ManifestDoc]) -> BTreeMap<(u32, ClassId), ClassStats> {
    let mut stats: BTreeMap<(u32, ClassId), ClassStats> = BTreeMap::new();
    for doc in docs {
        for (class, s) in &doc.stats {
            stats.entry((doc.segment, *class)).or_default().add(s);
        }
    }
    stats.retain(|_, s| s.live > 0);
    stats
}

/// Assembles a new snapshot.
pub fn assemble(input: AssembleInput<'_>) -> Result<Assembled> {
    let governance = input.governance;
    let config = governance.compile_config();
    let previous = if input.full { None } else { input.previous };
    if input.full && !input.removed.is_empty() {
        return Err(EngineError::Invalid("a full build lists no removed paths".into()));
    }
    if let Some(prev) = previous
        && (prev.config_hash != config.hash() || prev.compile_revision != config.revision)
    {
        return Err(EngineError::Invalid(format!(
            "the served snapshot was compiled under `{}` with another configuration; this build (`{}`) must be full",
            prev.compile_revision, config.revision
        )));
    }
    if input.records.is_some() != (input.source == SourceKind::Records) {
        return Err(EngineError::Invalid(
            "record rules go with a record corpus, and only there".into(),
        ));
    }

    // The input documents.
    let mut docs = input.docs;
    docs.sort_by(|a, b| a.doc.path.cmp(&b.doc.path));
    for pair in docs.windows(2) {
        if pair[0].doc.path == pair[1].doc.path {
            return Err(EngineError::Invalid(format!(
                "{} is given twice",
                pair[0].doc.path
            )));
        }
    }
    for input_doc in &docs {
        let doc = &input_doc.doc;
        if doc.revision != config.revision {
            return Err(EngineError::Invalid(format!(
                "{} was compiled under `{}`, this build is `{}`",
                doc.path, doc.revision, config.revision
            )));
        }
        if let Some(rules) = &input.records {
            let file = format!("{}.md", doc.path);
            if !rules.prefixes.iter().any(|p| file.starts_with(p.as_str())) {
                return Err(EngineError::Invalid(format!(
                    "record {file} is outside the corpus's prefixes ({})",
                    rules.prefixes.join(", ")
                )));
            }
            if doc.declares_access {
                return Err(EngineError::Invalid(format!(
                    "record {file} declares `access:`; a record corpus takes its access from KIWIOWNERS"
                )));
            }
        }
    }
    let changed: BTreeSet<String> = docs.iter().map(|d| d.doc.path.clone()).collect();
    let mut removed: BTreeSet<String> = BTreeSet::new();
    for path in &input.removed {
        if changed.contains(path) {
            return Err(EngineError::Invalid(format!(
                "{path} is both changed and removed"
            )));
        }
        if previous.and_then(|p| p.doc(path)).is_none() {
            return Err(EngineError::Invalid(format!(
                "{path} is removed but not in the served snapshot"
            )));
        }
        removed.insert(path.clone());
    }

    // Tombstones for the old versions.
    let mut segments: Vec<SegmentEntry> = previous.map(|p| p.segments.clone()).unwrap_or_default();
    let mut table: BTreeMap<String, ManifestDoc> = previous
        .map(|p| p.docs.iter().map(|d| (d.path.clone(), d.clone())).collect())
        .unwrap_or_default();
    let mut replaced: Vec<ManifestDoc> = Vec::new();
    for path in changed.iter().chain(&removed) {
        if let Some(entry) = table.remove(path) {
            let segment = segments
                .get_mut(entry.segment as usize)
                .ok_or_else(|| EngineError::Invalid(format!("{path} names a missing segment")))?;
            segment
                .tombstones
                .insert_range(entry.first_atom..entry.first_atom + entry.atom_count);
            replaced.push(entry);
        }
    }

    // The delta: the changed documents, and the kept ones whose vectors change.
    let mut analyzer = Analyzer::new();
    let vectoring = Vectoring::new(input.embedder.as_ref(), governance, input.vectors);
    let mut indexed: Vec<(IndexedDoc, VectorCounts)> = docs
        .iter()
        .map(|d| index_doc(d, &vectoring, &mut analyzer))
        .collect::<Result<_>>()?;
    let mut refreshed = 0usize;
    if let Some(prev) = previous {
        let rewritten: BTreeSet<&str> = changed.iter().chain(&removed).map(String::as_str).collect();
        let candidates = refresh_candidates(prev, governance, input.embedder.as_ref(), &rewritten);
        if !candidates.is_empty() {
            let prev_view = SnapshotView::open(prev, input.blocks)?;
            for path in candidates {
                let Some(entry) = table.get(&path).cloned() else {
                    continue;
                };
                let stored = prev_view.reader(entry.segment)?.stored_doc(entry.doc)?;
                match reindex(stored, &vectoring, &mut analyzer)? {
                    (Some(doc), counts) => {
                        let segment = segments
                            .get_mut(entry.segment as usize)
                            .ok_or_else(|| EngineError::Invalid(format!("{path} names a missing segment")))?;
                        segment
                            .tombstones
                            .insert_range(entry.first_atom..entry.first_atom + entry.atom_count);
                        table.remove(&path);
                        indexed.push((doc, counts));
                        refreshed += 1;
                    }
                    (None, counts) => {
                        if let Some(kept) = table.get_mut(&path) {
                            kept.vectors = counts;
                        }
                    }
                }
            }
        }
    }
    indexed.sort_by(|a, b| a.0.path.cmp(&b.0.path));
    // Whom the embedder may read now: every kept document's wanted count follows.
    let allowed_now = |chain: &[AccessDecl]| vectoring.allows(chain);
    let mut chains: BTreeMap<ClassId, Vec<AccessDecl>> = previous
        .map(|p| p.classes.iter().cloned().collect())
        .unwrap_or_default();
    let segment = if indexed.is_empty() {
        None
    } else {
        let docs_only: Vec<IndexedDoc> = indexed.iter().map(|(doc, _)| doc.clone()).collect();
        let bytes = build_segment(&docs_only, &config.revision)?;
        let id = ContentId::of(&bytes);
        let any_live = segments.iter().any(|s| u64::from(s.atoms) > s.tombstones.len());
        let index = segments.len() as u32;
        let mut first = 0u32;
        for (i, (doc, counts)) in indexed.iter().enumerate() {
            for atom in &doc.atoms {
                chains.entry(atom.class()).or_insert_with(|| atom.chain.clone());
            }
            let count = doc.atoms.len() as u32;
            table.insert(
                doc.path.clone(),
                ManifestDoc {
                    path: doc.path.clone(),
                    segment: index,
                    doc: i as u32,
                    first_atom: first,
                    atom_count: count,
                    blob: doc.blob.clone(),
                    compile_key: doc.compile_key.clone(),
                    review_by: doc.meta.review_by.clone(),
                    stats: doc_stats(doc),
                    vectors: *counts,
                },
            );
            first += count;
        }
        segments.push(SegmentEntry {
            id,
            tier: if any_live { Tier::Delta } else { Tier::Base },
            bytes: bytes.len() as u64,
            docs: indexed.len() as u32,
            atoms: first,
            tombstones: RoaringBitmap::new(),
        });
        Some((id, bytes))
    };

    // Segments with no live atom leave the snapshot.
    let keep: Vec<bool> = segments
        .iter()
        .map(|s| u64::from(s.atoms) > s.tombstones.len())
        .collect();
    let mut renumber = vec![u32::MAX; segments.len()];
    let mut kept = Vec::new();
    for (i, segment) in segments.into_iter().enumerate() {
        if keep[i] {
            renumber[i] = kept.len() as u32;
            kept.push(segment);
        }
    }
    if let Some(first) = kept.first_mut() {
        first.tier = Tier::Base;
    }
    let mut doc_table: Vec<ManifestDoc> = table.into_values().collect();
    for doc in &mut doc_table {
        doc.segment = renumber[doc.segment as usize];
    }
    let stats = live_stats(&doc_table);
    let live_classes: BTreeSet<ClassId> = stats.keys().map(|(_, class)| *class).collect();
    let classes: Vec<(ClassId, Vec<AccessDecl>)> = chains
        .into_iter()
        .filter(|(id, _)| live_classes.contains(id))
        .collect();
    let allowed: BTreeSet<ClassId> = classes
        .iter()
        .filter(|(_, chain)| allowed_now(chain))
        .map(|(id, _)| *id)
        .collect();
    for doc in &mut doc_table {
        doc.vectors.wanted = doc
            .stats
            .iter()
            .filter(|(class, _)| allowed.contains(class))
            .map(|(_, s)| s.live as u32)
            .sum();
    }
    let embedder = input.embedder.as_ref().map(|spec| EmbedderState {
        name: spec.name.clone(),
        model: spec.model.clone(),
        dims: spec.dims,
        network: spec.network,
        allowed: allowed.iter().copied().collect(),
    });

    let mut manifest = Manifest {
        compile_revision: config.revision.clone(),
        engine: ENGINE_VERSION.to_owned(),
        namespace: governance.config.corpus.namespace.clone(),
        source: input.source,
        commit: input.commit.clone(),
        // A rebuild of the served commit keeps its lineage.
        parent: input.previous.and_then(|p| {
            if p.commit == input.commit {
                p.parent.clone()
            } else {
                Some(p.commit.clone())
            }
        }),
        as_of: input.as_of,
        config_hash: config.hash(),
        governance_pin: input.records.as_ref().map(|_| governance.hash()),
        merge: input.merge,
        embedder,
        governance: governance.files().to_vec(),
        segments: kept,
        classes,
        stats,
        docs: doc_table,
        files: input.files,
        lint: Vec::new(),
    };
    manifest.validate()?;

    let overlay = Overlay::new(
        input.blocks,
        segment.as_ref().map(|(id, bytes)| (*id, bytes.as_slice())),
    );
    let view = SnapshotView::open(&manifest, &overlay)?;

    // Key checks: only the new documents' id keys are looked up.
    let mut new_keys: BTreeSet<String> = BTreeSet::new();
    let compiled_paths: BTreeSet<&str> = changed.iter().map(String::as_str).collect();
    for (doc, _) in indexed
        .iter()
        .filter(|(d, _)| compiled_paths.contains(d.path.as_str()))
    {
        for (key, targets) in doc_keys(doc) {
            if targets.values().any(|kinds| kinds & key_kind::IDS != 0) {
                new_keys.insert(key);
            }
        }
    }
    let mut conflicts = Vec::new();
    for key in &new_keys {
        let holders: Vec<_> = view
            .holders(key)?
            .into_iter()
            .filter(|h| h.kinds & key_kind::IDS != 0)
            .collect();
        if holders.len() > 1 {
            let mut atoms = Vec::new();
            let mut files = BTreeSet::new();
            for holder in &holders {
                let atom = view.atom_row(holder.segment, holder.local)?;
                let doc = view.doc_row(holder.segment, atom.doc)?;
                atoms.push(atom.id);
                files.insert(format!("{}.md", doc.path));
            }
            atoms.sort();
            conflicts.push(KeyConflict {
                key: key.clone(),
                atoms,
                files: files.into_iter().collect(),
            });
        }
    }
    if !conflicts.is_empty() {
        return Err(EngineError::KeyConflicts(conflicts));
    }

    // Lint.
    let previous_lint: &[Finding] = previous.map(|p| p.lint.as_slice()).unwrap_or_default();
    let mut subjects: BTreeSet<String> = BTreeSet::new();
    let mut kept_findings: Vec<Finding> = Vec::new();
    match previous {
        None => subjects.extend(manifest.docs.iter().map(|d| d.path.clone())),
        Some(prev) => {
            let prev_view = SnapshotView::open(prev, input.blocks)?;
            let mut keys: BTreeSet<String> = BTreeSet::new();
            let mut edge_keys: BTreeSet<String> = BTreeSet::new();
            let mut terms: BTreeSet<String> = BTreeSet::new();
            let mut lint_docs = Vec::new();
            for entry in &replaced {
                lint_docs.push(prev_view.lint_doc_at(entry.segment, entry.doc)?);
                for local in entry.first_atom..entry.first_atom + entry.atom_count {
                    let atom = prev_view.atom_row(entry.segment, local)?;
                    keys.insert(text::key(&atom.id));
                    keys.extend(atom.aliases.iter().map(|a| text::key(a)));
                }
            }
            for (doc, _) in indexed
                .iter()
                .filter(|(d, _)| compiled_paths.contains(d.path.as_str()))
            {
                for (key, targets) in doc_keys(doc) {
                    if targets.values().any(|kinds| kinds & key_kind::IDS != 0) {
                        keys.insert(key);
                    }
                }
                if let Some(lint_doc) = view.doc(&doc.path)? {
                    lint_docs.push(lint_doc);
                }
            }
            for doc in &lint_docs {
                keys.extend(doc.doc_keys());
                edge_keys.extend(
                    doc.edges
                        .iter()
                        .filter(|(_, e)| !e.key.is_empty())
                        .map(|(_, e)| e.key.clone()),
                );
                for (_, term, aliases) in &doc.terms {
                    terms.extend(std::iter::once(term).chain(aliases).map(|n| text::key(n)));
                }
            }
            subjects.extend(changed.iter().cloned());
            for key in &keys {
                for incoming in view.incoming(key)? {
                    subjects.insert(incoming.path);
                }
            }
            for key in &edge_keys {
                for holder in view.holders(key)? {
                    if holder.kinds & key_kind::IDS != 0 {
                        let atom = view.atom_row(holder.segment, holder.local)?;
                        subjects.insert(view.doc_row(holder.segment, atom.doc)?.path);
                    }
                }
            }
            for key in &terms {
                for (path, _) in view.definers(key)? {
                    subjects.insert(path);
                }
            }
            let mut deps: BTreeSet<Dep> = changed
                .iter()
                .chain(&removed)
                .map(|p| Dep::Doc(p.clone()))
                .collect();
            for key in keys.iter().chain(&edge_keys) {
                deps.insert(Dep::Key(key.clone()));
                deps.insert(Dep::Incoming(key.clone()));
            }
            deps.extend(terms.iter().map(|t| Dep::Term(t.clone())));
            for finding in previous_lint {
                if touches(finding, &deps) {
                    subjects.insert(finding.subject.clone());
                }
            }
            kept_findings = previous_lint
                .iter()
                .filter(|f| {
                    f.rule != "review-overdue"
                        && !subjects.contains(&f.subject)
                        && !removed.contains(&f.subject)
                })
                .cloned()
                .collect();
        }
    }
    let mut lint = kept_findings;
    let mut evaluated = 0usize;
    for subject in &subjects {
        if manifest.doc(subject).is_some() {
            lint.extend(evaluate(&view, subject)?);
            evaluated += 1;
        }
    }
    for doc in &manifest.docs {
        lint.extend(review_overdue(
            &doc.path,
            doc.review_by.as_deref(),
            &manifest.as_of,
        ));
    }
    lint.sort();
    lint.dedup();
    drop(view);
    let old: BTreeSet<&Finding> = previous_lint.iter().collect();
    let new: BTreeSet<&Finding> = lint.iter().collect();
    let delta = LintDelta {
        added: new.difference(&old).map(|f| (*f).clone()).collect(),
        removed: old.difference(&new).map(|f| (*f).clone()).collect(),
    };
    manifest.lint = lint;

    let stored: u64 = manifest.segments.iter().map(|s| u64::from(s.atoms)).sum();
    let dead: u64 = manifest.segments.iter().map(|s| s.tombstones.len()).sum();
    let deltas = manifest.segments.iter().filter(|s| s.tier == Tier::Delta).count() as u64;
    // One delta over the policy's most: the build merges, so no published snapshot holds
    // more than `max_deltas` deltas.
    let merge_due = deltas > u64::from(manifest.merge.max_deltas)
        || dead * 1000 > u64::from(manifest.merge.max_dead_permille) * stored;

    let manifest_bytes = manifest.encode()?;
    let manifest_id = ContentId::of(&manifest_bytes);
    let report = AssembleReport {
        written: indexed.len(),
        removed: removed.len(),
        docs: manifest.docs.len(),
        atoms: manifest.atoms(),
        segments: manifest.segments.len(),
        keys_checked: new_keys.len(),
        refreshed,
        vectors_missing: manifest
            .docs
            .iter()
            .map(|d| u64::from(d.vectors.wanted.saturating_sub(d.vectors.present)))
            .sum(),
        lint_evaluated: evaluated,
    };
    Ok(Assembled {
        segment,
        manifest,
        manifest_bytes,
        manifest_id,
        lint: delta,
        merge_due,
        report,
    })
}

/// Writes again the vectors of the kept documents of `manifest` that need them (see
/// [`crate::plan::refresh_candidates`]), with the vectors the host now supplies: the
/// backfill after the embedder was unavailable, its policy changed or its model
/// changed. Nothing compiles; the snapshot's commit stays.
pub fn backfill(
    manifest: &Manifest,
    blocks: &dyn BlockSource,
    embedder: Option<EmbedderSpec>,
    vectors: &dyn VectorSource,
) -> Result<Assembled> {
    let governance = Governance::parse(manifest.governance.clone())?;
    assemble(AssembleInput {
        previous: Some(manifest),
        blocks,
        full: false,
        source: manifest.source,
        commit: manifest.commit.clone(),
        as_of: manifest.as_of.clone(),
        governance: &governance,
        files: manifest.files.clone(),
        docs: Vec::new(),
        removed: Vec::new(),
        embedder,
        vectors,
        records: (manifest.source == SourceKind::Records).then(|| RecordRules { prefixes: Vec::new() }),
        merge: manifest.merge,
    })
}
