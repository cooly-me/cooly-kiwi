//! The manifest: one snapshot of a corpus, as a [container](crate::container) of
//! sections.
//!
//! | Kind | Section | Contents |
//! | --- | --- | --- |
//! | 1 | meta | revisions, namespace, source kind, lineage (`commit`, `parent`), snapshot date, compile-config hash, governance pin, merge policy |
//! | 2 | governance | the governance files as bytes: `kiwi.toml`, `KIWIOWNERS`, `policy.cedar`, `policy.tests.yaml`, `principals.yaml` |
//! | 3 | segments | base first, then deltas oldest first: id, tier, counts, tombstone bitmap |
//! | 4 | classes | every class with live atoms, sorted by id, with its chain |
//! | 5 | stats | live statistics per `(segment, class)`: live atoms, total field lengths |
//! | 6 | docs | record table of the documents ordered by path: the global order |
//! | 7 | files | the other tracked files (governance) and their blob ids |
//! | 8 | lint | the snapshot's lint findings with their dependency keys |
//!
//! **The global order.** Documents are ordered by path and atoms within a document by
//! their index, so the atoms of the snapshot have one order whatever segments hold
//! them: the atom at position `p` of the docs table's concatenated atom ranges has
//! global ordinal `p`. Every tie, successor choice, literal walk and trace follows it.

use std::collections::BTreeMap;

use roaring::RoaringBitmap;

use crate::codec::{Reader, RecordTable, RecordTableWriter, Writer};
use crate::container::{Container, ContainerWriter, MANIFEST_MAGIC};
use crate::error::{KiwiError, Result};
use crate::ids::{ClassId, ContentId, decode_chain, encode_chain};
use crate::model::{AccessDecl, Finding};
use crate::segment::FIELDS;

/// The revision of the manifest format.
pub const MANIFEST_REVISION: u32 = 1;

/// Section kinds of a manifest.
pub mod section {
    /// Revisions, lineage and settings.
    pub const META: u32 = 1;
    /// Governance files.
    pub const GOVERNANCE: u32 = 2;
    /// Segments and tombstones.
    pub const SEGMENTS: u32 = 3;
    /// Live classes.
    pub const CLASSES: u32 = 4;
    /// Live statistics.
    pub const STATS: u32 = 5;
    /// The document table.
    pub const DOCS: u32 = 6;
    /// Other tracked files.
    pub const FILES: u32 = 7;
    /// Lint state.
    pub const LINT: u32 = 8;
}

/// Where a corpus's documents come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    /// A Git commit.
    Git,
    /// A directory (`commit` is `dir:<hash>`).
    Directory,
    /// A record corpus fed through the ingest API.
    Records,
}

impl SourceKind {
    /// The stable name.
    pub fn name(self) -> &'static str {
        match self {
            SourceKind::Git => "git",
            SourceKind::Directory => "dir",
            SourceKind::Records => "records",
        }
    }

    /// Parses a name.
    pub fn parse(name: &str) -> Result<Self> {
        match name {
            "git" => Ok(SourceKind::Git),
            "dir" => Ok(SourceKind::Directory),
            "records" => Ok(SourceKind::Records),
            other => Err(KiwiError::InvalidInput(format!(
                "source `{other}` is not git, dir or records"
            ))),
        }
    }
}

/// The tier of a segment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// The base segment.
    Base,
    /// A delta on top of the base.
    Delta,
}

/// When deltas are merged into a new base.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MergePolicy {
    /// At most this many deltas (default 8).
    pub max_deltas: u32,
    /// Merge once dead atoms exceed this share of all stored atoms, in thousandths
    /// (default 300, 30 %).
    pub max_dead_permille: u32,
}

impl Default for MergePolicy {
    fn default() -> Self {
        Self {
            max_deltas: 8,
            max_dead_permille: 300,
        }
    }
}

/// Live statistics of the atoms of one class in one segment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClassStats {
    /// Live atoms.
    pub live: u64,
    /// Total length of each BM25F field over those atoms, in analyzed terms.
    pub lengths: [u64; FIELDS],
}

impl ClassStats {
    /// Adds another's counts.
    pub fn add(&mut self, other: &ClassStats) {
        self.live += other.live;
        for (a, b) in self.lengths.iter_mut().zip(other.lengths) {
            *a += b;
        }
    }

    /// Removes another's counts; fails when it would go below zero.
    pub fn sub(&mut self, other: &ClassStats) -> Result<()> {
        let underflow = || KiwiError::Corrupt("live statistics went below zero".into());
        self.live = self.live.checked_sub(other.live).ok_or_else(underflow)?;
        for (a, b) in self.lengths.iter_mut().zip(other.lengths) {
            *a = a.checked_sub(b).ok_or_else(underflow)?;
        }
        Ok(())
    }

    fn encode(&self, w: &mut Writer) {
        w.varint(self.live);
        for length in self.lengths {
            w.varint(length);
        }
    }

    fn decode(r: &mut Reader<'_>) -> Result<Self> {
        let live = r.varint()?;
        let mut lengths = [0u64; FIELDS];
        for slot in &mut lengths {
            *slot = r.varint()?;
        }
        Ok(Self { live, lengths })
    }
}

/// One segment of the snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct SegmentEntry {
    /// Its content address.
    pub id: ContentId,
    /// Base or delta.
    pub tier: Tier,
    /// Its length in bytes.
    pub bytes: u64,
    /// Documents stored in it (live or not).
    pub docs: u32,
    /// Atoms stored in it (live or not).
    pub atoms: u32,
    /// Local ids of its atoms that are no longer live.
    pub tombstones: RoaringBitmap,
}

/// One document of the snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestDoc {
    /// Path without `.md`.
    pub path: String,
    /// Index of its segment in [`Manifest::segments`].
    pub segment: u32,
    /// Its index in the segment's document table.
    pub doc: u32,
    /// Local id of its first atom in that segment.
    pub first_atom: u32,
    /// Number of atoms.
    pub atom_count: u32,
    /// The host's blob id of the file.
    pub blob: String,
    /// The compile key it was compiled under.
    pub compile_key: String,
    /// Its `review_by` date, rescanned at every snapshot.
    pub review_by: Option<String>,
    /// Its atoms' contribution to the live statistics, by class.
    pub stats: Vec<(ClassId, ClassStats)>,
}

/// One snapshot of a corpus.
#[derive(Debug, Clone, PartialEq)]
pub struct Manifest {
    /// How documents were compiled (part of every compile key).
    pub compile_revision: String,
    /// The engine version that wrote the manifest.
    pub engine: String,
    /// The corpus namespace.
    pub namespace: String,
    /// Where the documents come from.
    pub source: SourceKind,
    /// The commit (or flush) the snapshot is of.
    pub commit: String,
    /// The commit of the snapshot it was built from, if any.
    pub parent: Option<String>,
    /// The snapshot date (`YYYY-MM-DD`) review deadlines are checked against.
    pub as_of: String,
    /// The hash of the compile configuration.
    pub config_hash: [u8; 32],
    /// For a record corpus: the governance hash it uses.
    pub governance_pin: Option<[u8; 32]>,
    /// When deltas merge.
    pub merge: MergePolicy,
    /// Governance files `(path, bytes)`, sorted by path.
    pub governance: Vec<(String, Vec<u8>)>,
    /// Segments: the base (if any) first, then deltas oldest first.
    pub segments: Vec<SegmentEntry>,
    /// Classes with live atoms, sorted by id.
    pub classes: Vec<(ClassId, Vec<AccessDecl>)>,
    /// Live statistics per `(segment, class)`, only for classes with live atoms.
    pub stats: BTreeMap<(u32, ClassId), ClassStats>,
    /// Documents ordered by path.
    pub docs: Vec<ManifestDoc>,
    /// Other tracked files `(path, blob)`, sorted by path.
    pub files: Vec<(String, String)>,
    /// Lint findings, sorted.
    pub lint: Vec<Finding>,
}

impl Manifest {
    /// The governance hash: BLAKE3 over the governance files.
    pub fn governance_hash(&self) -> [u8; 32] {
        governance_hash(&self.governance)
    }

    /// A governance file's bytes.
    pub fn governance_file(&self, path: &str) -> Option<&[u8]> {
        self.governance
            .binary_search_by(|(p, _)| p.as_str().cmp(path))
            .ok()
            .map(|i| self.governance[i].1.as_slice())
    }

    /// The document at `path`.
    pub fn doc(&self, path: &str) -> Option<&ManifestDoc> {
        self.docs
            .binary_search_by(|d| d.path.as_str().cmp(path))
            .ok()
            .map(|i| &self.docs[i])
    }

    /// The live atom count.
    pub fn atoms(&self) -> u64 {
        self.docs.iter().map(|d| u64::from(d.atom_count)).sum()
    }

    /// Encodes the manifest.
    pub fn encode(&self) -> Result<Vec<u8>> {
        let class_index: BTreeMap<ClassId, u32> = self
            .classes
            .iter()
            .enumerate()
            .map(|(i, (id, _))| (*id, i as u32))
            .collect();
        let class_of = |id: &ClassId| -> Result<u32> {
            class_index
                .get(id)
                .copied()
                .ok_or_else(|| KiwiError::InvalidInput(format!("class {id} is not in the class table")))
        };
        let mut c = ContainerWriter::new(MANIFEST_MAGIC, MANIFEST_REVISION);

        let mut w = Writer::new();
        w.str(&self.compile_revision);
        w.str(&self.engine);
        w.str(&self.namespace);
        w.str(self.source.name());
        w.str(&self.commit);
        w.opt_str(self.parent.as_deref());
        w.str(&self.as_of);
        w.raw(&self.config_hash);
        match &self.governance_pin {
            Some(pin) => {
                w.u8(1);
                w.raw(pin);
            }
            None => w.u8(0),
        }
        w.u32(self.merge.max_deltas);
        w.u32(self.merge.max_dead_permille);
        c.section(section::META, w.into_bytes())?;

        let mut w = Writer::new();
        w.varint(self.governance.len() as u64);
        for (path, bytes) in &self.governance {
            w.str(path);
            w.bytes(bytes);
        }
        c.section(section::GOVERNANCE, w.into_bytes())?;

        let mut w = Writer::new();
        w.varint(self.segments.len() as u64);
        for segment in &self.segments {
            w.raw(&segment.id.0);
            w.u8(match segment.tier {
                Tier::Base => 0,
                Tier::Delta => 1,
            });
            w.u64(segment.bytes);
            w.u32(segment.docs);
            w.u32(segment.atoms);
            let mut bitmap = Vec::with_capacity(segment.tombstones.serialized_size());
            segment
                .tombstones
                .serialize_into(&mut bitmap)
                .map_err(|e| KiwiError::InvalidInput(format!("tombstones: {e}")))?;
            w.bytes(&bitmap);
        }
        c.section(section::SEGMENTS, w.into_bytes())?;

        let mut w = Writer::new();
        w.varint(self.classes.len() as u64);
        for (id, chain) in &self.classes {
            w.raw(&id.0);
            encode_chain(&mut w, chain);
        }
        c.section(section::CLASSES, w.into_bytes())?;

        let mut w = Writer::new();
        w.varint(self.stats.len() as u64);
        for ((segment, class), stats) in &self.stats {
            w.varint(u64::from(*segment));
            w.varint(u64::from(class_of(class)?));
            stats.encode(&mut w);
        }
        c.section(section::STATS, w.into_bytes())?;

        let mut table = RecordTableWriter::new();
        for doc in &self.docs {
            let mut w = Writer::new();
            w.str(&doc.path);
            w.u32(doc.segment);
            w.u32(doc.doc);
            w.u32(doc.first_atom);
            w.u32(doc.atom_count);
            w.str(&doc.blob);
            w.str(&doc.compile_key);
            w.opt_str(doc.review_by.as_deref());
            w.varint(doc.stats.len() as u64);
            for (class, stats) in &doc.stats {
                w.varint(u64::from(class_of(class)?));
                stats.encode(&mut w);
            }
            table.push(&w.into_bytes())?;
        }
        c.section(section::DOCS, table.finish())?;

        let mut w = Writer::new();
        w.varint(self.files.len() as u64);
        for (path, blob) in &self.files {
            w.str(path);
            w.str(blob);
        }
        c.section(section::FILES, w.into_bytes())?;

        let mut w = Writer::new();
        w.varint(self.lint.len() as u64);
        for finding in &self.lint {
            finding.encode(&mut w);
        }
        c.section(section::LINT, w.into_bytes())?;
        Ok(c.finish())
    }

    /// Decodes a manifest.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let c = Container::parse(bytes, MANIFEST_MAGIC)?;
        if c.header().revision != MANIFEST_REVISION {
            return Err(KiwiError::Format(format!(
                "manifest revision {} (this engine reads {MANIFEST_REVISION})",
                c.header().revision
            )));
        }
        let mut r = Reader::new(c.section(section::META)?);
        let compile_revision = r.string()?;
        let engine = r.string()?;
        let namespace = r.string()?;
        let source = SourceKind::parse(r.str()?)?;
        let commit = r.string()?;
        let parent = r.opt_string()?;
        let as_of = r.string()?;
        let config_hash = r.array()?;
        let governance_pin = if r.bool()? { Some(r.array()?) } else { None };
        let merge = MergePolicy {
            max_deltas: r.u32()?,
            max_dead_permille: r.u32()?,
        };
        r.finish("manifest meta")?;

        let mut r = Reader::new(c.section(section::GOVERNANCE)?);
        let count = r.count()?;
        let mut governance = Vec::with_capacity(count);
        for _ in 0..count {
            governance.push((r.string()?, r.bytes()?.to_vec()));
        }
        r.finish("governance")?;

        let mut r = Reader::new(c.section(section::SEGMENTS)?);
        let count = r.count()?;
        let mut segments = Vec::with_capacity(count);
        for _ in 0..count {
            let id = ContentId(r.array()?);
            let tier = match r.u8()? {
                0 => Tier::Base,
                1 => Tier::Delta,
                other => return Err(KiwiError::Corrupt(format!("segment tier {other}"))),
            };
            let bytes = r.u64()?;
            let docs = r.u32()?;
            let atoms = r.u32()?;
            let tombstones = RoaringBitmap::deserialize_from(r.bytes()?)
                .map_err(|e| KiwiError::Corrupt(format!("tombstones: {e}")))?;
            segments.push(SegmentEntry {
                id,
                tier,
                bytes,
                docs,
                atoms,
                tombstones,
            });
        }
        r.finish("segments")?;

        let mut r = Reader::new(c.section(section::CLASSES)?);
        let count = r.count()?;
        let mut classes: Vec<(ClassId, Vec<AccessDecl>)> = Vec::with_capacity(count);
        for _ in 0..count {
            let id = ClassId(r.array()?);
            let chain = decode_chain(&mut r)?;
            if ClassId::of_chain(&chain) != id || classes.last().is_some_and(|(last, _)| *last >= id) {
                return Err(KiwiError::Corrupt("the class table is inconsistent".into()));
            }
            classes.push((id, chain));
        }
        r.finish("classes")?;
        let class_at = |index: u64| -> Result<ClassId> {
            classes
                .get(index as usize)
                .map(|(id, _)| *id)
                .ok_or_else(|| KiwiError::Corrupt(format!("class index {index}")))
        };

        let mut r = Reader::new(c.section(section::STATS)?);
        let count = r.count()?;
        let mut stats = BTreeMap::new();
        for _ in 0..count {
            let segment = r.varint_u32()?;
            let class = class_at(r.varint()?)?;
            stats.insert((segment, class), ClassStats::decode(&mut r)?);
        }
        r.finish("stats")?;

        let table = RecordTable::parse(c.section(section::DOCS)?)?;
        let mut docs = Vec::with_capacity(table.len());
        for index in 0..table.len() {
            let mut r = Reader::new(table.get(index)?);
            let path = r.string()?;
            let segment = r.u32()?;
            let doc = r.u32()?;
            let first_atom = r.u32()?;
            let atom_count = r.u32()?;
            let blob = r.string()?;
            let compile_key = r.string()?;
            let review_by = r.opt_string()?;
            let count = r.count()?;
            let mut doc_stats = Vec::with_capacity(count);
            for _ in 0..count {
                let class = class_at(r.varint()?)?;
                doc_stats.push((class, ClassStats::decode(&mut r)?));
            }
            r.finish("manifest document")?;
            docs.push(ManifestDoc {
                path,
                segment,
                doc,
                first_atom,
                atom_count,
                blob,
                compile_key,
                review_by,
                stats: doc_stats,
            });
        }

        let mut r = Reader::new(c.section(section::FILES)?);
        let count = r.count()?;
        let mut files = Vec::with_capacity(count);
        for _ in 0..count {
            files.push((r.string()?, r.string()?));
        }
        r.finish("files")?;

        let mut r = Reader::new(c.section(section::LINT)?);
        let count = r.count()?;
        let mut lint = Vec::with_capacity(count);
        for _ in 0..count {
            lint.push(Finding::decode(&mut r)?);
        }
        r.finish("lint")?;

        let manifest = Self {
            compile_revision,
            engine,
            namespace,
            source,
            commit,
            parent,
            as_of,
            config_hash,
            governance_pin,
            merge,
            governance,
            segments,
            classes,
            stats,
            docs,
            files,
            lint,
        };
        manifest.validate()?;
        Ok(manifest)
    }

    /// Checks the invariants a reader relies on: documents sorted by unique path, each
    /// pointing into a segment it fits in.
    pub fn validate(&self) -> Result<()> {
        for pair in self.docs.windows(2) {
            if pair[0].path >= pair[1].path {
                return Err(KiwiError::Corrupt(format!(
                    "documents are not ordered by path at `{}`",
                    pair[1].path
                )));
            }
        }
        for doc in &self.docs {
            let segment = self
                .segments
                .get(doc.segment as usize)
                .ok_or_else(|| KiwiError::Corrupt(format!("`{}` names a missing segment", doc.path)))?;
            let end = u64::from(doc.first_atom) + u64::from(doc.atom_count);
            if doc.doc >= segment.docs || end > u64::from(segment.atoms) {
                return Err(KiwiError::Corrupt(format!(
                    "`{}` lies outside its segment",
                    doc.path
                )));
            }
        }
        for (segment, _) in self.stats.keys() {
            if *segment as usize >= self.segments.len() {
                return Err(KiwiError::Corrupt("statistics name a missing segment".into()));
            }
        }
        Ok(())
    }
}

/// The governance hash of a set of governance files.
pub fn governance_hash(files: &[(String, Vec<u8>)]) -> [u8; 32] {
    let mut w = Writer::new();
    w.str("kiwi-governance-1");
    w.varint(files.len() as u64);
    for (path, bytes) in files {
        w.str(path);
        w.bytes(bytes);
    }
    *blake3::hash(&w.into_bytes()).as_bytes()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::model::{Dep, Severity};

    pub(crate) fn sample() -> Manifest {
        let chain = vec![AccessDecl::new("internal", Vec::new())];
        let class = ClassId::of_chain(&chain);
        let stats = ClassStats {
            live: 2,
            lengths: [3, 4, 5, 6],
        };
        let mut tombstones = RoaringBitmap::new();
        tombstones.insert(1);
        Manifest {
            compile_revision: "c1".into(),
            engine: "0.3.0".into(),
            namespace: "acme".into(),
            source: SourceKind::Git,
            commit: "abc".into(),
            parent: Some("def".into()),
            as_of: "2026-12-01".into(),
            config_hash: [9; 32],
            governance_pin: None,
            merge: MergePolicy::default(),
            governance: vec![("KIWIOWNERS".into(), b"* label=internal\n".to_vec())],
            segments: vec![SegmentEntry {
                id: ContentId::of(b"segment"),
                tier: Tier::Base,
                bytes: 100,
                docs: 1,
                atoms: 3,
                tombstones,
            }],
            classes: vec![(class, chain)],
            stats: BTreeMap::from([((0, class), stats)]),
            docs: vec![ManifestDoc {
                path: "a".into(),
                segment: 0,
                doc: 0,
                first_atom: 0,
                atom_count: 2,
                blob: "b1".into(),
                compile_key: "k1".into(),
                review_by: Some("2026-01-01".into()),
                stats: vec![(class, stats)],
            }],
            files: vec![("KIWIOWNERS".into(), "b2".into())],
            lint: vec![Finding {
                severity: Severity::Warning,
                rule: "missing-owner".into(),
                id: "a".into(),
                message: "m".into(),
                subject: "a".into(),
                deps: vec![Dep::Doc("a".into())],
            }],
        }
    }

    #[test]
    fn manifests_round_trip_canonically() {
        let manifest = sample();
        let bytes = manifest.encode().unwrap();
        let decoded = Manifest::decode(&bytes).unwrap();
        assert_eq!(decoded, manifest);
        assert_eq!(decoded.encode().unwrap(), bytes);
        assert_eq!(
            decoded.governance_file("KIWIOWNERS"),
            Some(&b"* label=internal\n"[..])
        );
    }

    #[test]
    fn inconsistent_manifests_are_refused() {
        let mut manifest = sample();
        manifest.docs[0].segment = 4;
        assert!(manifest.validate().is_err());
        let mut manifest = sample();
        manifest.docs[0].first_atom = 2;
        assert!(manifest.validate().is_err());
        let mut bytes = sample().encode().unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        assert!(Manifest::decode(&bytes).is_err());
    }
}
