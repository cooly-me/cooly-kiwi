//! The operations a shard answers, as JSON: each answers for the documents of the
//! segments it holds, about atoms inside the caller's view only, by global ordinal, so
//! the coordinator's merge of every shard's answer is the same whatever the layout.
//!
//! | Op | Answers |
//! | --- | --- |
//! | `lookup` | the visible atoms each exact key names, with their kinds, status and glossary terms |
//! | `incoming` | the visible edges that name each key |
//! | `atoms` | atoms by ordinal range: structure for every atom, fields for visible ones; bodies, edges and documents on request |
//! | `stats` | live document frequencies of terms per field in the view (search phase 1), and the dense candidates by Hamming distance |
//! | `search` | BM25F scores with the global statistics (phase 2), int8 rescoring of the dense candidates, a listing by filters |
//! | `map` | the visible tree of a scope to a depth, with node costs and counts |
//! | `literal` | the lines holding a string, from a cursor, up to a page's budget |
//! | `paragraphs` | whether visible or hidden atoms hold each paragraph hash |
//! | `overlay` | the shard's memtable: its version, the snapshot documents it replaces, its documents and statistics |
//!
//! Every request travels in an [`Envelope`] naming the snapshot it is for (and the
//! memtable version the run saw): a shard serving another snapshot, or whose memtable
//! changed, refuses it with an error starting with [`STALE`], so a run never mixes
//! snapshots; the server runs the call again.

use std::collections::BTreeMap;

use kiwi_core::model::{Meta, Tokens};
use serde::{Deserialize, Serialize};

use super::api::Filters;

/// The start of a shard's refusal of a request for another snapshot or memtable.
pub const STALE: &str = "stale_manifest";

/// The memtable state a run saw, and the snapshot documents it replaces.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OverlayRef {
    /// The memtable's version, from `overlay`.
    pub version: String,
    /// The snapshot's documents (manifest indexes) the memtable replaces or deletes.
    pub excluded: Vec<u32>,
}

/// A request as it travels: the snapshot it is for, the memtable state, the operation's
/// own request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope<T> {
    /// The manifest's content id, hex.
    pub manifest: String,
    /// The memtable state, for a corpus with one.
    #[serde(default)]
    pub overlay: Option<OverlayRef>,
    /// The operation's request.
    pub request: T,
}

/// A shard operation's name.
pub mod op {
    /// See [`super::LookupRequest`].
    pub const LOOKUP: &str = "lookup";
    /// See [`super::IncomingRequest`].
    pub const INCOMING: &str = "incoming";
    /// See [`super::AtomsRequest`].
    pub const ATOMS: &str = "atoms";
    /// See [`super::StatsRequest`].
    pub const STATS: &str = "stats";
    /// See [`super::SearchOpRequest`].
    pub const SEARCH: &str = "search";
    /// See [`super::MapOpRequest`].
    pub const MAP: &str = "map";
    /// See [`super::LiteralOpRequest`].
    pub const LITERAL: &str = "literal";
    /// See [`super::ParagraphsRequest`].
    pub const PARAGRAPHS: &str = "paragraphs";
    /// See [`super::OverlayResponse`].
    pub const OVERLAY: &str = "overlay";
}

/// A memtable document as the overlay lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayDoc {
    /// Its path.
    pub path: String,
    /// The ordinal of its root (after every snapshot atom).
    pub ord: u32,
    /// Its atoms.
    pub atoms: u32,
}

/// One class's live statistics among memtable documents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayStats {
    /// The class, hex.
    pub class: String,
    /// Live atoms.
    pub live: u64,
    /// Total field lengths.
    pub lengths: [u64; 4],
}

/// The answer to `overlay`: the memtable a run will read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayResponse {
    /// Its version.
    pub version: String,
    /// The snapshot documents (manifest indexes) it replaces or deletes.
    pub excluded: Vec<u32>,
    /// Its documents, by path (their ordinals follow every snapshot atom).
    pub docs: Vec<OverlayDoc>,
    /// Its live statistics per class.
    pub stats: Vec<OverlayStats>,
    /// The classes of its records the snapshot does not list, with their chains, for
    /// views to judge.
    #[serde(default)]
    pub classes: Vec<OverlayClass>,
}

/// A memtable class the snapshot does not list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayClass {
    /// The class, hex.
    pub class: String,
    /// Its access chain.
    pub chain: Vec<kiwi_core::model::AccessDecl>,
}

/// Exact-key lookups.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LookupRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// Filters that decide each holder's `cand`.
    #[serde(default)]
    pub filters: Option<Filters>,
    /// Folded keys.
    pub keys: Vec<String>,
    /// Per key, the kinds wanted (`key_kind` bits): holders with none of them are
    /// skipped unread. Absent, every kind.
    #[serde(default)]
    pub kinds: Vec<u8>,
    /// Whether the owner of a hidden atom an id names is wanted (hidden stubs).
    #[serde(default)]
    pub stub: bool,
    /// Whether to say if any visible atom passes the filters.
    #[serde(default)]
    pub probe: bool,
}

/// A visible atom a key names.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Holder {
    /// Its ordinal.
    pub ord: u32,
    /// The kinds the key has for it.
    pub kinds: u8,
    /// Its id.
    pub id: String,
    /// The ordinal of its document's root.
    pub root: u32,
    /// Its document's status.
    pub status: String,
    /// Whether it passes the filters.
    pub cand: bool,
    /// The glossary definitions it holds: term then aliases.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub terms: Vec<Vec<String>>,
}

/// What one key names in a shard.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct KeyHits {
    /// The visible atoms, by ordinal.
    pub holders: Vec<Holder>,
    /// Live atoms outside the view it names.
    pub hidden: u32,
    /// Whether it names, as an id, an atom outside the view.
    pub hidden_id: bool,
    /// With `stub`: the owner of that atom's document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden_owner: Option<String>,
}

/// The answer to a [`LookupRequest`], one entry per key.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LookupResponse {
    /// Per key, in request order.
    pub keys: Vec<KeyHits>,
    /// With `probe`: whether any visible atom of the shard passes the filters.
    #[serde(default)]
    pub any_candidate: bool,
}

/// Edges by the key they name.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IncomingRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// Filters that decide each edge's `root_cand`.
    #[serde(default)]
    pub filters: Option<Filters>,
    /// Folded keys.
    pub keys: Vec<String>,
}

/// An edge from a visible atom.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InEdge {
    /// The source's ordinal.
    pub from: u32,
    /// The source's id.
    pub from_id: String,
    /// The ordinal of the source's document root.
    pub root: u32,
    /// That document's status.
    pub root_status: String,
    /// Whether that document passes the filters.
    pub root_cand: bool,
    /// The edge kind (`EdgeKind::as_u8`).
    pub kind: u8,
    /// How it resolves (`ResolveMode::as_u8`).
    pub mode: u8,
    /// Its position among its source's edges.
    pub index: u32,
}

/// The answer to an [`IncomingRequest`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IncomingResponse {
    /// Per key, in request order: the edges by source ordinal.
    pub keys: Vec<Vec<InEdge>>,
}

/// Atoms by ordinal range.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AtomsRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// `(first ordinal, count)` ranges.
    pub ranges: Vec<(u32, u32)>,
    /// Whether visible atoms' L2 bodies are wanted.
    #[serde(default)]
    pub body: bool,
    /// Whether visible atoms' outgoing edges are wanted.
    #[serde(default)]
    pub edges: bool,
    /// Whether the documents of visible atoms are wanted.
    #[serde(default)]
    pub docs: bool,
}

/// An outgoing edge, symbolic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutEdge {
    /// The edge kind (`EdgeKind::as_u8`).
    pub kind: u8,
    /// How it resolves (`ResolveMode::as_u8`).
    pub mode: u8,
    /// The folded key it names.
    pub key: String,
    /// The target as written.
    pub target: String,
}

/// One atom: its place for every atom, its fields only when visible.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AtomInfo {
    /// Its ordinal.
    pub ord: u32,
    /// Whether the caller may read it.
    pub visible: bool,
    /// Its parent's ordinal.
    pub parent: Option<u32>,
    /// Its anchor.
    pub anchor: String,
    /// The rest, when visible.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<AtomFields>,
}

/// The fields of a visible atom.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AtomFields {
    /// Its id.
    pub id: String,
    /// Heading text.
    pub title: String,
    /// L0.
    pub l0: String,
    /// L1.
    pub l1: String,
    /// Token counts.
    pub tokens: Tokens,
    /// Other ids that name it.
    pub aliases: Vec<String>,
    /// Its class, hex.
    pub class: String,
    /// Its L2 body, when asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// Its outgoing edges in stored order, when asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edges: Option<Vec<OutEdge>>,
}

/// A document of visible atoms.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocInfo {
    /// The ordinal of its root.
    pub root: u32,
    /// Its frontmatter id.
    pub doc_id: Option<String>,
    /// Its metadata.
    pub meta: Meta,
}

/// The answer to an [`AtomsRequest`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AtomsResponse {
    /// The atoms of the ranges this shard holds, by ordinal.
    pub atoms: Vec<AtomInfo>,
    /// With `docs`: the documents of the visible atoms, by root ordinal.
    #[serde(default)]
    pub docs: Vec<DocInfo>,
}

/// A query embedding for the dense tier.
pub type Vector = Vec<f32>;

/// Search phase 1.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatsRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// Terms whose live document frequency per field is wanted.
    pub terms: Vec<String>,
    /// Query embeddings whose nearest atoms by Hamming distance are wanted.
    #[serde(default)]
    pub vectors: Vec<Vector>,
    /// The classes whose vectors may be scanned (the view and the embedder's), hex.
    #[serde(default)]
    pub vector_classes: Vec<String>,
    /// Filters on the dense candidates.
    #[serde(default)]
    pub filters: Option<Filters>,
}

/// The answer to a [`StatsRequest`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StatsResponse {
    /// Per term: live postings in the view, per field.
    pub df: Vec<[u64; 4]>,
    /// Per vector: the nearest `(distance, ordinal)` pairs, nearest first.
    pub dense: Vec<Vec<(u32, u32)>>,
    /// Whether the shard holds more vectors than one exact scan may read, so its dense
    /// candidates are missing.
    #[serde(default)]
    pub dense_capped: bool,
}

/// The statistics of the whole view, summed over every shard.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GlobalStats {
    /// Live atoms in the view.
    pub atoms: u64,
    /// Total field lengths in the view.
    pub lengths: [u64; 4],
    /// Per term: live postings in the view, per field.
    pub df: BTreeMap<String, [u64; 4]>,
}

/// One weighted term of a lexical query.
pub type WeightedTerm = (String, f64);

/// A lexical query: its weighted terms, and the documents it is limited to.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LexicalQuery {
    /// Terms and weights.
    pub terms: Vec<WeightedTerm>,
    /// When set, only atoms of these documents (root ordinals) are scored.
    #[serde(default)]
    pub docs: Option<Vec<u32>>,
    /// Results kept.
    pub limit: u32,
}

/// One dense rescoring: the embedding and the candidates of this shard to rescore.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DenseRescore {
    /// The query embedding.
    pub vector: Vector,
    /// Ordinals to rescore.
    pub ords: Vec<u32>,
}

/// Search phase 2.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchOpRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// Filters.
    #[serde(default)]
    pub filters: Option<Filters>,
    /// The global statistics.
    pub stats: GlobalStats,
    /// Lexical queries.
    #[serde(default)]
    pub lexical: Vec<LexicalQuery>,
    /// Dense rescorings.
    #[serde(default)]
    pub dense: Vec<DenseRescore>,
    /// The vector classes that may be rescored, hex.
    #[serde(default)]
    pub vector_classes: Vec<String>,
    /// The first this many candidates in the global order (a search by filters alone).
    #[serde(default)]
    pub listing: u32,
}

/// A scored atom.
pub type Scored = (u32, f64);

/// The answer to a [`SearchOpRequest`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SearchOpResponse {
    /// Per lexical query: the best atoms, best first (ties by ordinal).
    pub lexical: Vec<Vec<Scored>>,
    /// Per rescoring: the rescored atoms.
    pub dense: Vec<Vec<Scored>>,
    /// The listing, by ordinal.
    pub listing: Vec<u32>,
    /// The status of every atom listed above, by ordinal.
    pub status: BTreeMap<u32, String>,
}

/// Where a map starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MapScope {
    /// Every document.
    All,
    /// Documents whose path starts with this.
    Prefix(String),
    /// One atom.
    Atom(u32),
}

/// One step of a map: a chunk of the scope's nodes at one depth, in breadth-first
/// order.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MapOpRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// The scope.
    pub scope: MapScope,
    /// The depth below the scope's roots.
    pub depth: u8,
    /// The level asked for: 0 for the scope's roots.
    pub level: u8,
    /// For a level below 0: the ordinals of the included nodes of the level above, in
    /// breadth-first order.
    #[serde(default)]
    pub parents: Vec<u32>,
    /// Continue after this `(parent index, ordinal)`.
    #[serde(default)]
    pub after: Option<(u32, u32)>,
    /// The most nodes answered.
    pub limit: u32,
    /// Whether to count the scope (its visible atoms at every depth, the hidden children
    /// of its nodes above the depth).
    #[serde(default)]
    pub count: bool,
}

/// A node of a map, before the budget.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MapCandidate {
    /// Its ordinal.
    pub ord: u32,
    /// Its parent's ordinal; `None` for a root of the scope.
    pub parent: Option<u32>,
    /// The index of its parent among the request's `parents` (0 at level 0).
    pub at: u32,
    /// Its depth below the scope's roots.
    pub rel: u8,
    /// Tokens of listing it.
    pub cost: u32,
    /// Extra tokens of its L1, when it has one.
    pub summary: Option<u32>,
}

/// The answer to a [`MapOpRequest`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MapOpResponse {
    /// With `count`: visible atoms of the scope, at every depth.
    pub total: u32,
    /// With `count`: hidden children of the nodes above the depth.
    pub hidden: u32,
    /// The chunk, in `(parent index, ordinal)` order.
    pub nodes: Vec<MapCandidate>,
    /// Where the next chunk starts, when there is one.
    pub more: Option<(u32, u32)>,
}

/// A step of a literal search: this shard's next matches.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LiteralOpRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// Filters.
    #[serde(default)]
    pub filters: Option<Filters>,
    /// The string.
    pub needle: String,
    /// Whether case is ignored.
    pub ignore_case: bool,
    /// Start after this line (1-based) of this ordinal; `(ord, 0)` starts at `ord`.
    pub from: Option<(u32, u32)>,
    /// The page's budget: the shard stops once its matches cost more.
    pub budget: u32,
    /// Tokens added to each id (a namespace).
    pub extra_id: u32,
    /// The most atoms whose text this step reads.
    pub scan: u32,
}

/// A matching line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiteralHit {
    /// The atom's ordinal.
    pub ord: u32,
    /// Its id.
    pub id: String,
    /// The line, from 1.
    pub line: u32,
    /// The line, cut around the match.
    pub text: String,
    /// Tokens of listing it.
    pub cost: u32,
}

/// The answer to a [`LiteralOpRequest`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LiteralOpResponse {
    /// The matches, in order.
    pub matches: Vec<LiteralHit>,
    /// The visible atoms whose text this step read, `(ordinal, id)` in order.
    pub scanned: Vec<(u32, String)>,
    /// Where this shard stopped, `(ordinal, line)` read through; `None` once it read to
    /// its end.
    pub frontier: Option<(u32, u32)>,
}

/// Paragraph hashes to check.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ParagraphsRequest {
    /// The caller's classes, hex.
    pub view: Vec<String>,
    /// 16-byte paragraph hashes, hex.
    pub hashes: Vec<String>,
}

/// The answer to a [`ParagraphsRequest`]: per hash, whether a visible atom holds it
/// and whether a hidden one does.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ParagraphsResponse {
    /// `(visible, hidden)` per hash.
    pub held: Vec<(bool, bool)>,
}
