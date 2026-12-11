//! The coordinator: answers a tool call over the shards of one or several corpora,
//! scattering [shard operations](super::ops) in rounds and merging their answers.
//!
//! The coordinator does no I/O. Each round is a list of [`Call`]s handed to a
//! [`Cluster`]: shard operations, and the `Embedder` and `Reranker` ports. Natively the
//! cluster answers at once ([`LocalCluster`]); a host whose shards answer
//! asynchronously runs [`step`], which replays the calls already answered and stops at
//! the first round still to run, so the host loops `step → scatter → step` until the
//! answer (the coordinator is deterministic, so a replay asks exactly what it asked
//! before).
//!
//! Every shard answer is about visible atoms by global ordinal, and every merge sorts
//! by ordinal (or by score, then ordinal), so an answer is the same whatever the shard
//! layout, and the same for an incremental snapshot as for a fresh build of the same
//! commit.

mod driver;
mod literal;
mod map;
mod read;
mod resource;
mod search;
mod trace;

use std::any::Any;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;

use kiwi_core::model::{EdgeKind, ResolveMode, key_kind};
use kiwi_core::text;
use serde::{Deserialize, Serialize};

pub use driver::{LocalCluster, Replay, Step, step};

use super::api::*;
use super::config::QueryConfig;
use super::layout::{Layout, Snapshot, View};
use super::ops::*;
use crate::error::EngineError;

/// Empty rounds a run may ask in a row before it fails: no step of a tool loops on
/// nothing that long when it makes progress.
const MAX_IDLE_ROUNDS: usize = 1_024;
/// Rounds a run may take: far above any tool's (a deep trace or a long literal page takes
/// tens), so only a run that stopped making progress reaches it.
const MAX_ROUNDS: usize = 4_096;

/// Where a call goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "to", rename_all = "snake_case")]
pub enum Target {
    /// A shard of a corpus's current snapshot.
    Shard {
        /// The corpus, by its index in the call's corpora.
        corpus: usize,
        /// The shard, by its index in the corpus's layout.
        shard: usize,
    },
    /// A shard of the pinned snapshot of a resource call.
    Pinned {
        /// The shard, by its index in the pinned snapshot's layout.
        shard: usize,
    },
    /// The `Embedder` port, for a corpus's queries: request `{"texts": [...]}`, answer
    /// `{"vectors": [[...]]}`.
    Embed {
        /// The corpus.
        corpus: usize,
    },
    /// The `Reranker` port: request `{"query": "...", "passages": [...]}`, answer
    /// `{"scores": [...]}`.
    Rerank,
}

/// One call of a round.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    /// Where it goes.
    pub target: Target,
    /// The shard operation (`lookup`, `search`…), or `embed` / `rerank`.
    pub op: String,
    /// Its request, JSON.
    pub request: Vec<u8>,
}

/// The answer to a call: its bytes, or why it failed.
pub type Reply = std::result::Result<Vec<u8>, String>;

/// Why a coordinator run stopped before its answer.
#[derive(Debug)]
pub enum Stop {
    /// A round must run first.
    Suspend(Vec<Call>),
    /// The request is invalid; the message is the caller's.
    Invalid(String),
    /// A shard serves another snapshot, or its memtable changed: the call may run again.
    Stale(String),
    /// Something failed.
    Fail(EngineError),
}

impl From<EngineError> for Stop {
    fn from(error: EngineError) -> Self {
        Stop::Fail(error)
    }
}

impl From<kiwi_core::KiwiError> for Stop {
    fn from(error: kiwi_core::KiwiError) -> Self {
        Stop::Fail(error.into())
    }
}

/// The result of a coordinator run.
pub type Flow<T> = std::result::Result<T, Stop>;

fn invalid<T>(message: impl Into<String>) -> Flow<T> {
    Err(Stop::Invalid(message.into()))
}

/// Decoded shard answers kept between the steps of one run, by `(round, call)`.
pub type DecodeCache = RefCell<HashMap<(usize, usize), Rc<dyn Any>>>;

/// Runs rounds of calls.
pub trait Cluster {
    /// Answers every call of one round, in order.
    fn round(&mut self, calls: Vec<Call>) -> Flow<Vec<Reply>>;

    /// Where decoded answers are kept between steps, if anywhere.
    fn cache(&self) -> Option<Rc<DecodeCache>> {
        None
    }
}

/// One corpus a call reads.
#[derive(Debug, Clone)]
pub struct Corpus<'a> {
    /// Its current snapshot.
    pub snapshot: &'a Snapshot,
    /// Which shard holds which segment.
    pub layout: &'a Layout,
    /// The caller's view of it.
    pub view: View,
    /// Its answer settings.
    pub config: QueryConfig,
    /// When the corpus's queries can be embedded: the classes the embedder may read.
    pub embedder: Option<View>,
    /// When a reranker is configured: the classes it may read.
    pub reranker: Option<View>,
    /// For a record corpus: the shard holding its memtable.
    pub memtable: Option<usize>,
    /// The namespace its ids are qualified with in a federated answer, when not the
    /// snapshot's own: a server federating record corpora that share their governance
    /// (and so its `[corpus] namespace`) names each by its corpus.
    pub namespace: Option<String>,
    /// The corpus of the call (by index) whose snapshot's governance judges this one's
    /// memtable classes, when not its own: a record corpus is governed by its
    /// repository's current policy, not by the one of its last flush.
    pub judged_by: Option<usize>,
}

/// The pinned snapshot of an atom resource call.
#[derive(Debug, Clone)]
pub struct Pinned<'a> {
    /// The corpus it is a snapshot of.
    pub corpus: usize,
    /// The snapshot.
    pub snapshot: &'a Snapshot,
    /// Which shard holds which of its segments.
    pub layout: &'a Layout,
    /// The caller's view of it, under the current governance.
    pub view: View,
}

/// A tool call.
#[derive(Debug, Clone)]
pub enum Tool<'a> {
    /// `kiwi_map`.
    Map(MapRequest),
    /// `kiwi_search` (ranked, or with `literal`).
    Search(SearchRequest),
    /// `kiwi_read`.
    Read(ReadRequest),
    /// `kiwi_trace`.
    Trace(TraceRequest),
    /// The atom resource, with the pinned snapshot its `rev` names.
    Resource(ResourceRequest, Option<Pinned<'a>>),
}

impl Tool<'_> {
    /// The tool's name, as audit records name it.
    pub fn name(&self) -> &'static str {
        match self {
            Tool::Map(_) => "kiwi_map",
            Tool::Search(_) => "kiwi_search",
            Tool::Read(_) => "kiwi_read",
            Tool::Trace(_) => "kiwi_trace",
            Tool::Resource(..) => "resource",
        }
    }
}

/// A cursor in an answer: the host seals `payload` (encrypts and MACs it) and puts it at
/// `pointer` (a JSON pointer into the answer), and opens it again before passing it back
/// as `after`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cursor {
    /// Where the cursor sits in the answer.
    pub pointer: String,
    /// Its plain payload, as the answer holds it.
    pub payload: String,
}

/// What one corpus's audit record says of an answer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditPart {
    /// The corpus.
    pub namespace: String,
    /// The sections returned, by their corpus-local ids, in answer order.
    pub sections: Vec<String>,
    /// Matches withheld by the policy.
    pub blocked: u32,
    /// A retrieval tier failed; the answer must not be cached.
    pub degraded: bool,
}

/// A finished answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    /// The tool's answer, JSON, byte-stable.
    pub json: String,
    /// The cursor in it, when it has one.
    pub cursor: Option<Cursor>,
    /// One part per corpus of the call.
    pub audit: Vec<AuditPart>,
}

/// Answers `tool` over `corpora`, running rounds on `cluster`.
pub fn run(corpora: &[Corpus<'_>], tool: &Tool<'_>, cluster: &mut dyn Cluster) -> Flow<Answer> {
    if corpora.is_empty() {
        return invalid("a call reads at least one corpus");
    }
    let mut ctx = Ctx::new(corpora, cluster);
    ctx.load_overlays()?;
    match tool {
        Tool::Map(req) => map::map(&mut ctx, req),
        Tool::Search(req) if req.literal.is_some() => literal::literal(&mut ctx, req),
        Tool::Search(req) => search::search(&mut ctx, req),
        Tool::Read(req) => read::read(&mut ctx, req),
        Tool::Trace(req) => trace::trace(&mut ctx, req),
        Tool::Resource(req, pinned) => resource::resource(&mut ctx, req, pinned.as_ref()),
    }
}

/// The state of one run.
pub(crate) struct Ctx<'c, 'a> {
    corpora: &'c [Corpus<'a>],
    cluster: &'c mut dyn Cluster,
    audit: Vec<AuditPart>,
    /// Notices collected across corpora.
    warnings: BTreeSet<Warning>,
    /// Each corpus's documents: its snapshot's and its memtable's.
    docs: Rc<Vec<Docs<'a>>>,
    /// What every shard request carries.
    heads: Rc<Heads>,
    /// Rounds run.
    round: usize,
    /// Rounds asked in a row with no call in them.
    idle: usize,
    /// Each corpus's views, with the memtable classes they allow.
    views: Vec<Views>,
}

/// The views of one corpus during a run.
#[derive(Debug, Clone)]
pub(crate) struct Views {
    /// The caller's.
    pub view: View,
    /// The embedder's, when queries can be embedded.
    pub embedder: Option<View>,
    /// The reranker's, when one is configured.
    pub reranker: Option<View>,
    /// The memtable's classes the snapshot does not list.
    pub fresh: View,
}

/// A record corpus's memtable as a run reads it.
#[derive(Debug, Clone)]
pub(crate) struct Overlay {
    shard: usize,
    answer: OverlayResponse,
}

/// The documents of one corpus: its snapshot's, then its memtable's after every
/// snapshot atom.
#[derive(Debug, Clone)]
pub(crate) struct Docs<'a> {
    snapshot: &'a Snapshot,
    layout: &'a Layout,
    overlay: Option<Overlay>,
}

impl Docs<'_> {
    /// The ordinals `start..end` of the document `ord` belongs to.
    fn range(&self, ord: u32) -> Option<(u32, u32)> {
        if ord < self.snapshot.ords.total() {
            return self.snapshot.doc_range(ord);
        }
        let docs = &self.overlay.as_ref()?.answer.docs;
        let doc = &docs[docs.partition_point(|d| d.ord <= ord).checked_sub(1)?];
        (ord < doc.ord + doc.atoms).then_some((doc.ord, doc.ord + doc.atoms))
    }

    /// The path of the document `ord` belongs to.
    fn path(&self, ord: u32) -> &str {
        if ord < self.snapshot.ords.total() {
            return self.snapshot.path_of(ord).unwrap_or_default();
        }
        self.overlay
            .as_ref()
            .and_then(|o| {
                let docs = &o.answer.docs;
                docs.get(docs.partition_point(|d| d.ord <= ord).checked_sub(1)?)
            })
            .map_or("", |d| d.path.as_str())
    }

    /// The shard holding the document of `ord`.
    fn shard(&self, ord: u32) -> Option<usize> {
        if ord < self.snapshot.ords.total() {
            return self.layout.shard_of(self.snapshot, ord);
        }
        self.overlay.as_ref().map(|o| o.shard)
    }
}

/// What every shard request carries: each corpus's manifest and memtable state, and a
/// resource call's pinned manifest.
#[derive(Debug, Clone, Default)]
pub(crate) struct Heads {
    manifests: Vec<String>,
    overlays: Vec<Option<OverlayRef>>,
    pinned: Option<String>,
}

/// A round being put together.
pub(crate) struct Batch {
    calls: Vec<Call>,
    heads: Rc<Heads>,
}

impl Batch {
    fn push<T: Serialize>(&mut self, target: Target, op: &str, request: &T) -> Flow<usize> {
        let to_json = |value: &dyn erased::Json| value.json();
        let request = match target {
            Target::Shard { corpus, .. } => to_json(&Envelope {
                manifest: self.heads.manifests.get(corpus).cloned().unwrap_or_default(),
                overlay: self.heads.overlays.get(corpus).cloned().flatten(),
                request,
            }),
            Target::Pinned { .. } => to_json(&Envelope {
                manifest: self.heads.pinned.clone().unwrap_or_default(),
                overlay: None,
                request,
            }),
            Target::Embed { .. } | Target::Rerank => to_json(&request),
        }?;
        self.calls.push(Call {
            target,
            op: op.to_owned(),
            request,
        });
        Ok(self.calls.len() - 1)
    }

    fn is_empty(&self) -> bool {
        self.calls.is_empty()
    }
}

mod erased {
    //! Serialising through a trait object, so one closure serialises envelopes of any
    //! request.
    use super::{EngineError, Flow};

    pub trait Json {
        fn json(&self) -> Flow<Vec<u8>>;
    }

    impl<T: serde::Serialize> Json for T {
        fn json(&self) -> Flow<Vec<u8>> {
            serde_json::to_vec(self).map_err(|e| EngineError::Invalid(e.to_string()).into())
        }
    }
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Flow<T> {
    serde_json::from_slice(bytes)
        .map_err(|e| Stop::Fail(EngineError::Invalid(format!("a shard answer: {e}"))))
}

fn malformed<T>(what: &str) -> Flow<T> {
    Err(Stop::Fail(EngineError::Invalid(format!(
        "a shard answer: {what}"
    ))))
}

/// The replies of a round, by call index.
pub(crate) struct Replies {
    replies: Vec<Reply>,
    round: usize,
    cache: Option<Rc<DecodeCache>>,
}

impl Replies {
    fn shard<T: serde::de::DeserializeOwned + Clone + 'static>(&self, index: usize) -> Flow<T> {
        if let Some(cache) = &self.cache
            && let Some(value) = cache.borrow().get(&(self.round, index))
            && let Some(value) = value.downcast_ref::<T>()
        {
            return Ok(value.clone());
        }
        let value: T = match self.replies.get(index) {
            Some(Ok(bytes)) => decode(bytes)?,
            Some(Err(message)) if message.starts_with(STALE) => return Err(Stop::Stale(message.clone())),
            Some(Err(message)) => {
                return Err(Stop::Fail(EngineError::Invalid(format!(
                    "a shard failed: {message}"
                ))));
            }
            None => return Err(Stop::Fail(EngineError::Invalid("a round lost a reply".into()))),
        };
        if let Some(cache) = &self.cache {
            cache
                .borrow_mut()
                .insert((self.round, index), Rc::new(value.clone()));
        }
        Ok(value)
    }

    fn port(&self, index: usize) -> Option<&[u8]> {
        self.replies
            .get(index)
            .and_then(|r| r.as_ref().ok())
            .map(Vec::as_slice)
    }
}

/// Lookups of one corpus's keys, sent to each of its shards.
pub(crate) struct LookupHandle {
    calls: Vec<usize>,
    keys: usize,
}

impl LookupHandle {
    fn merge(&self, replies: &Replies) -> Flow<(Vec<KeyHits>, bool)> {
        let mut merged = vec![KeyHits::default(); self.keys];
        let mut any = false;
        for &call in &self.calls {
            let answer: LookupResponse = replies.shard(call)?;
            if answer.keys.len() != self.keys {
                return malformed("a lookup answered another number of keys");
            }
            any |= answer.any_candidate;
            for (slot, hits) in merged.iter_mut().zip(answer.keys) {
                slot.holders.extend(hits.holders);
                slot.hidden += hits.hidden;
                slot.hidden_id |= hits.hidden_id;
                if slot.hidden_owner.is_none() {
                    slot.hidden_owner = hits.hidden_owner;
                }
            }
        }
        for slot in &mut merged {
            slot.holders.sort_by_key(|h| h.ord);
        }
        Ok((merged, any))
    }
}

/// Incoming edges of one corpus's keys, from each of its shards.
pub(crate) struct IncomingHandle {
    calls: Vec<usize>,
    keys: usize,
}

impl IncomingHandle {
    fn merge(&self, replies: &Replies) -> Flow<Vec<Vec<InEdge>>> {
        let mut merged = vec![Vec::new(); self.keys];
        for &call in &self.calls {
            let answer: IncomingResponse = replies.shard(call)?;
            if answer.keys.len() != self.keys {
                return malformed("an edge lookup answered another number of keys");
            }
            for (slot, edges) in merged.iter_mut().zip(answer.keys) {
                slot.extend(edges);
            }
        }
        for slot in &mut merged {
            slot.sort_by_key(|e| (e.from, e.index));
        }
        Ok(merged)
    }
}

/// Atoms of one corpus, each range sent to the shard that holds it.
pub(crate) struct AtomsHandle {
    calls: Vec<usize>,
}

/// Atoms and documents, by ordinal.
#[derive(Debug, Default)]
pub(crate) struct Atoms {
    atoms: BTreeMap<u32, AtomInfo>,
    docs: BTreeMap<u32, DocInfo>,
}

impl Atoms {
    fn get(&self, ord: u32) -> Option<&AtomInfo> {
        self.atoms.get(&ord)
    }

    fn fields(&self, ord: u32) -> Option<&AtomFields> {
        self.atoms.get(&ord).and_then(|a| a.fields.as_ref())
    }

    fn doc(&self, root: u32) -> Option<&DocInfo> {
        self.docs.get(&root)
    }

    fn extend(&mut self, other: Atoms) {
        self.atoms.extend(other.atoms);
        self.docs.extend(other.docs);
    }
}

impl AtomsHandle {
    fn merge(&self, replies: &Replies) -> Flow<Atoms> {
        let mut out = Atoms::default();
        for &call in &self.calls {
            let answer: AtomsResponse = replies.shard(call)?;
            for atom in answer.atoms {
                out.atoms.insert(atom.ord, atom);
            }
            for doc in answer.docs {
                out.docs.insert(doc.root, doc);
            }
        }
        Ok(out)
    }
}

/// What atoms to fetch.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Want {
    body: bool,
    edges: bool,
    docs: bool,
}

/// How an id resolved in its corpus.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Resolved {
    /// A visible atom.
    Visible(Holder),
    /// An atom outside the view (with its document's owner when stubs are wanted).
    Hidden(Option<String>),
    /// Nothing.
    Missing,
}

/// Where an asked id lives.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Located {
    /// In corpus `corpus`, as `local`, resolved.
    Found {
        corpus: usize,
        local: String,
        resolved: Resolved,
    },
    /// Nowhere the caller can see.
    Missing,
}

/// The kinds an edge of resolve mode `mode` needs of its target's key.
fn wanted_kinds(mode: u8) -> u8 {
    match ResolveMode::from_u8(mode) {
        Ok(ResolveMode::Document | ResolveMode::Mention) => key_kind::DOC_ID,
        Ok(ResolveMode::Link) => key_kind::IDS,
        Ok(ResolveMode::External) | Err(_) => 0,
    }
}

/// The visible atom an edge's key resolves to, among a key's holders.
fn resolve_edge(hits: &KeyHits, mode: u8) -> Option<&Holder> {
    let wanted = wanted_kinds(mode);
    if wanted == 0 {
        return None;
    }
    hits.holders.iter().find(|h| h.kinds & wanted != 0)
}

/// The keys that name an atom, with the kinds each has for it: its id and aliases, and
/// for a document root its path and document id.
fn atom_keys(id: &str, aliases: &[String], root: Option<(&str, Option<&str>)>) -> Vec<(String, u8)> {
    let mut keys: BTreeMap<String, u8> = BTreeMap::new();
    let mut add = |key: String, kind: u8| {
        if !key.is_empty() {
            *keys.entry(key).or_insert(0) |= kind;
        }
    };
    add(text::key(id), key_kind::ATOM_ID);
    for alias in aliases {
        add(text::key(alias), key_kind::ATOM_ID);
    }
    if let Some((path, doc_id)) = root {
        add(text::key(path), key_kind::DOC_ID);
        if let Some(doc_id) = doc_id {
            add(text::key(doc_id), key_kind::DOC_ID);
        }
    }
    keys.into_iter().collect()
}

/// An atom with the keys that name it.
pub(crate) type KeyedAtom = (u32, Vec<(String, u8)>);

/// The visible incoming edges of an atom from the edges of its keys: those whose mode
/// resolves through the key's kinds, each once.
fn edges_into(keys: &[(String, u8)], edges: &[Vec<InEdge>]) -> Vec<InEdge> {
    let mut seen = BTreeSet::new();
    let mut out: Vec<InEdge> = Vec::new();
    for ((_, kinds), list) in keys.iter().zip(edges) {
        for edge in list {
            if wanted_kinds(edge.mode) & kinds != 0 && seen.insert((edge.from, edge.index)) {
                out.push(edge.clone());
            }
        }
    }
    out.sort_by_key(|e| (e.from, e.index));
    out
}

fn edge_name(kind: u8) -> Option<&'static str> {
    EdgeKind::from_u8(kind).map(EdgeKind::name)
}

impl<'c, 'a> Ctx<'c, 'a> {
    fn new(corpora: &'c [Corpus<'a>], cluster: &'c mut dyn Cluster) -> Self {
        let audit = corpora
            .iter()
            .map(|c| AuditPart {
                namespace: c
                    .namespace
                    .clone()
                    .unwrap_or_else(|| c.snapshot.manifest.namespace.clone()),
                ..AuditPart::default()
            })
            .collect();
        let heads = Heads {
            manifests: corpora.iter().map(|c| c.snapshot.id.to_hex()).collect(),
            overlays: vec![None; corpora.len()],
            pinned: None,
        };
        let docs = corpora
            .iter()
            .map(|c| Docs {
                snapshot: c.snapshot,
                layout: c.layout,
                overlay: None,
            })
            .collect();
        Self {
            corpora,
            cluster,
            audit,
            warnings: BTreeSet::new(),
            docs: Rc::new(docs),
            heads: Rc::new(heads),
            round: 0,
            idle: 0,
            views: corpora
                .iter()
                .map(|c| Views {
                    view: c.view.clone(),
                    embedder: c.embedder.clone(),
                    reranker: c.reranker.clone(),
                    fresh: View::default(),
                })
                .collect(),
        }
    }

    /// Names the pinned snapshot a resource call's pinned requests are for.
    fn set_pinned(&mut self, manifest: String) {
        let mut heads = (*self.heads).clone();
        heads.pinned = Some(manifest);
        self.heads = Rc::new(heads);
    }

    /// A new round.
    fn batch(&self) -> Batch {
        Batch {
            calls: Vec::new(),
            heads: Rc::clone(&self.heads),
        }
    }

    /// Reads the memtables of the record corpora: a round to each memtable's shard,
    /// whose answer every later request names.
    fn load_overlays(&mut self) -> Flow<()> {
        let mut batch = self.batch();
        let mut calls = Vec::new();
        for (c, corpus) in self.corpora.iter().enumerate() {
            if let Some(shard) = corpus.memtable {
                if shard >= corpus.layout.shards.len() {
                    return Err(Stop::Fail(EngineError::Invalid(format!(
                        "corpus {c} names memtable shard {shard} of {}",
                        corpus.layout.shards.len()
                    ))));
                }
                calls.push((
                    c,
                    shard,
                    batch.push(Target::Shard { corpus: c, shard }, op::OVERLAY, &())?,
                ));
            }
        }
        if calls.is_empty() {
            return Ok(());
        }
        let replies = self.run(batch)?;
        let mut heads = (*self.heads).clone();
        let mut docs = (*self.docs).clone();
        for (c, shard, call) in calls {
            let answer: OverlayResponse = replies.shard(call)?;
            let total = self.corpora[c].snapshot.ords.total();
            let mut next = total;
            for doc in &answer.docs {
                if doc.ord != next {
                    return malformed("a memtable's documents are out of order");
                }
                next = next
                    .checked_add(doc.atoms)
                    .ok_or(Stop::Fail(EngineError::Invalid(
                        "a memtable overflows the ordinals".into(),
                    )))?;
            }
            heads.overlays[c] = Some(OverlayRef {
                version: answer.version.clone(),
                excluded: answer.excluded.clone(),
            });
            self.judge_fresh(c, &answer.classes)?;
            docs[c].overlay = Some(Overlay { shard, answer });
        }
        self.heads = Rc::new(heads);
        self.docs = Rc::new(docs);
        Ok(())
    }

    /// Judges the memtable classes of corpus `c` its snapshot does not list, for every
    /// view of the corpus that knows its judge.
    fn judge_fresh(&mut self, c: usize, classes: &[OverlayClass]) -> Flow<()> {
        if classes.is_empty() {
            return Ok(());
        }
        let manifest = &self.corpora[c].snapshot.manifest;
        let judge = self.corpora[c].judged_by.unwrap_or(c);
        let Some(judging) = self.corpora.get(judge) else {
            return Err(Stop::Fail(EngineError::Invalid(format!(
                "corpus {c} is judged by corpus {judge}, which the call does not read"
            ))));
        };
        let policy = &judging.snapshot.manifest;
        let mut chains = Vec::with_capacity(classes.len());
        for class in classes {
            let Ok(id) = kiwi_core::ClassId::from_hex(&class.class) else {
                return malformed("a memtable class is not a class id");
            };
            if id != kiwi_core::ClassId::of_chain(&class.chain) {
                return malformed("a memtable class does not match its chain");
            }
            if !manifest.classes.iter().any(|(known, _)| *known == id) {
                chains.push((id, class.chain.clone()));
            }
        }
        if chains.is_empty() {
            return Ok(());
        }
        let governance = crate::Governance::parse(policy.governance.clone()).map_err(Stop::Fail)?;
        let views = &mut self.views[c];
        views.view = views
            .view
            .with_classes(&governance, &chains)
            .map_err(Stop::Fail)?;
        if let Some(embedder) = &views.embedder {
            views.embedder = Some(embedder.with_classes(&governance, &chains).map_err(Stop::Fail)?);
        }
        if let Some(reranker) = &views.reranker {
            views.reranker = Some(reranker.with_classes(&governance, &chains).map_err(Stop::Fail)?);
        }
        views.fresh = View::new(chains.iter().map(|(id, _)| *id));
        Ok(())
    }

    /// Corpus `c`'s views for this run.
    fn views(&self, c: usize) -> &Views {
        &self.views[c]
    }

    fn federated(&self) -> bool {
        self.corpora.len() > 1
    }

    fn corpus(&self, c: usize) -> &Corpus<'a> {
        &self.corpora[c]
    }

    fn namespace(&self, c: usize) -> &str {
        let corpus = &self.corpora[c];
        corpus
            .namespace
            .as_deref()
            .unwrap_or(&corpus.snapshot.manifest.namespace)
    }

    /// Whether the caller can see anything of corpus `c`.
    fn visible(&self, c: usize) -> bool {
        let corpus = &self.corpora[c];
        let view = &self.views[c].view;
        view.sees_any(&corpus.snapshot.manifest)
            || self.docs[c].overlay.as_ref().is_some_and(|o| {
                o.answer
                    .stats
                    .iter()
                    .any(|s| kiwi_core::ClassId::from_hex(&s.class).is_ok_and(|class| view.allows(&class)))
            })
    }

    /// The corpus whose settings shape a federated answer: the first one the caller can
    /// see.
    fn lead(&self) -> Option<usize> {
        (0..self.corpora.len()).find(|&c| self.visible(c))
    }

    fn settings(&self) -> QueryConfig {
        self.lead()
            .map_or_else(|| self.corpora[0].config, |c| self.corpora[c].config)
    }

    fn qualify(&self, c: usize, id: &str) -> String {
        if self.federated() {
            format!("{}:{id}", self.namespace(c))
        } else {
            id.to_owned()
        }
    }

    fn unqualify<'i>(&self, c: usize, id: &'i str) -> &'i str {
        if !self.federated() {
            return id;
        }
        id.strip_prefix(self.namespace(c))
            .and_then(|rest| rest.strip_prefix(':'))
            .unwrap_or(id)
    }

    /// Whether `filters` keep corpus `c` (they name no namespace, or its own).
    fn in_namespaces(&self, c: usize, filters: &Filters) -> bool {
        filters.namespace.is_empty() || filters.namespace.iter().any(|ns| ns == self.namespace(c))
    }

    /// The corpus a namespace names, when the caller can see anything of it.
    fn namespace_index(&self, namespace: &str) -> Option<usize> {
        (0..self.corpora.len()).find(|&c| self.namespace(c) == namespace && self.visible(c))
    }

    /// The snapshot fields of an answer.
    fn snapshots(&self) -> (String, BTreeMap<String, String>) {
        if !self.federated() {
            return (self.corpora[0].snapshot.manifest.commit.clone(), BTreeMap::new());
        }
        let map: BTreeMap<String, String> = (0..self.corpora.len())
            .filter(|&c| self.visible(c))
            .map(|c| {
                (
                    self.namespace(c).to_owned(),
                    self.corpora[c].snapshot.manifest.commit.clone(),
                )
            })
            .collect();
        let mut hasher = blake3::Hasher::new();
        for (namespace, snapshot) in &map {
            hasher.update(namespace.as_bytes());
            hasher.update(b"@");
            hasher.update(snapshot.as_bytes());
            hasher.update(b"\n");
        }
        (format!("fed-{}", &hasher.finalize().to_hex()[..16]), map)
    }

    fn view_hex(&self, c: usize) -> Vec<String> {
        self.views[c].view.to_hex()
    }

    fn shards(&self, c: usize) -> usize {
        self.corpora[c].layout.shards.len()
    }

    /// Runs a round.
    fn run(&mut self, batch: Batch) -> Flow<Replies> {
        if batch.is_empty() {
            // A loop that keeps asking nothing waits on an answer that never comes: it
            // fails rather than spin, whatever request or replies led it there.
            self.idle += 1;
            if self.idle > MAX_IDLE_ROUNDS {
                return Err(Stop::Fail(EngineError::Invalid(format!(
                    "the run asked no shard {MAX_IDLE_ROUNDS} times in a row"
                ))));
            }
            return Ok(Replies {
                replies: Vec::new(),
                round: usize::MAX,
                cache: None,
            });
        }
        self.idle = 0;
        if self.round >= MAX_ROUNDS {
            return Err(Stop::Fail(EngineError::Invalid(format!(
                "the run took more than {MAX_ROUNDS} rounds"
            ))));
        }
        let expected = batch.calls.len();
        let replies = self.cluster.round(batch.calls)?;
        if replies.len() != expected {
            return Err(Stop::Fail(EngineError::Invalid(format!(
                "a round of {expected} calls got {} replies",
                replies.len()
            ))));
        }
        let round = self.round;
        self.round += 1;
        Ok(Replies {
            replies,
            round,
            cache: self.cluster.cache(),
        })
    }

    fn add_lookup(
        &self,
        batch: &mut Batch,
        c: usize,
        keys: Vec<String>,
        kinds: Vec<u8>,
        filters: Option<&Filters>,
        probe: bool,
    ) -> Flow<LookupHandle> {
        let count = keys.len();
        let request = LookupRequest {
            view: self.view_hex(c),
            filters: filters.cloned(),
            keys,
            kinds,
            stub: self.corpora[c].config.stub(),
            probe,
        };
        let mut calls = Vec::new();
        for shard in 0..self.shards(c) {
            calls.push(batch.push(Target::Shard { corpus: c, shard }, op::LOOKUP, &request)?);
        }
        Ok(LookupHandle { calls, keys: count })
    }

    fn add_incoming(
        &self,
        batch: &mut Batch,
        c: usize,
        keys: Vec<String>,
        filters: Option<&Filters>,
    ) -> Flow<IncomingHandle> {
        let count = keys.len();
        let request = IncomingRequest {
            view: self.view_hex(c),
            filters: filters.cloned(),
            keys,
        };
        let mut calls = Vec::new();
        for shard in 0..self.shards(c) {
            calls.push(batch.push(Target::Shard { corpus: c, shard }, op::INCOMING, &request)?);
        }
        Ok(IncomingHandle { calls, keys: count })
    }

    fn add_atoms(&self, batch: &mut Batch, c: usize, ranges: &[(u32, u32)], want: Want) -> Flow<AtomsHandle> {
        let mut by_shard: BTreeMap<usize, Vec<(u32, u32)>> = BTreeMap::new();
        for &(start, count) in ranges {
            if count == 0 {
                continue;
            }
            if let Some(shard) = self.docs[c].shard(start) {
                by_shard.entry(shard).or_default().push((start, count));
            }
        }
        let mut calls = Vec::new();
        for (shard, ranges) in by_shard {
            let request = AtomsRequest {
                view: self.view_hex(c),
                ranges,
                body: want.body,
                edges: want.edges,
                docs: want.docs,
            };
            calls.push(batch.push(Target::Shard { corpus: c, shard }, op::ATOMS, &request)?);
        }
        Ok(AtomsHandle { calls })
    }

    /// Fetches atoms of one corpus in a round of its own.
    fn atoms(&mut self, c: usize, ranges: &[(u32, u32)], want: Want) -> Flow<Atoms> {
        let mut batch = self.batch();
        let handle = self.add_atoms(&mut batch, c, ranges, want)?;
        let replies = self.run(batch)?;
        handle.merge(&replies)
    }

    /// The ordinal range of the document `ord` belongs to, as an atoms range.
    fn doc_range(&self, c: usize, ord: u32) -> Option<(u32, u32)> {
        self.docs[c].range(ord).map(|(start, end)| (start, end - start))
    }

    fn root_of(&self, c: usize, ord: u32) -> u32 {
        self.docs[c].range(ord).map_or(ord, |(start, _)| start)
    }

    fn path_of(&self, c: usize, ord: u32) -> &str {
        self.docs[c].path(ord)
    }

    /// How each id resolves in its corpus. Ids are resolved in one round: `ns:id`
    /// names a corpus the caller can see; a bare id on a federated call must name a
    /// visible atom in exactly one corpus.
    fn locate(&mut self, ids: &[String]) -> Flow<Vec<Located>> {
        /// Where to look an id up.
        enum Plan {
            /// In one corpus, by this local id.
            Named(usize, String),
            /// In every corpus the caller can see.
            Bare(Vec<usize>),
        }
        let plans: Vec<Plan> = ids
            .iter()
            .map(|id| {
                if !self.federated() {
                    return Plan::Named(0, id.clone());
                }
                if let Some((namespace, rest)) = id.split_once(':')
                    && let Some(c) = self.namespace_index(namespace)
                {
                    return Plan::Named(c, rest.to_owned());
                }
                Plan::Bare((0..self.corpora.len()).filter(|&c| self.visible(c)).collect())
            })
            .collect();
        let mut keys: BTreeMap<usize, BTreeSet<String>> = BTreeMap::new();
        for (id, plan) in ids.iter().zip(&plans) {
            match plan {
                Plan::Named(c, local) => {
                    keys.entry(*c).or_default().insert(text::key(local));
                }
                Plan::Bare(corpora) => {
                    for c in corpora {
                        keys.entry(*c).or_default().insert(text::key(id));
                    }
                }
            }
        }
        let mut batch = self.batch();
        let mut handles = Vec::new();
        for (c, list) in keys {
            let list: Vec<String> = list.into_iter().collect();
            let kinds = vec![key_kind::IDS; list.len()];
            let handle = self.add_lookup(&mut batch, c, list.clone(), kinds, None, false)?;
            handles.push((c, list, handle));
        }
        let replies = self.run(batch)?;
        let mut found: BTreeMap<(usize, String), KeyHits> = BTreeMap::new();
        for (c, list, handle) in handles {
            let (hits, _) = handle.merge(&replies)?;
            for (key, hits) in list.into_iter().zip(hits) {
                found.insert((c, key), hits);
            }
        }
        let resolve = |c: usize, local: &str| -> Resolved {
            let Some(hits) = found.get(&(c, text::key(local))) else {
                return Resolved::Missing;
            };
            match hits.holders.iter().find(|h| h.kinds & key_kind::IDS != 0) {
                Some(holder) => Resolved::Visible(holder.clone()),
                None if hits.hidden_id => Resolved::Hidden(hits.hidden_owner.clone()),
                None => Resolved::Missing,
            }
        };
        let mut out = Vec::with_capacity(ids.len());
        for (id, plan) in ids.iter().zip(&plans) {
            match plan {
                Plan::Named(c, local) => out.push(Located::Found {
                    corpus: *c,
                    local: local.clone(),
                    resolved: resolve(*c, local),
                }),
                Plan::Bare(corpora) => {
                    let visible: Vec<(usize, Resolved)> = corpora
                        .iter()
                        .map(|c| (*c, resolve(*c, id)))
                        .filter(|(_, r)| matches!(r, Resolved::Visible(_)))
                        .collect();
                    match visible.as_slice() {
                        [] => out.push(Located::Missing),
                        [(c, resolved)] => out.push(Located::Found {
                            corpus: *c,
                            local: id.clone(),
                            resolved: resolved.clone(),
                        }),
                        many => {
                            return invalid(format!(
                                "`{id}` exists in several namespaces ({}); qualify it as namespace:id",
                                many.iter()
                                    .map(|(c, _)| self.namespace(*c).to_owned())
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            ));
                        }
                    }
                }
            }
        }
        Ok(out)
    }

    /// The notices an atom's document deserves.
    fn note_warnings(&self, c: usize, id: &str, doc: &DocInfo, warnings: &mut BTreeSet<Warning>) {
        let as_of = &self.corpora[c].snapshot.manifest.as_of;
        let id = self.qualify(c, id);
        if let Some(review_by) = &doc.meta.review_by
            && review_by.as_str() < as_of.as_str()
        {
            warnings.insert(Warning::ReviewOverdue {
                id: id.clone(),
                review_by: review_by.clone(),
            });
        }
        match doc.meta.status.as_str() {
            "deprecated" => {
                warnings.insert(Warning::Deprecated { id });
            }
            status @ ("draft" | "review") => {
                warnings.insert(Warning::Unapproved {
                    id,
                    status: status.to_owned(),
                });
            }
            _ => {}
        }
    }

    /// Records sections returned from corpus `c`.
    fn audit_sections(&mut self, c: usize, ids: impl IntoIterator<Item = String>) {
        self.audit[c].sections.extend(ids);
    }

    fn finish<R: Serialize>(&mut self, response: &R, cursor: Option<Cursor>) -> Flow<Answer> {
        let json = serde_json::to_string(response).map_err(|e| EngineError::Invalid(e.to_string()))?;
        Ok(Answer {
            json,
            cursor,
            audit: std::mem::take(&mut self.audit),
        })
    }
}
