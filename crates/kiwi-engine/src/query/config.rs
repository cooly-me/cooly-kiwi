//! What a deployment tunes about answers (the server reads it from `kiwi.toml`'s
//! `[retrieval]` table and passes it with every query), and the fixed limits.

use serde::{Deserialize, Serialize};

use super::api::SearchRequest;

/// How atoms the caller may not see are shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HiddenMode {
    /// As if they did not exist (the default).
    #[default]
    Invisible,
    /// As stubs that name the owner, and as `redacted` counts.
    Stub,
}

/// The smallest token budget a request may name.
pub const MIN_BUDGET: u32 = 50;
/// The largest token budget of one answer, whatever a request or the configuration
/// names.
pub const MAX_BUDGET: u32 = 32_000;
/// `kiwi_map` budget when a request names none: the titles of about 150 documents.
pub const DEFAULT_MAP_BUDGET: u32 = 4_000;
/// `kiwi_search` budget for each query when a request names none: ten results with
/// their abstracts.
pub const DEFAULT_SEARCH_BUDGET: u32 = 1_000;
/// `kiwi_search` results considered for each query before the budget cut.
pub const DEFAULT_SEARCH_LIMIT: u32 = 10;
/// The most results for each query a request may ask for.
pub const MAX_SEARCH_LIMIT: u32 = 50;
/// `kiwi_read` budget when a request names none.
pub const DEFAULT_READ_BUDGET: u32 = 12_000;
/// The most queries one search may pass.
pub const MAX_QUERIES: usize = 8;
/// The longest query or literal, in characters.
pub const MAX_QUERY_CHARS: usize = 512;
/// The most ids one read may name.
pub const MAX_READ_IDS: usize = 20;
/// The most nodes a trace walks.
pub const MAX_TRACE_NODES: usize = 200;
/// The results each query of a search keeps, whatever the other queries rank.
pub const QUERY_FLOOR: usize = 3;

/// Answer settings of a corpus.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct QueryConfig {
    /// `kiwi_map` budget when a request names none.
    pub map_budget: u32,
    /// `kiwi_search` budget for each query when a request names none.
    pub search_budget: u32,
    /// `kiwi_search` results for each query when a request names no limit.
    pub search_limit: u32,
    /// `kiwi_read` budget when a request names none.
    pub read_budget: u32,
    /// The `k` of the reciprocal rank fusion of each query's own lists (its tiers).
    pub rrf_k: f64,
    /// Score multiplier, within each query's ranking, for atoms of approved documents:
    /// near the top a query's scores differ by about 1.6 % a rank, so 1.02 breaks near
    /// ties and never outranks relevance.
    pub approved_boost: f64,
    /// Hidden-atom display.
    pub hidden: HiddenMode,
    /// A convex fusion of the lexical and dense lists: the lexical share in `0..=1`
    /// (the dense list gets the rest), set once a deployment has labels from its
    /// Kiwi-Bench. Absent, both lists fuse by rank (RRF).
    pub lexical_weight: Option<f64>,
    /// Results from the top a reranker reorders; 0 turns reranking off.
    pub rerank_top_k: u32,
    /// The rerank is skipped when the first result's fused score is at least this many
    /// times the second's: the order is already clear.
    pub rerank_margin: f64,
    /// The weight of a query word's exact form (with its diacritics), added to its
    /// folded form's (1): it tells `toán` from `toàn`.
    pub exact_weight: f64,
    /// The weight of a query's syllable bigrams, added to their syllables'. Off by
    /// default: on Kiwi-Bench's catalogue of near-duplicate records they cost recall
    /// at every weight tried; a deployment whose own labels favour them turns them on.
    pub bigram_weight: f64,
}

impl Default for QueryConfig {
    fn default() -> Self {
        Self {
            map_budget: DEFAULT_MAP_BUDGET,
            search_budget: DEFAULT_SEARCH_BUDGET,
            search_limit: DEFAULT_SEARCH_LIMIT,
            read_budget: DEFAULT_READ_BUDGET,
            rrf_k: 60.0,
            approved_boost: 1.02,
            hidden: HiddenMode::Invisible,
            lexical_weight: None,
            rerank_top_k: 0,
            rerank_margin: 1.5,
            exact_weight: 0.25,
            bigram_weight: 0.0,
        }
    }
}

/// The queries a search answers: its non-blank queries, and at least one (a search by
/// filters alone).
pub fn query_count(req: &SearchRequest) -> usize {
    req.queries.iter().filter(|q| !q.trim().is_empty()).count().max(1)
}

impl QueryConfig {
    /// Whether atoms the caller may not see are shown as stubs.
    pub fn stub(&self) -> bool {
        self.hidden == HiddenMode::Stub
    }

    /// The token budget of a `kiwi_map` request.
    pub fn map_budget(&self, requested: Option<u32>) -> u32 {
        requested.unwrap_or(self.map_budget).clamp(MIN_BUDGET, MAX_BUDGET)
    }

    /// The token budget of a `kiwi_read` request (and of a `literal` page).
    pub fn read_budget(&self, requested: Option<u32>) -> u32 {
        requested
            .unwrap_or(self.read_budget)
            .clamp(MIN_BUDGET, MAX_BUDGET)
    }

    /// The token budget of a `kiwi_search` request: its budget for each query times
    /// the number of queries, at most [`MAX_BUDGET`].
    pub fn search_budget(&self, req: &SearchRequest) -> u32 {
        let each = req
            .budget
            .unwrap_or(self.search_budget)
            .clamp(MIN_BUDGET, MAX_BUDGET);
        let queries = u32::try_from(query_count(req)).unwrap_or(u32::MAX);
        each.saturating_mul(queries).min(MAX_BUDGET)
    }

    /// The results a search considers for each of its queries.
    pub fn query_limit(&self, req: &SearchRequest) -> usize {
        req.limit.unwrap_or(self.search_limit).clamp(1, MAX_SEARCH_LIMIT) as usize
    }

    /// The results a search considers before the budget cut.
    pub fn search_limit(&self, req: &SearchRequest) -> usize {
        self.query_limit(req) * query_count(req)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_budgets_and_limits_grow_with_the_queries() {
        let config = QueryConfig::default();
        let search = |queries: &[&str], budget: Option<u32>| SearchRequest {
            queries: queries.iter().map(|q| (*q).to_owned()).collect(),
            budget,
            ..SearchRequest::default()
        };
        let one = search(&["a"], None);
        let five = search(&["a", "b", "c", "d", " "], None);
        assert_eq!(config.search_budget(&one), DEFAULT_SEARCH_BUDGET);
        assert_eq!(config.search_budget(&five), 4 * DEFAULT_SEARCH_BUDGET);
        assert_eq!(config.search_limit(&five), 4 * DEFAULT_SEARCH_LIMIT as usize);
        assert_eq!(config.search_budget(&search(&[], None)), DEFAULT_SEARCH_BUDGET);
        let many = search(&["a", "b", "c", "d"], Some(MAX_BUDGET));
        assert_eq!(config.search_budget(&many), MAX_BUDGET);
        assert_eq!(config.read_budget(None), DEFAULT_READ_BUDGET);
        assert_eq!(config.read_budget(Some(1)), MIN_BUDGET);
        assert_eq!(config.map_budget(Some(u32::MAX)), MAX_BUDGET);
    }
}
