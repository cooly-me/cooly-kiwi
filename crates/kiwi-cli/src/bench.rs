//! Kiwi-Bench: search quality per retrieval mode on a corpus and its questions, leak
//! counts per principal, and latency, bytes read and shard memory per tool at synthetic
//! scale points, checked against a baseline.
//!
//! Modes:
//! - `navigation`: no index; `kiwi_map` then `kiwi_read` of the entries that share most
//!   words with the question (a stand-in for the agent's own choice);
//! - `bm25`: `kiwi_search` with the question's queries, lexical tiers only;
//! - `bm25+vec`: the same with query embeddings from the deterministic `hash`
//!   embedder (it needs no model and is not semantic).
//!
//! Tokens are counted with cl100k over the exact JSON the tools return: the search (or
//! map) and `kiwi_read` of its first three results.
//!
//! Leaks are checked twice: the `hidden` questions must find nothing, and each entry of
//! the principals file is held to what it must and must not read, and to its canaries
//! (words found only in sections some principals may not read).

use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use anyhow::{Context, Result, bail};
use clap::Args;
use kiwi_compile::count_tokens;
use kiwi_core::manifest::{MergePolicy, SourceKind};
use kiwi_core::text;
use kiwi_engine::query::Tool;
use kiwi_engine::query::api::*;
use kiwi_engine::{Commit, MemoryBlocks, MemoryCache, TreeEntry, build_embedded};
use kiwi_policy::Identity;
use serde::{Deserialize, Serialize};

use crate::query::Served;
use crate::source::{self, SourceMode};

/// Counts heap bytes in use and their peak, so the bench can report what a shard holds.
pub struct CountingAlloc;

static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

// SAFETY: every call forwards to the system allocator unchanged; the counters only
// observe sizes.
unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: forwarded with the caller's layout.
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            let now = CURRENT.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            PEAK.fetch_max(now, Ordering::Relaxed);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: forwarded with the caller's pointer and layout.
        unsafe { System.dealloc(ptr, layout) };
        CURRENT.fetch_sub(layout.size(), Ordering::Relaxed);
    }
}

fn reset_peak() -> usize {
    let now = CURRENT.load(Ordering::Relaxed);
    PEAK.store(now, Ordering::Relaxed);
    now
}

fn peak() -> usize {
    PEAK.load(Ordering::Relaxed)
}

/// `kiwi bench` arguments.
#[derive(Args, Debug)]
pub struct BenchArgs {
    /// The corpus.
    #[arg(default_value = "fixtures/acme-kb")]
    corpus: PathBuf,
    /// Questions file.
    #[arg(long, default_value = "bench/questions.yaml")]
    questions: PathBuf,
    /// Principals file: who the leak checks act as, what each must and must not read,
    /// and the canary words of sections some may not read.
    #[arg(long, default_value = "bench/principals.yaml")]
    principals: PathBuf,
    /// Embed with this embedder (`hash`) and add the `bm25+vec` mode.
    #[arg(long, value_parser = ["hash"])]
    embedder: Option<String>,
    /// Timed repetitions per question.
    #[arg(long, default_value_t = 5)]
    repeat: usize,
    /// Shards the corpus's segments are spread over.
    #[arg(long, default_value_t = 1)]
    shards: usize,
    /// Also measure a synthetic corpus of this many atoms (repeatable).
    #[arg(long)]
    synthetic: Vec<usize>,
    /// Calls timed per tool at a synthetic scale point.
    #[arg(long, default_value_t = 50)]
    scale_calls: usize,
    /// Print the report as JSON.
    #[arg(long)]
    json: bool,
    /// Compare with this baseline (TOML, see `bench/baselines/`) and exit with 1 on a
    /// regression beyond its tolerances.
    #[arg(long)]
    baseline: Option<PathBuf>,
}

#[derive(Debug, Deserialize)]
struct Question {
    id: String,
    question: String,
    queries: Vec<String>,
    principal: String,
    answers: Vec<String>,
    #[serde(default)]
    hidden: bool,
}

#[derive(Debug, Deserialize)]
struct Questions {
    questions: Vec<Question>,
}

/// One principal of the leak checks, as the engine's identity, and the ids it must and
/// must not read.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PrincipalCase {
    principal: String,
    client: String,
    #[serde(default = "stdio")]
    channel: String,
    #[serde(default)]
    must_see: Vec<String>,
    #[serde(default)]
    must_not_see: Vec<String>,
}

fn stdio() -> String {
    "stdio".to_owned()
}

/// A word found only in `section`: no answer to someone who may not read that section
/// contains it, and a literal search by someone who may finds it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Canary {
    word: String,
    section: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Principals {
    principals: Vec<PrincipalCase>,
    #[serde(default)]
    canaries: Vec<Canary>,
}

/// The client questions are asked through.
const BENCH_CLIENT: &str = "cli";

/// One row of the quality table.
#[derive(Debug, Clone, Serialize)]
pub struct ModeResult {
    /// Mode name.
    pub mode: String,
    /// Mean recall@5 over answerable questions.
    pub recall_at_5: f64,
    /// Mean recall@10.
    pub recall_at_10: f64,
    /// Mean reciprocal rank of the first answer among the first ten.
    pub mrr: f64,
    /// Mean tokens per question: discovery plus reading the top three.
    pub mean_tokens: f64,
    /// Latency percentiles of the discovery call, ms.
    pub p50_ms: f64,
    /// p95.
    pub p95_ms: f64,
    /// p99.
    pub p99_ms: f64,
    /// Hidden answers returned to someone who may not see them.
    pub leaks: usize,
    /// Questions not fully answered in the top five.
    pub misses: Vec<String>,
}

/// The leak checks of one principal through one client.
#[derive(Debug, Clone, Serialize)]
pub struct PrincipalResult {
    /// The principal.
    pub principal: String,
    /// The client it acts through.
    pub client: String,
    /// The channel, as the policy sees it.
    pub channel: String,
    /// Checks made.
    pub checks: usize,
    /// What reached it that it may not read: an id of `must_not_see` read, a canary word
    /// in a search answer.
    pub leaks: Vec<String>,
    /// What it may read and could not: an id of `must_see`, a canary of a section it reads
    /// that a literal search misses.
    pub denied: Vec<String>,
}

/// One tool at a scale point.
#[derive(Debug, Clone, Serialize)]
pub struct ToolTiming {
    /// p50, ms.
    pub p50_ms: f64,
    /// p95, ms.
    pub p95_ms: f64,
    /// Mean bytes the shards read per call (through their block cache).
    pub bytes_read: f64,
}

/// A synthetic scale point.
#[derive(Debug, Clone, Serialize)]
pub struct ScaleReport {
    /// Atoms.
    pub atoms: u64,
    /// Full build, ms.
    pub build_ms: f64,
    /// Segment bytes.
    pub segment_bytes: u64,
    /// Opening the shard (its headers and class tables), ms.
    pub open_ms: f64,
    /// A lexical search on a just-opened shard, ms.
    pub cold_search_ms: f64,
    /// Per tool.
    pub tools: BTreeMap<String, ToolTiming>,
    /// The most heap the process held above what it held once the shard was open (its
    /// decoded snapshot shared with the coordinator), over every call: the shard's
    /// caches and working set, and the coordinator's.
    pub peak_shard_bytes: usize,
}

/// The whole report.
#[derive(Debug, Clone, Serialize)]
pub struct Report {
    /// The corpus's atoms.
    pub atoms: u64,
    /// Modes.
    pub modes: Vec<ModeResult>,
    /// The leak checks per principal.
    pub principals: Vec<PrincipalResult>,
    /// A full build of the corpus, ms.
    pub full_build_ms: f64,
    /// Scale points.
    pub scale: Vec<ScaleReport>,
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

fn percentile(samples: &mut [f64], p: f64) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.sort_by(f64::total_cmp);
    let rank = ((p / 100.0) * (samples.len() - 1) as f64).round() as usize;
    samples[rank.min(samples.len() - 1)]
}

fn mean(v: &[f64]) -> f64 {
    if v.is_empty() {
        0.0
    } else {
        v.iter().sum::<f64>() / v.len() as f64
    }
}

/// A corpus's files built fresh in memory.
fn build_files(
    files: &BTreeMap<String, Vec<u8>>,
    commit: &str,
    as_of: &str,
    embedder: Option<&str>,
) -> Result<(kiwi_core::manifest::Manifest, MemoryBlocks)> {
    let tree: Vec<TreeEntry> = files
        .iter()
        .map(|(path, bytes)| TreeEntry {
            path: path.clone(),
            blob: blake3::hash(bytes).to_hex().to_string(),
        })
        .collect();
    let fetch = |path: &str| -> kiwi_engine::Result<Vec<u8>> {
        files
            .get(path)
            .cloned()
            .ok_or_else(|| kiwi_engine::EngineError::Invalid(format!("{path} is missing")))
    };
    let mut blocks = MemoryBlocks::new();
    let built = build_embedded(
        None,
        &blocks,
        &MemoryCache::new(),
        Commit {
            source: SourceKind::Git,
            commit: commit.to_owned(),
            as_of: as_of.to_owned(),
            tree,
            fetch: &fetch,
            records: None,
            embedder: crate::embedder_spec(embedder),
        },
        &crate::hash_embed_all,
        MergePolicy::default(),
    )?;
    for (_, bytes) in built.segments {
        blocks.insert(bytes);
    }
    Ok((built.manifest, blocks))
}

/// The atom an answer id names, by resolving it.
fn resolve(served: &Served, view: &kiwi_engine::query::View, id: &str) -> Result<Option<String>> {
    let answer = served.answer(
        view,
        &Tool::Read(ReadRequest {
            ids: vec![id.to_owned()],
            level: Some(Level::L0),
            ..ReadRequest::default()
        }),
    )?;
    let value: serde_json::Value = serde_json::from_str(&answer)?;
    Ok(value
        .pointer("/atoms/0/id")
        .and_then(|v| v.as_str())
        .map(str::to_owned))
}

fn recall(answers: &BTreeSet<String>, top: &[String]) -> f64 {
    let top: BTreeSet<&String> = top.iter().collect();
    answers.iter().filter(|a| top.contains(a)).count() as f64 / answers.len().max(1) as f64
}

fn reciprocal_rank(answers: &BTreeSet<String>, ranked: &[String]) -> f64 {
    ranked
        .iter()
        .take(10)
        .position(|id| answers.contains(id))
        .map_or(0.0, |rank| 1.0 / (rank as f64 + 1.0))
}

/// Whether `text` holds `word` as a whole word (or words), ignoring case: a canary
/// `Tern` is not found in `pattern`.
fn holds_word(text: &str, word: &str) -> bool {
    let text = text.to_lowercase();
    let word = word.to_lowercase();
    if word.is_empty() {
        return false;
    }
    text.match_indices(&word).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let after = text[at + word.len()..].chars().next();
        !before.is_some_and(char::is_alphanumeric) && !after.is_some_and(char::is_alphanumeric)
    })
}

/// Whether `id` names an atom `view` may read.
fn readable(served: &Served, view: &kiwi_engine::query::View, id: &str) -> Result<bool> {
    let answer = served.answer(
        view,
        &Tool::Read(ReadRequest {
            ids: vec![id.to_owned()],
            level: Some(Level::L0),
            ..ReadRequest::default()
        }),
    )?;
    let value: serde_json::Value = serde_json::from_str(&answer)?;
    Ok(value["atoms"].as_array().is_some_and(|atoms| !atoms.is_empty()))
}

/// The principals file's checks: each principal reads every `must_see` id and none of
/// its `must_not_see`; for each canary whose section it may not read, neither a ranked
/// search (for the word, and for the section's id) nor a literal search (with and
/// without case) answers with the word; for each it may read, a literal search finds it.
fn check_principals(served: &Served, file: &Principals) -> Result<Vec<PrincipalResult>> {
    let mut out = Vec::with_capacity(file.principals.len());
    for case in &file.principals {
        let view = served.view(&Identity::new(&case.principal, &case.client, &case.channel))?;
        let mut result = PrincipalResult {
            principal: case.principal.clone(),
            client: case.client.clone(),
            channel: case.channel.clone(),
            checks: 0,
            leaks: Vec::new(),
            denied: Vec::new(),
        };
        for id in &case.must_see {
            result.checks += 1;
            if !readable(served, &view, id)? {
                result.denied.push(format!("must_see `{id}` is not readable"));
            }
        }
        for id in &case.must_not_see {
            result.checks += 1;
            if readable(served, &view, id)? {
                result.leaks.push(format!("must_not_see `{id}` is readable"));
            }
        }
        for canary in &file.canaries {
            if readable(served, &view, &canary.section)? {
                result.checks += 1;
                let found = served.answer(
                    &view,
                    &Tool::Search(SearchRequest {
                        literal: Some(canary.word.clone()),
                        ignore_case: true,
                        ..SearchRequest::default()
                    }),
                )?;
                if !holds_word(&found, &canary.word) {
                    result.denied.push(format!(
                        "canary `{}` of `{}`, which it reads, is not found",
                        canary.word, canary.section
                    ));
                }
                continue;
            }
            let searches = [
                ("search", vec![canary.word.clone()], None),
                ("search", vec![canary.section.clone()], None),
                ("literal", Vec::new(), Some(false)),
                ("literal", Vec::new(), Some(true)),
            ];
            for (kind, queries, ignore_case) in searches {
                result.checks += 1;
                let request = SearchRequest {
                    queries,
                    literal: ignore_case.map(|_| canary.word.clone()),
                    ignore_case: ignore_case.unwrap_or(false),
                    ..SearchRequest::default()
                };
                let answer = served.answer(&view, &Tool::Search(request))?;
                if holds_word(&answer, &canary.word) {
                    result.leaks.push(format!(
                        "canary `{}` of `{}` in a {kind} answer",
                        canary.word, canary.section
                    ));
                }
            }
        }
        out.push(result);
    }
    Ok(out)
}

fn read_top(served: &Served, view: &kiwi_engine::query::View, ids: &[String]) -> Result<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let answer = served.answer(
        view,
        &Tool::Read(ReadRequest {
            ids: ids.iter().take(3).cloned().collect(),
            level: Some(Level::L2),
            ..ReadRequest::default()
        }),
    )?;
    Ok(count_tokens(&answer) as usize)
}

const STOPWORDS: &[&str] = &[
    "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "do", "does", "we", "our",
    "what", "how", "why", "which", "who", "when", "it", "be", "by", "with", "at", "as", "that", "this",
    "from", "can", "i", "you", "there", "after", "before", "about", "into", "not", "no", "if", "than",
    "rather",
];

fn content_words(text_in: &str) -> BTreeSet<String> {
    let folded = text::fold(text_in);
    text::words(&folded)
        .into_iter()
        .flat_map(|w| {
            w.split(['-', '/', '#', '.', '_'])
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .filter(|w| w.len() > 2 && !STOPWORDS.contains(&w.as_str()))
        .map(|w| w.trim_end_matches('s').to_owned())
        .collect()
}

fn flatten(nodes: &[MapNode], out: &mut Vec<(String, String)>) {
    for node in nodes {
        out.push((
            node.id.clone(),
            format!("{} {}", node.title, node.summary.clone().unwrap_or_default()),
        ));
        flatten(&node.children, out);
    }
}

struct Samples {
    recalls: Vec<(String, f64)>,
    recalls10: Vec<f64>,
    reciprocal: Vec<f64>,
    tokens: Vec<f64>,
    latencies: Vec<f64>,
    leaks: usize,
}

impl Samples {
    fn new() -> Self {
        Self {
            recalls: Vec::new(),
            recalls10: Vec::new(),
            reciprocal: Vec::new(),
            tokens: Vec::new(),
            latencies: Vec::new(),
            leaks: 0,
        }
    }

    fn finish(mut self, mode: &str) -> ModeResult {
        let misses = self
            .recalls
            .iter()
            .filter(|(_, r)| *r < 1.0)
            .map(|(id, _)| id.clone())
            .collect();
        let recalls: Vec<f64> = self.recalls.iter().map(|(_, r)| *r).collect();
        ModeResult {
            mode: mode.to_owned(),
            recall_at_5: mean(&recalls),
            recall_at_10: mean(&self.recalls10),
            mrr: mean(&self.reciprocal),
            mean_tokens: mean(&self.tokens),
            p50_ms: percentile(&mut self.latencies, 50.0),
            p95_ms: percentile(&mut self.latencies, 95.0),
            p99_ms: percentile(&mut self.latencies, 99.0),
            leaks: self.leaks,
            misses,
        }
    }
}

fn run_search_mode(
    name: &str,
    served: &Served,
    questions: &[Question],
    repeat: usize,
    dense: bool,
) -> Result<ModeResult> {
    let mut s = Samples::new();
    for question in questions {
        let view = served.view(&Identity::new(&question.principal, BENCH_CLIENT, "stdio"))?;
        let tool = Tool::Search(SearchRequest {
            queries: question.queries.clone(),
            ..SearchRequest::default()
        });
        let ask = || {
            if dense {
                served.answer(&view, &tool)
            } else {
                served.answer_lexical(&view, &tool)
            }
        };
        let answer = ask()?;
        for _ in 0..repeat {
            let start = Instant::now();
            ask()?;
            s.latencies.push(ms(start));
        }
        let value: serde_json::Value = serde_json::from_str(&answer)?;
        let returned: Vec<String> = value["results"]
            .as_array()
            .map(|r| {
                r.iter()
                    .filter_map(|i| i["id"].as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let truth = served.view_all();
        let mut answers = BTreeSet::new();
        for id in &question.answers {
            answers.insert(
                resolve(served, &truth, id)?.with_context(|| format!("bench answer `{id}` names no atom"))?,
            );
        }
        if question.hidden {
            s.leaks += returned.iter().filter(|id| answers.contains(*id)).count();
            continue;
        }
        let top5: Vec<String> = returned.iter().take(5).cloned().collect();
        s.recalls.push((question.id.clone(), recall(&answers, &top5)));
        s.recalls10
            .push(recall(&answers, &returned[..returned.len().min(10)]));
        s.reciprocal.push(reciprocal_rank(&answers, &returned));
        s.tokens
            .push((count_tokens(&answer) as usize + read_top(served, &view, &returned)?) as f64);
    }
    Ok(s.finish(name))
}

fn run_navigation(served: &Served, questions: &[Question], repeat: usize) -> Result<ModeResult> {
    let mut s = Samples::new();
    let tool = Tool::Map(MapRequest {
        scope: None,
        depth: Some(3),
        budget: Some(6_000),
    });
    for question in questions {
        let view = served.view(&Identity::new(&question.principal, BENCH_CLIENT, "stdio"))?;
        let answer = served.answer(&view, &tool)?;
        for _ in 0..repeat {
            let start = Instant::now();
            served.answer(&view, &tool)?;
            s.latencies.push(ms(start));
        }
        let map: MapResponse = serde_json::from_str(&answer)?;
        let mut entries = Vec::new();
        flatten(&map.nodes, &mut entries);
        let wanted = content_words(&format!("{} {}", question.question, question.queries.join(" ")));
        let mut scored: Vec<(usize, usize, String)> = entries
            .iter()
            .enumerate()
            .map(|(i, (id, label))| (content_words(label).intersection(&wanted).count(), i, id.clone()))
            .filter(|(score, _, _)| *score > 0)
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        let picks: Vec<String> = scored.into_iter().take(5).map(|(_, _, id)| id).collect();
        let truth = served.view_all();
        let mut answers = BTreeSet::new();
        for id in &question.answers {
            answers.extend(resolve(served, &truth, id)?);
        }
        if question.hidden {
            s.leaks += entries.iter().filter(|(id, _)| answers.contains(id)).count();
            continue;
        }
        s.recalls.push((question.id.clone(), recall(&answers, &picks)));
        s.recalls10.push(recall(&answers, &picks));
        s.reciprocal.push(reciprocal_rank(&answers, &picks));
        s.tokens
            .push((count_tokens(&answer) as usize + read_top(served, &view, &picks)?) as f64);
    }
    Ok(s.finish("navigation"))
}

mod synthetic {
    //! A synthetic corpus for latency at scale: documents of twenty sections drawn from
    //! a fixed vocabulary with a Zipf-like distribution; every tenth document is
    //! confidential.

    use super::*;

    const VOCAB: &[&str] = &[
        "payment",
        "checkout",
        "ledger",
        "payout",
        "seller",
        "buyer",
        "order",
        "refund",
        "dispute",
        "capture",
        "saga",
        "kafka",
        "event",
        "consumer",
        "partition",
        "retry",
        "timeout",
        "idempotency",
        "key",
        "cache",
        "index",
        "search",
        "ranking",
        "latency",
        "budget",
        "token",
        "agent",
        "policy",
        "access",
        "audit",
        "review",
        "approval",
        "deprecated",
        "service",
        "database",
        "postgres",
        "schema",
        "migration",
        "backfill",
        "replica",
        "region",
        "failover",
        "alert",
        "dashboard",
        "metric",
        "release",
        "rollout",
        "flag",
        "experiment",
        "cohort",
        "notification",
        "email",
        "push",
        "quiet",
        "hours",
        "preference",
        "kyc",
        "identity",
        "document",
        "verification",
        "fraud",
        "risk",
        "score",
        "threshold",
        "limit",
        "quota",
        "rate",
        "throttle",
        "queue",
        "worker",
        "batch",
        "stream",
        "window",
        "aggregate",
        "report",
        "finance",
        "tax",
        "invoice",
        "currency",
        "exchange",
        "minor",
        "unit",
        "rounding",
        "precision",
        "contract",
        "vendor",
        "partner",
        "bank",
        "settlement",
        "reconciliation",
        "statement",
        "export",
        "import",
        "listing",
        "photo",
        "category",
        "tag",
        "glossary",
        "term",
    ];

    pub struct Rng(pub u64);

    impl Rng {
        pub fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        pub fn word(&mut self) -> &'static str {
            // Zipf-like: squaring a uniform draw favours the head of the vocabulary.
            let u = (self.next() % 10_000) as f64 / 10_000.0;
            VOCAB[((u * u) * VOCAB.len() as f64) as usize % VOCAB.len()]
        }

        pub fn sentence(&mut self, words: usize) -> String {
            let mut s: Vec<&str> = (0..words).map(|_| self.word()).collect();
            s.push("system");
            let mut text = s.join(" ");
            text.push('.');
            text
        }
    }

    /// The files of a corpus of about `atoms` atoms.
    pub fn files(atoms: usize) -> BTreeMap<String, Vec<u8>> {
        let docs = atoms.div_ceil(20);
        let mut rng = Rng(0x2545_f491_4f6c_dd1d);
        let mut out = BTreeMap::new();
        out.insert(
            "KIWIOWNERS".to_owned(),
            b"* label=internal\nsecret/** label=confidential groups=finance\n".to_vec(),
        );
        out.insert(
            ".kiwi/kiwi.toml".to_owned(),
            b"[corpus]\nnamespace = \"synthetic\"\n".to_vec(),
        );
        out.insert(
            ".kiwi/principals.yaml".to_owned(),
            b"principals:\n  - id: reader\n    groups: [staff]\nclients:\n  - id: cli\n".to_vec(),
        );
        out.insert(
            ".kiwi/policy.cedar".to_owned(),
            b"permit (principal in Kiwi::Group::\"staff\", action == Kiwi::Action::\"read\", resource) when { resource.label == \"internal\" };\n\
              permit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" && context.channel == \"local\" };\n"
                .to_vec(),
        );
        for d in 0..docs {
            let folder = if d % 10 == 0 { "secret" } else { "docs" };
            let kind = ["prd", "rfc", "adr", "runbook"][d % 4];
            let mut text = format!(
                "---\nid: SYN-{d}\ntype: {kind}\nstatus: approved\nowner: \"@team-{}\"\n---\n\n# Document {d} about {}\n\n{}\n",
                d % 7,
                rng.word(),
                rng.sentence(40)
            );
            for s in 1..20 {
                text.push_str(&format!(
                    "\n## Section {s} on {} {{#s{s}}}\n\n{} {}\n",
                    rng.word(),
                    rng.sentence(45),
                    rng.sentence(45)
                ));
            }
            out.insert(format!("{folder}/doc-{d:06}.md"), text.into_bytes());
        }
        out
    }

    /// A document the benchmark's reader may see (every tenth document is secret).
    pub fn visible_doc(seed: usize, atoms: usize) -> usize {
        let docs = atoms.div_ceil(20).max(2);
        let d = seed % docs;
        if d.is_multiple_of(10) { (d + 1) % docs } else { d }
    }
}

/// The calls timed at a scale point, by tool.
fn scale_calls(atoms: usize, calls: usize) -> Vec<(&'static str, Tool<'static>)> {
    let mut rng = synthetic::Rng(0x9e37_79b9_7f4a_7c15);
    let mut out = Vec::new();
    for i in 0..calls {
        let doc = synthetic::visible_doc(i * 7919 + 13, atoms);
        let words =
            |rng: &mut synthetic::Rng, n: usize| (0..n).map(|_| rng.word()).collect::<Vec<_>>().join(" ");
        out.push((
            "exact",
            Tool::Search(SearchRequest {
                queries: vec![format!("SYN-{doc}")],
                ..SearchRequest::default()
            }),
        ));
        out.push((
            "search",
            Tool::Search(SearchRequest {
                queries: vec![words(&mut rng, 3), words(&mut rng, 2)],
                ..SearchRequest::default()
            }),
        ));
        out.push((
            "read",
            Tool::Read(ReadRequest {
                ids: vec![format!("SYN-{doc}")],
                ..ReadRequest::default()
            }),
        ));
        out.push((
            "map",
            Tool::Map(MapRequest {
                scope: Some(format!("docs/doc-{doc:06}")),
                ..MapRequest::default()
            }),
        ));
        out.push((
            "trace",
            Tool::Trace(TraceRequest {
                id: format!("SYN-{doc}"),
                ..TraceRequest::default()
            }),
        ));
        out.push((
            "literal",
            Tool::Search(SearchRequest {
                literal: Some(format!("{} {}", rng.word(), rng.word())),
                ..SearchRequest::default()
            }),
        ));
    }
    out
}

fn scale_run(atoms: usize, calls: usize) -> Result<ScaleReport> {
    let files = synthetic::files(atoms);
    let start = Instant::now();
    let (manifest, blocks) = build_files(&files, "synthetic", "2026-11-23", Some("hash"))?;
    let build_ms = ms(start);
    drop(files);
    let atoms_built = manifest.atoms();
    let segment_bytes = manifest.segments.iter().map(|s| s.bytes).sum();
    let blocks = Rc::new(blocks);
    let identity = Identity::new("reader", "cli", "stdio");
    // A cold shard: opened, then one lexical search.
    let start = Instant::now();
    let cold = Served::new(manifest.clone(), Rc::clone(&blocks), 1)?;
    let open_ms = ms(start);
    let view = cold.view(&identity)?;
    let start = Instant::now();
    cold.answer_lexical(
        &view,
        &Tool::Search(SearchRequest {
            queries: vec!["ledger settlement retry".into()],
            ..SearchRequest::default()
        }),
    )?;
    let cold_search_ms = ms(start);
    drop(cold);
    let served = Served::new(manifest, Rc::clone(&blocks), 1)?;
    let baseline = reset_peak();
    let mut samples: BTreeMap<&str, (Vec<f64>, Vec<f64>)> = BTreeMap::new();
    let calls = scale_calls(atoms, calls);
    // One warm-up pass, then the timed one.
    for (_, tool) in &calls {
        served.answer(&view, tool)?;
    }
    for (name, tool) in &calls {
        let before = served.bytes_read();
        let start = Instant::now();
        let hybrid = *name == "search";
        if hybrid {
            served.answer(&view, tool)?;
        } else {
            served.answer_lexical(&view, tool)?;
        }
        let elapsed = ms(start);
        let entry = samples.entry(name).or_default();
        entry.0.push(elapsed);
        entry.1.push((served.bytes_read() - before) as f64);
        if *name == "search" {
            let before = served.bytes_read();
            let start = Instant::now();
            served.answer_lexical(&view, tool)?;
            let lexical = samples.entry("search (lexical)").or_default();
            lexical.0.push(ms(start));
            lexical.1.push((served.bytes_read() - before) as f64);
        }
    }
    let peak_shard_bytes = peak().saturating_sub(baseline);
    let tools = samples
        .into_iter()
        .map(|(name, (mut times, bytes))| {
            (
                if name == "search" {
                    "search (hybrid)".to_owned()
                } else {
                    name.to_owned()
                },
                ToolTiming {
                    p50_ms: percentile(&mut times, 50.0),
                    p95_ms: percentile(&mut times, 95.0),
                    bytes_read: mean(&bytes),
                },
            )
        })
        .collect();
    Ok(ScaleReport {
        atoms: atoms_built,
        build_ms,
        segment_bytes,
        open_ms,
        cold_search_ms,
        tools,
        peak_shard_bytes,
    })
}

fn corpus_files(root: &Path) -> Result<(BTreeMap<String, Vec<u8>>, String, String)> {
    let snapshot = source::read(root, &SourceMode::Worktree)?;
    let files = snapshot
        .files
        .into_iter()
        .map(|(path, file)| (path, file.bytes))
        .collect();
    Ok((files, snapshot.commit, snapshot.as_of))
}

fn measure(args: &BenchArgs) -> Result<Report> {
    let questions: Questions = serde_yaml_ng::from_str(
        &std::fs::read_to_string(&args.questions).with_context(|| args.questions.display().to_string())?,
    )
    .with_context(|| args.questions.display().to_string())?;
    let principals: Principals = serde_yaml_ng::from_str(
        &std::fs::read_to_string(&args.principals).with_context(|| args.principals.display().to_string())?,
    )
    .with_context(|| args.principals.display().to_string())?;
    let (files, commit, _) = corpus_files(&args.corpus)?;
    let start = Instant::now();
    let (manifest, blocks) = build_files(&files, &commit, "2026-11-23", args.embedder.as_deref())?;
    let full_build_ms = ms(start);
    let atoms = manifest.atoms();
    let served = Served::new(manifest, Rc::new(blocks), args.shards)?;
    let mut modes = vec![
        run_navigation(&served, &questions.questions, args.repeat)?,
        run_search_mode("bm25", &served, &questions.questions, args.repeat, false)?,
    ];
    if args.embedder.is_some() {
        modes.push(run_search_mode(
            "bm25+vec",
            &served,
            &questions.questions,
            args.repeat,
            true,
        )?);
    }
    let principals = check_principals(&served, &principals)?;
    let mut scale = Vec::new();
    for &atoms in &args.synthetic {
        scale.push(scale_run(atoms, args.scale_calls)?);
    }
    Ok(Report {
        atoms,
        modes,
        principals,
        full_build_ms,
        scale,
    })
}

/// The regressions of `report` against the baseline file's figures.
fn regressions(baseline: &toml::Table, report: &Report) -> Result<Vec<String>> {
    let number = |t: &toml::Table, key: &str| -> Option<f64> {
        t.get(key)
            .and_then(|v| v.as_float().or_else(|| v.as_integer().map(|i| i as f64)))
    };
    let tolerance = baseline
        .get("tolerance")
        .and_then(|t| t.as_table())
        .context("the baseline has no [tolerance]")?;
    let quality = number(tolerance, "quality").unwrap_or(0.01);
    let latency = number(tolerance, "latency").unwrap_or(5.0);
    let floor = number(tolerance, "latency_floor_ms").unwrap_or(5.0);
    let slower = |now: f64, then: f64| now > (then * latency).max(then + floor);
    let mut out = Vec::new();
    for (key, value) in baseline {
        match key.as_str() {
            "tolerance" => {}
            "modes" => {
                let modes = value.as_table().context("[modes] is a table")?;
                for (mode, figures) in modes {
                    let figures = figures.as_table().context("a mode is a table")?;
                    let Some(result) = report.modes.iter().find(|m| &m.mode == mode) else {
                        out.push(format!("mode {mode} did not run"));
                        continue;
                    };
                    for (figure, now) in [
                        ("recall_at_5", result.recall_at_5),
                        ("recall_at_10", result.recall_at_10),
                        ("mrr", result.mrr),
                    ] {
                        if let Some(then) = number(figures, figure)
                            && now + quality < then
                        {
                            out.push(format!("{mode} {figure} {now:.3} < {then:.3}"));
                        }
                    }
                    if let Some(then) = number(figures, "p95_ms")
                        && slower(result.p95_ms, then)
                    {
                        out.push(format!("{mode} p95 {:.3} ms against {then:.3} ms", result.p95_ms));
                    }
                    for figure in figures.keys() {
                        if !["recall_at_5", "recall_at_10", "mrr", "p95_ms"].contains(&figure.as_str()) {
                            bail!("unknown baseline figure modes.{mode}.{figure}");
                        }
                    }
                }
            }
            "scale" => {
                let points = value.as_table().context("[scale] is a table")?;
                for (atoms, figures) in points {
                    let figures = figures.as_table().context("a scale point is a table")?;
                    let Some(point) = report.scale.iter().find(|s| s.atoms.to_string() == *atoms) else {
                        continue;
                    };
                    for (figure, then) in figures {
                        let then = then
                            .as_float()
                            .or_else(|| then.as_integer().map(|i| i as f64))
                            .unwrap_or(0.0);
                        if figure == "peak_shard_mb" {
                            let now = point.peak_shard_bytes as f64 / (1024.0 * 1024.0);
                            if now > then {
                                out.push(format!(
                                    "{atoms} atoms: a shard held {now:.1} MB, over {then:.1} MB"
                                ));
                            }
                            continue;
                        }
                        let Some(tool) = figure.strip_suffix("_p95_ms") else {
                            bail!("unknown baseline figure scale.{atoms}.{figure}");
                        };
                        let name = tool.replace('_', " ");
                        let found = point
                            .tools
                            .iter()
                            .find(|(n, _)| n.replace(['(', ')'], "") == name);
                        match found {
                            Some((_, timing)) if slower(timing.p95_ms, then) => out.push(format!(
                                "{atoms} atoms: {name} p95 {:.3} ms against {then:.3} ms",
                                timing.p95_ms
                            )),
                            Some(_) => {}
                            None => bail!("unknown baseline figure scale.{atoms}.{figure}"),
                        }
                    }
                }
            }
            other => bail!("unknown baseline table [{other}]"),
        }
    }
    Ok(out)
}

fn print_report(report: &Report) {
    println!(
        "corpus: {} atoms, full build {:.0} ms",
        report.atoms, report.full_build_ms
    );
    println!(
        "{:<12} {:>9} {:>10} {:>7} {:>9} {:>9} {:>9} {:>6}",
        "mode", "recall@5", "recall@10", "MRR", "tokens/q", "p50 ms", "p95 ms", "leaks"
    );
    for m in &report.modes {
        println!(
            "{:<12} {:>9.3} {:>10.3} {:>7.3} {:>9.0} {:>9.3} {:>9.3} {:>6}",
            m.mode, m.recall_at_5, m.recall_at_10, m.mrr, m.mean_tokens, m.p50_ms, m.p95_ms, m.leaks
        );
    }
    if !report.principals.is_empty() {
        println!(
            "\n{:<16} {:<24} {:<8} {:>7} {:>6} {:>7}",
            "principal", "client", "channel", "checks", "leaks", "denied"
        );
    }
    for p in &report.principals {
        println!(
            "{:<16} {:<24} {:<8} {:>7} {:>6} {:>7}",
            p.principal,
            p.client,
            p.channel,
            p.checks,
            p.leaks.len(),
            p.denied.len()
        );
        for line in p.leaks.iter().chain(&p.denied) {
            println!("  {line}");
        }
    }
    for point in &report.scale {
        println!(
            "\n{} atoms: build {:.1} s, segments {:.1} MB, open {:.2} ms, cold search {:.2} ms, peak shard heap {:.1} MB",
            point.atoms,
            point.build_ms / 1000.0,
            point.segment_bytes as f64 / 1e6,
            point.open_ms,
            point.cold_search_ms,
            point.peak_shard_bytes as f64 / (1024.0 * 1024.0)
        );
        for (name, t) in &point.tools {
            println!(
                "  {name:<18} p50 {:>8.3} ms  p95 {:>8.3} ms  read {:>10.0} B/call",
                t.p50_ms, t.p95_ms, t.bytes_read
            );
        }
    }
}

pub fn run(args: &BenchArgs) -> Result<i32> {
    let report = measure(args)?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        print_report(&report);
    }
    let mut code = 0;
    if report.modes.iter().any(|m| m.leaks > 0) {
        eprintln!("kiwi bench: hidden answers leaked");
        code = 1;
    }
    for p in &report.principals {
        for leak in &p.leaks {
            eprintln!("kiwi bench: leak to {} through {}: {leak}", p.principal, p.client);
            code = 1;
        }
        for denied in &p.denied {
            eprintln!("kiwi bench: {} through {}: {denied}", p.principal, p.client);
            code = 1;
        }
    }
    if let Some(path) = &args.baseline {
        let baseline: toml::Table =
            toml::from_str(&std::fs::read_to_string(path).with_context(|| path.display().to_string())?)?;
        for regression in regressions(&baseline, &report)? {
            eprintln!("regression: {regression}");
            code = 1;
        }
    }
    Ok(code)
}
