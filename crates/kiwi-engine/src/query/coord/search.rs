//! `kiwi_search`: the retrieval cascade over every corpus the caller can see, fused,
//! reranked when configured, cut to the budget.
//!
//! Rounds: the exact keys of every query and its windows (with glossary expansions);
//! the query embeddings (`Embedder` port); phase 1, live statistics of every lexical
//! term and the dense candidates by Hamming distance, with the edges of the exact
//! matches' documents; phase 2, BM25F with the global statistics, int8 rescoring of
//! the global dense candidates, and the graph neighbours; the successors of deprecated
//! atoms when any ranks; the ranked atoms themselves; the `Reranker` port when it is
//! not skipped.

use super::*;
use crate::query::common::{
    ITEM_OVERHEAD, QueryMask, SUMMARY_OVERHEAD, cover_queries, fit_budget, namespace_tokens, query_bit,
    round_score,
};
use crate::query::config::{MAX_QUERIES, MAX_QUERY_CHARS, QUERY_FLOOR};
use crate::query::shard::DENSE_CANDIDATES;
use kiwi_index::{Analyzer, TermKind};

const EXACT_WEIGHT: f64 = 2.0;
const ID_WEIGHT: f64 = 1.5;
const TERM_WEIGHT: f64 = 0.75;
const GRAPH_WEIGHT: f64 = 0.5;
const RETRIEVER_WEIGHT: f64 = 1.0;
/// The weight of a query's glossary expansions, fused as one list (each atom's best
/// credit among them): synonyms widen a query and never outvote its own words.
const EXPANSION_WEIGHT: f64 = 0.5;
/// The `k` of the reciprocal rank fusion across queries. Small, so one query's first
/// atom (1/6) outranks an atom two queries both rank seventh or lower (2/12).
const QUERY_RRF_K: f64 = 5.0;
/// The ranks of each list fusion credits, whatever the limit, so a larger limit adds
/// atoms after the same order; deeper atoms only follow every credited one.
const FUSION_DEPTH: usize = 30;
/// The tier a failed embedding is reported under.
const VEC_TIER: &str = "vec";
/// The tier a failed rerank is reported under.
const RERANK_TIER: &str = "rerank";
/// The longest query text a reranker receives.
const RERANK_QUERY_CHARS: usize = 1_000;

/// One atom's credits: the tiers that found it, its score in each query's own ranking,
/// its best credit from each query's glossary expansions, and credits no query owns (a
/// listing without queries).
#[derive(Debug, Clone, Default)]
struct Credits {
    why: BTreeSet<String>,
    own: [f64; MAX_QUERIES],
    expanded: [f64; MAX_QUERIES],
    unowned: f64,
}

/// One fused atom: its score, the tiers that found it, its score in each query's own
/// ranking.
type Fused = (f64, BTreeSet<String>, [f64; MAX_QUERIES]);

/// The fusion of one corpus, in two levels: each query's own lists (its tiers, its
/// expansions, the graph neighbours of its exact matches) by reciprocal rank with
/// `k`, then the queries' rankings by reciprocal rank with [`QUERY_RRF_K`].
struct Fusion {
    k: f64,
    credits: BTreeMap<u32, Credits>,
    /// Atoms ranked only below [`FUSION_DEPTH`]: their best credit, tiers and queries.
    tail: BTreeMap<u32, (f64, BTreeSet<String>)>,
}

impl Fusion {
    fn new(k: f64) -> Self {
        Self {
            k,
            credits: BTreeMap::new(),
            tail: BTreeMap::new(),
        }
    }

    fn credit(&mut self, label: &str, ord: u32, share: f64, queries: QueryMask, expansion: bool) {
        let entry = self.credits.entry(ord).or_default();
        entry.why.insert(label.to_owned());
        if queries == 0 {
            entry.unowned += share;
        }
        for index in 0..MAX_QUERIES {
            if queries & query_bit(index) == 0 {
                continue;
            }
            if expansion {
                entry.expanded[index] = entry.expanded[index].max(share);
            } else {
                entry.own[index] += share;
            }
        }
    }

    /// Credits the atom at `rank` (from 1) of a list, or files it in the tail.
    fn credit_rank(
        &mut self,
        label: &str,
        ord: u32,
        rank: usize,
        weight: f64,
        queries: QueryMask,
        expansion: bool,
    ) {
        let share = weight / (self.k + rank as f64);
        if rank <= FUSION_DEPTH {
            self.credit(label, ord, share, queries, expansion);
        } else {
            let entry = self.tail.entry(ord).or_insert((0.0, BTreeSet::new()));
            entry.0 = entry.0.max(share);
            entry.1.insert(label.to_owned());
        }
    }

    /// Adds one ranked list by reciprocal rank.
    fn add(&mut self, label: &str, weight: f64, ranked: &[u32], queries: QueryMask) {
        self.add_ranked(label, weight, ranked.iter().map(|&ord| (ord, queries)), false);
    }

    /// Adds one ranked list whose atoms each count for their own queries.
    fn add_ranked(
        &mut self,
        label: &str,
        weight: f64,
        ranked: impl IntoIterator<Item = (u32, QueryMask)>,
        expansion: bool,
    ) {
        let mut seen = BTreeSet::new();
        for (ord, queries) in ranked {
            if seen.insert(ord) {
                self.credit_rank(label, ord, seen.len(), weight, queries, expansion);
            }
        }
    }

    /// Adds a scored list: by rank, or, with a convex `share`, by its score over the
    /// list's best (the best then counts as a first rank would at an even share). An
    /// expansion counts at [`EXPANSION_WEIGHT`].
    fn add_scored(
        &mut self,
        label: &str,
        scored: &[Scored],
        share: Option<f64>,
        queries: QueryMask,
        expansion: bool,
    ) {
        let weight = if expansion {
            EXPANSION_WEIGHT
        } else {
            RETRIEVER_WEIGHT
        };
        let Some(share) = share else {
            self.add_ranked(
                label,
                weight,
                scored.iter().map(|&(ord, _)| (ord, queries)),
                expansion,
            );
            return;
        };
        let Some(best) = scored.first().map(|(_, s)| *s).filter(|s| *s > 0.0) else {
            return;
        };
        let mut seen = BTreeSet::new();
        for &(ord, score) in scored {
            if score > 0.0 && seen.insert(ord) {
                if seen.len() > FUSION_DEPTH {
                    break;
                }
                let value = 2.0 * weight * share * (score / best) / (self.k + 1.0);
                self.credit(label, ord, value, queries, expansion);
            }
        }
    }

    /// Every atom's fused score. Each query ranks the atoms it credits by their own
    /// score (with the status prior); the rankings are fused by reciprocal rank, so a
    /// query's clear first atom is not buried by atoms that every query ranks low.
    /// Atoms only in the tail follow every credited atom, in the order of their best
    /// credit.
    fn fused(&self, status: &BTreeMap<u32, String>, approved_boost: f64) -> BTreeMap<u32, Fused> {
        let prior = |ord: u32| {
            if status.get(&ord).is_some_and(|s| s == "approved") {
                approved_boost
            } else {
                1.0
            }
        };
        let mut out: BTreeMap<u32, Fused> = BTreeMap::new();
        let mut rankings: Vec<Vec<(u32, f64)>> = vec![Vec::new(); MAX_QUERIES];
        for (&ord, credits) in &self.credits {
            let mut own = [0.0; MAX_QUERIES];
            for (index, slot) in own.iter_mut().enumerate() {
                *slot = (credits.own[index] + credits.expanded[index]) * prior(ord);
                if *slot > 0.0 {
                    rankings[index].push((ord, *slot));
                }
            }
            out.insert(ord, (credits.unowned * prior(ord), credits.why.clone(), own));
        }
        for ranking in &mut rankings {
            ranking.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
            for (rank, (ord, _)) in ranking.iter().enumerate() {
                if let Some(fused) = out.get_mut(ord) {
                    fused.0 += 1.0 / (QUERY_RRF_K + rank as f64 + 1.0);
                }
            }
        }
        let lowest = out
            .values()
            .map(|f| f.0)
            .filter(|s| *s > 0.0)
            .fold(f64::INFINITY, f64::min);
        let lowest = if lowest.is_finite() { lowest } else { 1.0 };
        let deepest = self.tail.values().map(|(credit, _)| *credit).fold(0.0, f64::max);
        for (&ord, (credit, why)) in &self.tail {
            if !out.contains_key(&ord) && deepest > 0.0 {
                let score = lowest * credit / (2.0 * deepest);
                out.insert(ord, (score, why.clone(), [0.0; MAX_QUERIES]));
            }
        }
        out
    }
}

/// One ranked atom of a search.
#[derive(Debug, Clone, PartialEq)]
struct RankedAtom {
    ord: u32,
    score: f64,
    why: BTreeSet<String>,
    replaces: BTreeSet<u32>,
    queries: QueryMask,
    /// Named by a whole query's id or title: ranked above every other atom.
    pinned: bool,
}

impl RankedAtom {
    fn new(ord: u32) -> Self {
        Self {
            ord,
            score: 0.0,
            why: BTreeSet::new(),
            replaces: BTreeSet::new(),
            queries: 0,
            pinned: false,
        }
    }
}

/// One corpus's ranking, as it is put together round by round.
struct Rank {
    c: usize,
    fusion: Fusion,
    blocked: u32,
    degraded: BTreeSet<String>,
    /// Lexical queries (originals first, then glossary expansions) and the queries
    /// each stands for.
    lexical: Vec<String>,
    origins: Vec<QueryMask>,
    originals: usize,
    /// Per query: the rest of it within the documents (roots) it names.
    scoped: Vec<(Vec<u32>, String, QueryMask)>,
    /// The atoms queries match exactly, each with the queries that match it.
    exact_all: Vec<(u32, QueryMask)>,
    /// The atoms a whole query names by id, path or document title.
    pinned: BTreeSet<u32>,
    any_query: bool,
    retrievers: bool,
    status: BTreeMap<u32, String>,
    vectors: Option<Vec<Vec<f32>>>,
}

/// The windows of up to four words of a folded query, longest first, without the
/// whole query.
fn windows(folded: &str) -> Vec<(usize, String, Vec<String>)> {
    let words = text::words(folded);
    let mut out = Vec::new();
    for n in (1..=words.len().min(4)).rev() {
        if n == words.len() && words.join(" ") == folded {
            continue;
        }
        for window in words.windows(n) {
            out.push((
                n,
                window.join(" "),
                window.iter().map(|w| (*w).to_owned()).collect(),
            ));
        }
    }
    out
}

/// The weighted terms of a query text under a corpus's settings; terms of no weight are
/// left out.
fn query_terms(analyzer: &mut Analyzer, text: &str, config: &QueryConfig) -> Vec<WeightedTerm> {
    analyzer
        .query_terms(text)
        .into_iter()
        .map(|t| {
            let weight = match t.kind {
                TermKind::Main => 1.0,
                TermKind::Exact => config.exact_weight,
                TermKind::Bigram => config.bigram_weight,
            };
            (t.term, weight)
        })
        .filter(|(_, weight)| *weight > 0.0)
        .collect()
}

/// The live statistics of a view summed over every segment, from the manifest.
/// The live statistics of a view summed over every segment, from the manifest: less the
/// documents a memtable replaces, plus the memtable's own.
fn view_stats(corpus: &Corpus<'_>, view: &View, docs: &Docs<'_>) -> GlobalStats {
    let mut stats = GlobalStats::default();
    let mut add = |live: u64, lengths: [u64; 4], sign: bool| {
        if sign {
            stats.atoms += live;
        } else {
            stats.atoms = stats.atoms.saturating_sub(live);
        }
        for (total, length) in stats.lengths.iter_mut().zip(lengths) {
            *total = if sign {
                *total + length
            } else {
                total.saturating_sub(length)
            };
        }
    };
    for ((_, class), class_stats) in &corpus.snapshot.manifest.stats {
        if view.allows(class) {
            add(class_stats.live, class_stats.lengths, true);
        }
    }
    if let Some(overlay) = &docs.overlay {
        for &doc in &overlay.answer.excluded {
            for (class, class_stats) in corpus
                .snapshot
                .manifest
                .docs
                .get(doc as usize)
                .map(|d| d.stats.as_slice())
                .unwrap_or_default()
            {
                if view.allows(class) {
                    add(class_stats.live, class_stats.lengths, false);
                }
            }
        }
        for s in &overlay.answer.stats {
            if kiwi_core::ClassId::from_hex(&s.class).is_ok_and(|class| view.allows(&class)) {
                add(s.live, s.lengths, true);
            }
        }
    }
    stats
}

pub(crate) fn search(ctx: &mut Ctx<'_, '_>, req: &SearchRequest) -> Flow<Answer> {
    if req.ignore_case || req.after.is_some() {
        return invalid("`ignore_case` and `after` go with `literal`");
    }
    if req.queries.len() > MAX_QUERIES {
        return invalid(format!("at most {MAX_QUERIES} queries per search"));
    }
    if req.queries.iter().any(|q| q.chars().count() > MAX_QUERY_CHARS) {
        return invalid(format!("a query is limited to {MAX_QUERY_CHARS} characters"));
    }
    let settings = ctx.settings();
    let limit = settings.query_limit(req);
    let budget = settings.search_budget(req);
    let cut = settings.search_limit(req);
    // Each list is read deep enough for the cut; fusion credits its first FUSION_DEPTH.
    let depth = (limit * 3).max(FUSION_DEPTH);
    let corpora: Vec<usize> = (0..ctx.corpora.len())
        .filter(|&c| ctx.visible(c) && ctx.in_namespaces(c, &req.filters))
        .collect();
    let filters = (!req.filters.is_empty()).then_some(&req.filters);

    // Round 1: exact keys.
    let mut ranks: Vec<Rank> = Vec::new();
    let mut keys_of: Vec<Vec<String>> = Vec::new();
    let mut batch = ctx.batch();
    let mut lookups = Vec::new();
    for &c in &corpora {
        // A whole query matches any kind of key; a window, an id or a term, and from two
        // words on a title: the shards skip the other holders unread.
        let mut keys: BTreeMap<String, u8> = BTreeMap::new();
        for query in &req.queries {
            let folded = text::key(query);
            if folded.is_empty() {
                continue;
            }
            *keys.entry(folded.clone()).or_insert(0) |= u8::MAX;
            for (n, key, _) in windows(&folded) {
                let kinds = key_kind::IDS | key_kind::TERM | if n >= 2 { key_kind::TITLE } else { 0 };
                *keys.entry(key).or_insert(0) |= kinds;
            }
        }
        let (keys, kinds): (Vec<String>, Vec<u8>) = keys.into_iter().unzip();
        lookups.push(ctx.add_lookup(&mut batch, c, keys.clone(), kinds, filters, true)?);
        keys_of.push(keys);
    }
    let replies = ctx.run(batch)?;
    for ((&c, handle), keys) in corpora.iter().zip(lookups).zip(keys_of) {
        let (hits, any_candidate) = handle.merge(&replies)?;
        let hits: BTreeMap<String, KeyHits> = keys.into_iter().zip(hits).collect();
        ranks.push(exact_tier(ctx, c, req, &hits, any_candidate));
    }

    // The embedder: one call per corpus whose retrievers run, for its original queries.
    let mut batch = ctx.batch();
    let mut embeds = Vec::new();
    for (i, rank) in ranks.iter().enumerate() {
        let corpus = ctx.corpus(rank.c);
        if rank.retrievers
            && ctx.views(rank.c).embedder.is_some()
            && corpus.snapshot.manifest.embedder.is_some()
        {
            let texts = &rank.lexical[..rank.originals];
            if !texts.is_empty() {
                let call = batch.push(
                    Target::Embed { corpus: rank.c },
                    "embed",
                    &serde_json::json!({ "texts": texts }),
                )?;
                embeds.push((i, call));
            }
        }
    }
    let replies = ctx.run(batch)?;
    for (i, call) in embeds {
        #[derive(Deserialize)]
        struct Embedded {
            vectors: Vec<Vec<f32>>,
        }
        let parsed = replies
            .port(call)
            .and_then(|bytes| serde_json::from_slice::<Embedded>(bytes).ok())
            .filter(|e| {
                e.vectors.len() == ranks[i].originals
                    && e.vectors.iter().all(|v| v.iter().all(|x| x.is_finite()))
            });
        match parsed {
            Some(embedded) => ranks[i].vectors = Some(embedded.vectors),
            None => {
                ranks[i].degraded.insert(VEC_TIER.to_owned());
            }
        }
    }

    // Round 2: phase 1 and the exact matches' documents.
    let mut analyzer = Analyzer::new();
    let mut batch = ctx.batch();
    struct Phase1 {
        terms: Vec<String>,
        lexical: Vec<LexicalQuery>,
        stats: Vec<usize>,
        seeds: Option<AtomsHandle>,
        vector_classes: Vec<String>,
    }
    let mut phase1: Vec<Phase1> = Vec::new();
    for rank in &ranks {
        let c = rank.c;
        let corpus = ctx.corpus(c);
        let mut lexical = Vec::new();
        let mut terms: BTreeSet<String> = BTreeSet::new();
        if rank.retrievers {
            for text in &rank.lexical {
                let query = query_terms(&mut analyzer, text, &corpus.config);
                terms.extend(query.iter().map(|(t, _)| t.clone()));
                lexical.push(LexicalQuery {
                    terms: query,
                    docs: None,
                    limit: depth as u32,
                });
            }
            for (docs, rest, _) in &rank.scoped {
                let query = query_terms(&mut analyzer, rest, &corpus.config);
                terms.extend(query.iter().map(|(t, _)| t.clone()));
                lexical.push(LexicalQuery {
                    terms: query,
                    docs: Some(docs.clone()),
                    limit: depth as u32,
                });
            }
        }
        let terms: Vec<String> = terms.into_iter().collect();
        let views = ctx.views(c);
        let vector_classes: Vec<String> = match (&views.embedder, &corpus.snapshot.manifest.embedder) {
            // The snapshot's vectors exist in the classes its embedder state allows; a
            // memtable's, in the fresh classes the embedder's policy allows.
            (Some(embedder), Some(state)) => views
                .view
                .intersect(embedder)
                .intersect(&View::new(
                    state.allowed.iter().copied().chain(views.fresh.classes()),
                ))
                .to_hex(),
            _ => Vec::new(),
        };
        let vectors = rank.vectors.clone().unwrap_or_default();
        let mut stats = Vec::new();
        if !terms.is_empty() || !vectors.is_empty() {
            let request = StatsRequest {
                view: ctx.view_hex(c),
                terms: terms.clone(),
                vectors,
                vector_classes: vector_classes.clone(),
                filters: filters.cloned(),
            };
            for shard in 0..ctx.shards(c) {
                stats.push(batch.push(Target::Shard { corpus: c, shard }, op::STATS, &request)?);
            }
        }
        let roots: BTreeSet<u32> = rank.exact_all.iter().map(|&(o, _)| ctx.root_of(c, o)).collect();
        let seeds = if roots.is_empty() {
            None
        } else {
            let ranges: Vec<(u32, u32)> = roots.iter().map(|&r| (r, 1)).collect();
            Some(ctx.add_atoms(
                &mut batch,
                c,
                &ranges,
                Want {
                    body: false,
                    edges: true,
                    docs: true,
                },
            )?)
        };
        phase1.push(Phase1 {
            terms,
            lexical,
            stats,
            seeds,
            vector_classes,
        });
    }
    let replies = ctx.run(batch)?;

    // Round 3: phase 2 and the graph neighbours.
    struct Phase2 {
        search: Vec<usize>,
        /// Per original query with a vector: its index among the rescorings.
        dense: Vec<usize>,
        out_keys: Vec<String>,
        out: Option<LookupHandle>,
        in_keys: Vec<(u32, Vec<(String, u8)>)>,
        incoming: Option<IncomingHandle>,
        seeds: Atoms,
    }
    let mut batch = ctx.batch();
    let mut phase2: Vec<Phase2> = Vec::new();
    for (rank, p1) in ranks.iter_mut().zip(phase1) {
        let c = rank.c;
        let mut stats = view_stats(ctx.corpus(c), &ctx.views(c).view, &ctx.docs[c]);
        let queries = rank.vectors.as_ref().map_or(0, Vec::len);
        let mut dense: Vec<Vec<(u32, u32)>> = vec![Vec::new(); queries];
        let mut capped = false;
        for &call in &p1.stats {
            let answer: StatsResponse = replies.shard(call)?;
            if answer.df.len() != p1.terms.len() || (!answer.dense_capped && answer.dense.len() != queries) {
                return Err(Stop::Fail(EngineError::Invalid(
                    "a shard answer: phase 1 answered another number of terms or vectors".into(),
                )));
            }
            for (term, df) in p1.terms.iter().zip(answer.df) {
                let slot = stats.df.entry(term.clone()).or_insert([0; 4]);
                for (a, b) in slot.iter_mut().zip(df) {
                    *a += b;
                }
            }
            // A shard over the scan cap gives no candidates; the others still do.
            capped |= answer.dense_capped;
            for (slot, list) in dense.iter_mut().zip(answer.dense) {
                slot.extend(list);
            }
        }
        if capped {
            rank.degraded.insert(VEC_TIER.to_owned());
        }
        // The global dense candidates of each query, rescored by the shards holding them.
        let docs = Rc::clone(&ctx.docs);
        let mut rescores: Vec<Vec<DenseRescore>> = vec![Vec::new(); ctx.shards(c)];
        let mut dense_index = Vec::new();
        if let Some(vectors) = &rank.vectors {
            for (query, list) in dense.iter_mut().enumerate() {
                list.sort_unstable();
                list.truncate(DENSE_CANDIDATES);
                for (shard, slot) in rescores.iter_mut().enumerate() {
                    slot.push(DenseRescore {
                        vector: vectors.get(query).cloned().unwrap_or_default(),
                        ords: list
                            .iter()
                            .map(|(_, ord)| *ord)
                            .filter(|ord| docs[c].shard(*ord) == Some(shard))
                            .collect(),
                    });
                }
                dense_index.push(query);
            }
        }
        let mut search_calls = Vec::new();
        if !p1.lexical.is_empty() || !dense_index.is_empty() || !rank.any_query {
            for (shard, dense) in rescores.into_iter().enumerate() {
                let request = SearchOpRequest {
                    view: ctx.view_hex(c),
                    filters: filters.cloned(),
                    stats: stats.clone(),
                    lexical: p1.lexical.clone(),
                    dense,
                    vector_classes: p1.vector_classes.clone(),
                    listing: if rank.any_query { 0 } else { (limit * 4) as u32 },
                };
                search_calls.push(batch.push(Target::Shard { corpus: c, shard }, op::SEARCH, &request)?);
            }
        }
        let seeds = match &p1.seeds {
            Some(handle) => handle.merge(&replies)?,
            None => Atoms::default(),
        };
        let mut out_keys: BTreeSet<String> = BTreeSet::new();
        let mut in_keys = Vec::new();
        let roots: BTreeSet<u32> = rank.exact_all.iter().map(|&(o, _)| ctx.root_of(c, o)).collect();
        for root in roots {
            let Some(fields) = seeds.fields(root) else {
                continue;
            };
            for edge in fields.edges.iter().flatten() {
                if typed(edge.kind) && !edge.key.is_empty() {
                    out_keys.insert(edge.key.clone());
                }
            }
            let doc_id = seeds.doc(root).and_then(|d| d.doc_id.as_deref());
            in_keys.push((
                root,
                atom_keys(&fields.id, &fields.aliases, Some((ctx.path_of(c, root), doc_id))),
            ));
        }
        let out_keys: Vec<String> = out_keys.into_iter().collect();
        let (out, incoming) = if in_keys.is_empty() {
            (None, None)
        } else {
            let all_in: Vec<String> = in_keys
                .iter()
                .flat_map(|(_, keys): &(u32, Vec<(String, u8)>)| keys.iter().map(|(k, _)| k.clone()))
                .collect();
            (
                Some(ctx.add_lookup(
                    &mut batch,
                    c,
                    out_keys.clone(),
                    vec![key_kind::IDS; out_keys.len()],
                    filters,
                    false,
                )?),
                Some(ctx.add_incoming(&mut batch, c, all_in, filters)?),
            )
        };
        phase2.push(Phase2 {
            search: search_calls,
            dense: dense_index,
            out_keys,
            out,
            in_keys,
            incoming,
            seeds,
        });
    }
    let replies = ctx.run(batch)?;

    for (rank, p2) in ranks.iter_mut().zip(phase2) {
        let c = rank.c;
        let config = ctx.corpus(c).config;
        // Graph prior: documents one typed hop from an exact match.
        let mut graph: Vec<(u32, QueryMask)> = Vec::new();
        if let (Some(out), Some(incoming)) = (&p2.out, &p2.incoming) {
            let (targets, _) = out.merge(&replies)?;
            let targets: BTreeMap<&str, &KeyHits> =
                p2.out_keys.iter().map(String::as_str).zip(&targets).collect();
            let lists = incoming.merge(&replies)?;
            let mut into: BTreeMap<u32, Vec<InEdge>> = BTreeMap::new();
            let mut at = 0usize;
            for (root, keys) in &p2.in_keys {
                into.insert(*root, edges_into(keys, &lists[at..at + keys.len()]));
                at += keys.len();
            }
            let exact: BTreeSet<u32> = rank.exact_all.iter().map(|&(o, _)| o).collect();
            let mut at: BTreeMap<u32, usize> = BTreeMap::new();
            for &(seed, queries) in &rank.exact_all {
                let root = ctx.root_of(c, seed);
                let mut neighbours: Vec<(u32, bool, String)> = Vec::new();
                if let Some(fields) = p2.seeds.fields(root) {
                    for edge in fields.edges.iter().flatten() {
                        if !typed(edge.kind) {
                            continue;
                        }
                        if let Some(target) = targets
                            .get(edge.key.as_str())
                            .and_then(|hits| resolve_edge(hits, edge.mode))
                        {
                            neighbours.push((target.ord, target.cand, target.status.clone()));
                        }
                    }
                }
                for edge in into.get(&root).into_iter().flatten() {
                    if typed(edge.kind) {
                        neighbours.push((edge.root, edge.root_cand, edge.root_status.clone()));
                    }
                }
                // A neighbour counts for every query whose exact match reaches it.
                for (ord, cand, status) in neighbours {
                    if !cand || exact.contains(&ord) {
                        continue;
                    }
                    match at.get(&ord) {
                        Some(&index) => graph[index].1 |= queries,
                        None => {
                            at.insert(ord, graph.len());
                            rank.status.insert(ord, status);
                            graph.push((ord, queries));
                        }
                    }
                }
            }
        }
        rank.fusion.add_ranked("graph", GRAPH_WEIGHT, graph, false);
        if p2.search.is_empty() {
            continue;
        }
        let mut lexical: Vec<Vec<Scored>> = Vec::new();
        let mut dense: Vec<Vec<Scored>> = Vec::new();
        let mut listing: Vec<u32> = Vec::new();
        for &call in &p2.search {
            let answer: SearchOpResponse = replies.shard(call)?;
            if lexical.is_empty() {
                lexical = vec![Vec::new(); answer.lexical.len()];
            }
            for (slot, list) in lexical.iter_mut().zip(answer.lexical) {
                slot.extend(list);
            }
            if dense.is_empty() {
                dense = vec![Vec::new(); answer.dense.len()];
            }
            for (slot, list) in dense.iter_mut().zip(answer.dense) {
                slot.extend(list);
            }
            listing.extend(answer.listing);
            rank.status.extend(answer.status);
        }
        let order = |a: &Scored, b: &Scored| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0));
        if !rank.any_query {
            listing.sort_unstable();
            listing.truncate(limit * 4);
            rank.fusion.add("filter", RETRIEVER_WEIGHT, &listing, 0);
            continue;
        }
        let lexical_share = config.lexical_weight.map(|w| w.clamp(0.0, 1.0));
        let dense_share = lexical_share.map(|w| 1.0 - w);
        for (i, list) in lexical.iter_mut().enumerate() {
            list.sort_by(order);
            list.truncate(depth);
            if i < rank.lexical.len() {
                rank.fusion
                    .add_scored("bm25", list, lexical_share, rank.origins[i], i >= rank.originals);
            } else if let Some((_, _, mask)) = rank.scoped.get(i - rank.lexical.len()) {
                rank.fusion
                    .add_scored("scoped", list, lexical_share, *mask, false);
            }
        }
        for (slot, list) in p2.dense.iter().zip(dense.iter_mut()) {
            list.sort_by(order);
            list.truncate(depth);
            rank.fusion
                .add_scored(VEC_TIER, list, dense_share, rank.origins[*slot], false);
        }
    }

    // The successors of deprecated atoms.
    let successors = successors(ctx, &ranks)?;
    let mut merged: Vec<(usize, RankedAtom)> = Vec::new();
    for (i, rank) in ranks.iter().enumerate() {
        let config = ctx.corpus(rank.c).config;
        let items = apply_priors(rank, &successors[i], &config, QUERY_FLOOR.min(limit));
        merged.extend(items.into_iter().map(|item| (rank.c, item)));
    }
    merged.sort_by(|a, b| {
        b.1.pinned
            .cmp(&a.1.pinned)
            .then(b.1.score.total_cmp(&a.1.score))
            .then(a.0.cmp(&b.0))
            .then(a.1.ord.cmp(&b.1.ord))
    });
    let total = merged.len();
    let mut degraded: BTreeSet<String> = ranks.iter().flat_map(|r| r.degraded.iter().cloned()).collect();
    let mut atoms: Vec<Atoms> = (0..ctx.corpora.len()).map(|_| Atoms::default()).collect();
    if settings.rerank_top_k > 0
        && let Some(failed) = rerank(ctx, req, &mut merged, &mut atoms, &settings)?
    {
        degraded.insert(failed);
    }
    cover_queries(&mut merged, cut, |(_, item)| item.queries);
    merged.truncate(cut);

    // The atoms listed and those they replace.
    let mut wanted: BTreeMap<usize, BTreeSet<u32>> = BTreeMap::new();
    for (c, item) in &merged {
        let slot = wanted.entry(*c).or_default();
        if atoms[*c].fields(item.ord).is_none() {
            slot.insert(item.ord);
        }
        slot.extend(item.replaces.iter().filter(|o| atoms[*c].fields(**o).is_none()));
        let root = ctx.root_of(*c, item.ord);
        if atoms[*c].doc(root).is_none() {
            slot.insert(item.ord);
        }
    }
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    for (c, ords) in &wanted {
        let ranges: Vec<(u32, u32)> = ords.iter().map(|&o| (o, 1)).collect();
        handles.push((
            *c,
            ctx.add_atoms(
                &mut batch,
                *c,
                &ranges,
                Want {
                    body: false,
                    edges: false,
                    docs: true,
                },
            )?,
        ));
    }
    let replies = ctx.run(batch)?;
    for (c, handle) in handles {
        atoms[c].extend(handle.merge(&replies)?);
    }
    let mut costs = Vec::with_capacity(merged.len());
    for (c, item) in &merged {
        let extra = if ctx.federated() {
            namespace_tokens(ctx.namespace(*c))
        } else {
            0
        };
        let Some(fields) = atoms[*c].fields(item.ord) else {
            return Err(Stop::Fail(EngineError::Invalid(
                "a ranked atom is missing".into(),
            )));
        };
        let tokens = fields.tokens;
        costs.push((
            tokens.id + extra + tokens.l0 + ITEM_OVERHEAD,
            (!fields.l1.is_empty()).then_some(tokens.l1 + SUMMARY_OVERHEAD),
        ));
    }
    let fit = fit_budget(&costs, budget);
    let mut warnings: BTreeSet<Warning> = degraded
        .iter()
        .map(|tier| Warning::Degraded { tier: tier.clone() })
        .collect();
    let mut results = Vec::with_capacity(fit.included);
    for ((c, item), &summary) in merged.iter().zip(&fit.summaries) {
        let c = *c;
        let Some(fields) = atoms[c].fields(item.ord) else {
            continue;
        };
        let root = ctx.root_of(c, item.ord);
        let doc = atoms[c].doc(root);
        if let Some(doc) = doc {
            ctx.note_warnings(c, &fields.id, doc, &mut warnings);
        }
        for old in &item.replaces {
            if let Some(old) = atoms[c].fields(*old) {
                warnings.insert(Warning::Redirected {
                    id: ctx.qualify(c, &old.id),
                    to: ctx.qualify(c, &fields.id),
                });
            }
        }
        results.push(SearchItem {
            id: ctx.qualify(c, &fields.id),
            level: if summary { Level::L1 } else { Level::L0 },
            title: fields.l0.clone(),
            summary: summary.then(|| fields.l1.clone()),
            status: doc.map(|d| d.meta.status.clone()).unwrap_or_default(),
            score: round_score(item.score),
            why: item.why.iter().cloned().collect(),
        });
        ctx.audit_sections(c, [fields.id.clone()]);
    }
    let rerank_failed = degraded.contains(RERANK_TIER);
    for rank in &ranks {
        ctx.audit[rank.c].blocked += rank.blocked;
        ctx.audit[rank.c].degraded |= !rank.degraded.is_empty() || rerank_failed;
    }
    let redacted = if ctx.federated() {
        ranks
            .iter()
            .filter(|r| ctx.corpus(r.c).config.stub())
            .map(|r| r.blocked)
            .reduce(|a, b| a + b)
    } else {
        settings.stub().then(|| ranks.iter().map(|r| r.blocked).sum())
    };
    let (snapshot, snapshots) = ctx.snapshots();
    let response = SearchResponse {
        snapshot,
        snapshots,
        omitted: (total - fit.included) as u32,
        results,
        budget: BudgetUse {
            limit: budget,
            used: fit.used,
        },
        warnings: warnings.into_iter().collect(),
        redacted,
    };
    ctx.finish(&response, None)
}

/// Whether an edge kind is a declared relation (not a mention or a code link).
fn typed(kind: u8) -> bool {
    !matches!(
        EdgeKind::from_u8(kind),
        Some(EdgeKind::Mentions | EdgeKind::Code) | None
    )
}

/// The exact tier of one corpus from its keys' hits: whole queries, ids and terms in
/// windows, glossary expansions, the documents queries name.
fn exact_tier(
    ctx: &Ctx<'_, '_>,
    c: usize,
    req: &SearchRequest,
    hits: &BTreeMap<String, KeyHits>,
    any_candidate: bool,
) -> Rank {
    let mut rank = Rank {
        c,
        fusion: Fusion::new(ctx.corpus(c).config.rrf_k),
        blocked: 0,
        degraded: BTreeSet::new(),
        lexical: Vec::new(),
        origins: Vec::new(),
        originals: 0,
        scoped: Vec::new(),
        exact_all: Vec::new(),
        pinned: BTreeSet::new(),
        any_query: false,
        retrievers: false,
        status: BTreeMap::new(),
        vectors: None,
    };
    let mut seen_lexical: BTreeMap<String, usize> = BTreeMap::new();
    let mut term_ords: BTreeMap<u32, QueryMask> = BTreeMap::new();
    let mut glossary: BTreeMap<u32, Vec<Vec<String>>> = BTreeMap::new();
    let mut all_resolved = true;
    let empty = KeyHits::default();
    let visible_kinds = |hits: &KeyHits| hits.holders.iter().fold(0u8, |k, h| k | h.kinds);
    for (index, query) in req.queries.iter().enumerate() {
        let folded = text::key(query);
        if folded.is_empty() {
            continue;
        }
        rank.any_query = true;
        let bit = query_bit(index);
        match seen_lexical.get(&folded) {
            Some(&at) => rank.origins[at] |= bit,
            None => {
                seen_lexical.insert(folded.clone(), rank.lexical.len());
                rank.lexical.push(query.trim().to_owned());
                rank.origins.push(bit);
            }
        }
        let whole_hits = hits.get(&folded).unwrap_or(&empty);
        let kinds = visible_kinds(whole_hits);
        let mut whole = Vec::new();
        // A query that only matches a glossary term or alias is still searched: the
        // term may be an everyday word of the corpus.
        let mut named = false;
        rank.blocked += whole_hits.hidden;
        for holder in &whole_hits.holders {
            if !holder.cand {
                continue;
            }
            whole.push(holder.ord);
            named |= holder.kinds & !key_kind::TERM != 0;
            if holder.kinds & (key_kind::IDS | key_kind::TITLE) != 0 {
                rank.pinned.insert(holder.ord);
            }
            rank.status.insert(holder.ord, holder.status.clone());
            if kinds & key_kind::TERM != 0 {
                *term_ords.entry(holder.ord).or_default() |= bit;
            }
            if !holder.terms.is_empty() {
                glossary.insert(holder.ord, holder.terms.clone());
            }
        }
        if !named {
            all_resolved = false;
        }
        let mut ids = Vec::new();
        let mut terms = Vec::new();
        let mut scope_docs: BTreeSet<u32> = BTreeSet::new();
        let mut id_words: BTreeSet<String> = BTreeSet::new();
        let words: Vec<String> = text::words(&folded).into_iter().map(str::to_owned).collect();
        for (n, key, window) in windows(&folded) {
            let window_hits = hits.get(&key).unwrap_or(&empty);
            let kinds = visible_kinds(window_hits);
            let is_id = kinds & key_kind::IDS != 0;
            let is_term = kinds & key_kind::TERM != 0 || (n >= 2 && kinds & key_kind::TITLE != 0);
            if !(is_id || is_term) {
                continue;
            }
            rank.blocked += window_hits.hidden;
            for holder in &window_hits.holders {
                if !holder.cand {
                    continue;
                }
                rank.status.insert(holder.ord, holder.status.clone());
                if !holder.terms.is_empty() {
                    glossary.insert(holder.ord, holder.terms.clone());
                }
                if is_id {
                    ids.push(holder.ord);
                    id_words.extend(window.iter().cloned());
                    scope_docs.insert(holder.root);
                } else {
                    terms.push(holder.ord);
                    if kinds & key_kind::TERM != 0 {
                        *term_ords.entry(holder.ord).or_default() |= bit;
                    }
                }
            }
        }
        rank.fusion.add("exact", EXACT_WEIGHT, &whole, bit);
        rank.fusion.add("exact", ID_WEIGHT, &ids, bit);
        rank.fusion.add("term", TERM_WEIGHT, &terms, bit);
        rank.exact_all.extend(whole.iter().chain(&ids).map(|&o| (o, bit)));
        if !scope_docs.is_empty() {
            let rest: Vec<&str> = words
                .iter()
                .map(String::as_str)
                .filter(|w| !id_words.contains(*w))
                .collect();
            if !rest.is_empty() {
                rank.scoped
                    .push((scope_docs.into_iter().collect(), rest.join(" "), bit));
            }
        }
    }
    rank.originals = rank.lexical.len();
    // Glossary expansion: a matched term or alias adds its synonyms as queries.
    for (ord, asked) in &term_ords {
        let Some(definitions) = glossary.get(ord) else {
            continue;
        };
        for names in definitions {
            for name in names {
                let key = text::key(name);
                if !seen_lexical.contains_key(&key) && rank.lexical.len() < MAX_QUERIES * 2 {
                    seen_lexical.insert(key, rank.lexical.len());
                    rank.lexical.push(name.clone());
                    rank.origins.push(*asked);
                }
            }
        }
    }
    rank.retrievers = if rank.any_query {
        any_candidate && (!all_resolved || rank.exact_all.is_empty())
    } else {
        any_candidate
    };
    if !rank.retrievers {
        rank.scoped.clear();
    }
    rank
}

/// The visible atom that replaces each deprecated ranked atom: the same section of the
/// first visible document (in the global order) that supersedes it, else that
/// document's root.
fn successors(ctx: &mut Ctx<'_, '_>, ranks: &[Rank]) -> Flow<Vec<BTreeMap<u32, u32>>> {
    let deprecated: Vec<Vec<u32>> = ranks
        .iter()
        .map(|rank| {
            let ords: BTreeSet<u32> = rank
                .fusion
                .credits
                .keys()
                .chain(rank.fusion.tail.keys())
                .copied()
                .collect();
            ords.into_iter()
                .filter(|ord| rank.status.get(ord).is_some_and(|s| s == "deprecated"))
                .collect()
        })
        .collect();
    let mut out: Vec<BTreeMap<u32, u32>> = vec![BTreeMap::new(); ranks.len()];
    if deprecated.iter().all(Vec::is_empty) {
        return Ok(out);
    }
    // Their roots and their own anchors.
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    for (rank, ords) in ranks.iter().zip(&deprecated) {
        let mut ranges: BTreeSet<(u32, u32)> = ords.iter().map(|&o| (o, 1)).collect();
        ranges.extend(ords.iter().map(|&o| (ctx.root_of(rank.c, o), 1)));
        let ranges: Vec<(u32, u32)> = ranges.into_iter().collect();
        handles.push(ctx.add_atoms(
            &mut batch,
            rank.c,
            &ranges,
            Want {
                body: false,
                edges: false,
                docs: true,
            },
        )?);
    }
    let replies = ctx.run(batch)?;
    let mut atoms = Vec::new();
    for handle in handles {
        atoms.push(handle.merge(&replies)?);
    }
    // The edges into those roots.
    let mut batch = ctx.batch();
    let mut incoming = Vec::new();
    for ((rank, ords), atoms) in ranks.iter().zip(&deprecated).zip(&atoms) {
        let roots: BTreeSet<u32> = ords.iter().map(|&o| ctx.root_of(rank.c, o)).collect();
        let mut keyed = Vec::new();
        for root in roots {
            if let Some(fields) = atoms.fields(root) {
                let doc_id = atoms.doc(root).and_then(|d| d.doc_id.as_deref());
                keyed.push((
                    root,
                    atom_keys(
                        &fields.id,
                        &fields.aliases,
                        Some((ctx.path_of(rank.c, root), doc_id)),
                    ),
                ));
            }
        }
        let all: Vec<String> = keyed
            .iter()
            .flat_map(|(_, keys): &(u32, Vec<(String, u8)>)| keys.iter().map(|(k, _)| k.clone()))
            .collect();
        let handle = if all.is_empty() {
            None
        } else {
            Some(ctx.add_incoming(&mut batch, rank.c, all, None)?)
        };
        incoming.push((keyed, handle));
    }
    let replies = ctx.run(batch)?;
    let mut by_root: Vec<BTreeMap<u32, u32>> = vec![BTreeMap::new(); ranks.len()];
    for (i, (keyed, handle)) in incoming.into_iter().enumerate() {
        let Some(handle) = handle else {
            continue;
        };
        let lists = handle.merge(&replies)?;
        let mut at = 0usize;
        for (root, keys) in keyed {
            let edges = edges_into(&keys, &lists[at..at + keys.len()]);
            at += keys.len();
            let best = edges
                .iter()
                .filter(|e| e.kind == EdgeKind::Supersedes.as_u8())
                .map(|e| e.root)
                .min();
            if let Some(best) = best {
                by_root[i].insert(root, best);
            }
        }
    }
    // The same section of the successor, for sections.
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    for (i, (rank, ords)) in ranks.iter().zip(&deprecated).enumerate() {
        let mut ranges = BTreeSet::new();
        for &ord in ords {
            let root = ctx.root_of(rank.c, ord);
            if ord != root
                && let Some(&successor) = by_root[i].get(&root)
            {
                ranges.extend(ctx.doc_range(rank.c, successor));
            }
        }
        let ranges: Vec<(u32, u32)> = ranges.into_iter().collect();
        handles.push(if ranges.is_empty() {
            None
        } else {
            Some(ctx.add_atoms(&mut batch, rank.c, &ranges, Want::default())?)
        });
    }
    let replies = ctx.run(batch)?;
    for (i, ((rank, ords), handle)) in ranks.iter().zip(&deprecated).zip(handles).enumerate() {
        let successor_atoms = match handle {
            Some(handle) => handle.merge(&replies)?,
            None => Atoms::default(),
        };
        for &ord in ords {
            let root = ctx.root_of(rank.c, ord);
            let Some(&successor) = by_root[i].get(&root) else {
                continue;
            };
            if ord == root {
                out[i].insert(ord, successor);
                continue;
            }
            let anchor = atoms[i].get(ord).map(|a| a.anchor.clone()).unwrap_or_default();
            let found = ctx.doc_range(rank.c, successor).and_then(|(start, count)| {
                (start..start + count).find(|o| {
                    successor_atoms
                        .get(*o)
                        .is_some_and(|a| a.visible && a.anchor == anchor)
                })
            });
            out[i].insert(ord, found.unwrap_or(successor));
        }
    }
    Ok(out)
}

/// The fused atoms with status priors and redirects, best first, each query's own best
/// `floor` marked.
fn apply_priors(
    rank: &Rank,
    successors: &BTreeMap<u32, u32>,
    config: &QueryConfig,
    floor: usize,
) -> Vec<RankedAtom> {
    let mut merged: BTreeMap<u32, RankedAtom> = BTreeMap::new();
    let mut own: BTreeMap<u32, [f64; MAX_QUERIES]> = BTreeMap::new();
    for (ord, (score, mut why, scores)) in rank.fusion.fused(&rank.status, config.approved_boost) {
        let mut target = ord;
        let mut replaced = None;
        if rank.status.get(&ord).is_some_and(|s| s == "deprecated")
            && let Some(&successor) = successors.get(&ord)
        {
            if why.contains("exact") {
                let next = merged
                    .entry(successor)
                    .or_insert_with(|| RankedAtom::new(successor));
                next.score = next.score.max(score * 0.999);
                next.why.insert("successor".to_owned());
                next.replaces.insert(ord);
            } else {
                why.insert("redirect".to_owned());
                target = successor;
                replaced = Some(ord);
            }
        }
        let ranked = merged.entry(target).or_insert_with(|| RankedAtom::new(target));
        ranked.score = ranked.score.max(score);
        ranked.pinned |= rank.pinned.contains(&ord);
        ranked.why.extend(why);
        ranked.replaces.extend(replaced);
        let best = own.entry(target).or_insert([0.0; MAX_QUERIES]);
        for (best, score) in best.iter_mut().zip(scores) {
            *best = best.max(score);
        }
    }
    // A pinned atom leads, and its score is at least every other atom's.
    let lead = merged
        .values()
        .filter(|item| !item.pinned)
        .map(|item| item.score)
        .fold(0.0, f64::max);
    for item in merged.values_mut().filter(|item| item.pinned) {
        item.score = item.score.max(lead);
    }
    let mut ranked: Vec<RankedAtom> = merged.into_values().collect();
    ranked.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then(b.score.total_cmp(&a.score))
            .then(a.ord.cmp(&b.ord))
    });
    for query in 0..MAX_QUERIES {
        let score = |item: &RankedAtom| own.get(&item.ord).map_or(0.0, |scores| scores[query]);
        let mut best: Vec<usize> = (0..ranked.len()).filter(|&i| score(&ranked[i]) > 0.0).collect();
        best.sort_by(|&a, &b| score(&ranked[b]).total_cmp(&score(&ranked[a])).then(a.cmp(&b)));
        for &index in best.iter().take(floor) {
            ranked[index].queries |= query_bit(query);
        }
    }
    ranked
}

/// Reranks the head of `merged` through the `Reranker` port, unless the order is clear
/// (an exact match on top, or a margin). Returns the degraded tier on a failure.
fn rerank(
    ctx: &mut Ctx<'_, '_>,
    req: &SearchRequest,
    merged: &mut [(usize, RankedAtom)],
    atoms: &mut [Atoms],
    settings: &QueryConfig,
) -> Flow<Option<String>> {
    let head = (settings.rerank_top_k as usize).min(merged.len());
    if head < 2
        || merged[0].1.why.contains("exact")
        || merged[0].1.score >= settings.rerank_margin * merged[1].1.score
    {
        return Ok(None);
    }
    let query: Vec<&str> = req
        .queries
        .iter()
        .map(|q| q.trim())
        .filter(|q| !q.is_empty())
        .collect();
    let query = text::truncate_chars(&query.join("; "), RERANK_QUERY_CHARS);
    if query.is_empty() {
        return Ok(None);
    }
    let mut wanted: BTreeMap<usize, Vec<(u32, u32)>> = BTreeMap::new();
    for (c, item) in &merged[..head] {
        wanted.entry(*c).or_default().push((item.ord, 1));
    }
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    for (c, ranges) in &wanted {
        handles.push((
            *c,
            ctx.add_atoms(
                &mut batch,
                *c,
                ranges,
                Want {
                    body: false,
                    edges: false,
                    docs: true,
                },
            )?,
        ));
    }
    let replies = ctx.run(batch)?;
    for (c, handle) in handles {
        atoms[c].extend(handle.merge(&replies)?);
    }
    let mut slots = Vec::new();
    let mut passages = Vec::new();
    for (slot, (c, item)) in merged[..head].iter().enumerate() {
        let Some(fields) = atoms[*c].fields(item.ord) else {
            continue;
        };
        let allowed = ctx.views(*c).reranker.as_ref().is_some_and(|view| {
            kiwi_core::ClassId::from_hex(&fields.class).is_ok_and(|class| view.allows(&class))
        });
        if allowed {
            slots.push(slot);
            passages.push(format!("{}\n{}", fields.l0, fields.l1));
        }
    }
    if slots.len() < 2 {
        return Ok(None);
    }
    let mut batch = ctx.batch();
    let call = batch.push(
        Target::Rerank,
        "rerank",
        &serde_json::json!({ "query": query, "passages": passages }),
    )?;
    let replies = ctx.run(batch)?;
    #[derive(Deserialize)]
    struct Scores {
        scores: Vec<f32>,
    }
    let Some(scores) = replies
        .port(call)
        .and_then(|bytes| serde_json::from_slice::<Scores>(bytes).ok())
        .map(|s| s.scores)
        .filter(|s| s.len() == passages.len() && s.iter().all(|x| x.is_finite()))
    else {
        return Ok(Some(RERANK_TIER.to_owned()));
    };
    let mut order: Vec<usize> = (0..slots.len()).collect();
    order.sort_by(|a, b| scores[*b].total_cmp(&scores[*a]).then(a.cmp(b)));
    let picked: Vec<(usize, RankedAtom)> = order.iter().map(|&i| merged[slots[i]].clone()).collect();
    for (&slot, mut item) in slots.iter().zip(picked) {
        item.1.why.insert(RERANK_TIER.to_owned());
        merged[slot] = item;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order(fused: &BTreeMap<u32, Fused>) -> Vec<u32> {
        let mut order: Vec<u32> = fused.keys().copied().collect();
        order.sort_by(|a, b| fused[b].0.total_cmp(&fused[a].0).then(a.cmp(b)));
        order
    }

    #[test]
    fn expansions_count_once_and_ranks_below_the_depth_only_follow() {
        let mut fusion = Fusion::new(60.0);
        let list: Vec<u32> = (0..40).collect();
        fusion.add("bm25", RETRIEVER_WEIGHT, &list, query_bit(0));
        for _ in 0..4 {
            fusion.add_scored("bm25", &[(100, 2.0), (5, 1.0)], None, query_bit(0), true);
        }
        let fused = fusion.fused(&BTreeMap::new(), 1.02);
        // Four expansions that rank an atom first credit it once, at half weight.
        assert!((fused[&100].2[0] - EXPANSION_WEIGHT / 61.0).abs() < 1e-12);
        let order = order(&fused);
        let credited = FUSION_DEPTH + 1;
        assert!(order[..credited].iter().all(|&o| o < 30 || o == 100), "{order:?}");
        assert_eq!(order[credited..], (30..40).collect::<Vec<u32>>()[..]);
    }

    #[test]
    fn a_query_s_first_atom_leads_an_atom_two_queries_rank_seventh_or_lower() {
        let mut fusion = Fusion::new(60.0);
        let first: Vec<u32> = (0..8).collect();
        let second: Vec<u32> = (10..16).chain([7]).collect();
        fusion.add("bm25", RETRIEVER_WEIGHT, &first, query_bit(0));
        fusion.add("bm25", RETRIEVER_WEIGHT, &second, query_bit(1));
        let order = order(&fusion.fused(&BTreeMap::new(), 1.02));
        let at = |ord: u32| order.iter().position(|&o| o == ord).unwrap();
        assert!(at(0) < at(7), "{order:?}");
        assert!(at(10) < at(7), "{order:?}");
    }
}
