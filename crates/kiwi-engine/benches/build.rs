//! The build bench: what one changed document costs on synthetic corpora of 10,000 and
//! 100,000 atoms. A change must cost work in proportion to the change, not to the
//! corpus.
//!
//! `cargo bench -p kiwi-engine --bench build` (optionally `-- 10000 100000 1000000`).
//! For each size it builds the corpus fresh (documents compiled in parallel, as a host
//! does), then edits one document at a time and times the incremental build: the plan,
//! the one compile, and the assembly (delta segment, tombstones, key checks, lint,
//! manifest). The merge, amortised over the deltas it folds, is timed last.

#![allow(clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use kiwi_core::manifest::{Manifest, MergePolicy, SourceKind};
use kiwi_engine::governance::{Governance, KIWIOWNERS};
use kiwi_engine::{
    Built, Commit, CompileCache, MemoryBlocks, MemoryCache, NoVectors, TreeEntry, build, merge, plan,
};

const ATOMS_PER_DOC: usize = 10;

fn words(n: usize, seed: usize) -> String {
    const POOL: [&str; 24] = [
        "payments",
        "ledger",
        "settlement",
        "merchant",
        "refund",
        "idempotent",
        "retry",
        "budget",
        "review",
        "saga",
        "checkout",
        "invoice",
        "currency",
        "Vietnam",
        "thanh",
        "toán",
        "latency",
        "partition",
        "schema",
        "migration",
        "owner",
        "policy",
        "audit",
        "release",
    ];
    (0..n)
        .map(|i| POOL[(i * 7 + seed * 13 + i / 5) % POOL.len()])
        .collect::<Vec<_>>()
        .join(" ")
}

fn document(i: usize, docs: usize, edit: usize) -> String {
    let mut text = format!(
        "---\nid: DOC-{i}\ntype: rfc\nstatus: approved\nsummary: Document {i} of the synthetic corpus.\n---\n# Document {i}\n\n{}.\n",
        words(40, i + edit)
    );
    for s in 1..ATOMS_PER_DOC {
        let target = (i * 31 + s * 7) % docs;
        text.push_str(&format!(
            "\n## Section {s} {{#s{s}}}\n\n{}. See [doc {target}](../a{}/d{target}.md#s{s}) and DOC-{}.\n",
            words(55, i * ATOMS_PER_DOC + s),
            target % 20,
            (i + s) % docs,
        ));
    }
    text
}

struct Corpus {
    files: BTreeMap<String, String>,
}

impl Corpus {
    fn new(docs: usize) -> Self {
        let mut files = BTreeMap::new();
        files.insert(
            KIWIOWNERS.to_owned(),
            "*  label=internal  owner=@docs\na1/  access=finance\n".to_owned(),
        );
        for i in 0..docs {
            files.insert(format!("a{}/d{i}.md", i % 20), document(i, docs, 0));
        }
        Self { files }
    }

    fn tree(&self) -> Vec<TreeEntry> {
        self.files
            .iter()
            .map(|(path, text)| TreeEntry {
                path: path.clone(),
                blob: blake3::hash(text.as_bytes()).to_hex().to_string(),
            })
            .collect()
    }
}

fn run(
    previous: Option<&Manifest>,
    blocks: &MemoryBlocks,
    cache: &MemoryCache,
    corpus: &Corpus,
    tree: Vec<TreeEntry>,
    commit: &str,
    policy: MergePolicy,
) -> Built {
    let fetch = |path: &str| -> kiwi_engine::Result<Vec<u8>> { Ok(corpus.files[path].as_bytes().to_vec()) };
    build(
        previous,
        blocks,
        cache,
        Commit {
            source: SourceKind::Git,
            commit: commit.to_owned(),
            as_of: "2026-12-01".to_owned(),
            tree,
            fetch: &fetch,
            records: None,
            embedder: None,
        },
        &NoVectors,
        policy,
    )
    .unwrap()
}

/// Compiles every document in parallel into the cache, as a host fans a full build out.
fn warm(corpus: &Corpus, cache: &MemoryCache) {
    let governance = Governance::parse(vec![(
        KIWIOWNERS.to_owned(),
        corpus.files[KIWIOWNERS].as_bytes().to_vec(),
    )])
    .unwrap();
    let planned = plan(None, &corpus.tree(), &governance, None).unwrap().compile;
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
    let chunk = planned.len().div_ceil(threads).max(1);
    let compiled: Vec<(String, Vec<u8>)> = std::thread::scope(|scope| {
        let handles: Vec<_> = planned
            .chunks(chunk)
            .map(|part| {
                let governance = &governance;
                scope.spawn(move || {
                    let config = governance.compile_config();
                    part.iter()
                        .map(|doc| {
                            let bytes = corpus.files[&doc.file].as_bytes();
                            let compiled =
                                kiwi_compile::compile(&doc.file, bytes, &doc.defaults, &config).unwrap();
                            (doc.key.clone(), compiled.encode())
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    for (key, bytes) in compiled {
        cache.put(&key, &bytes).unwrap();
    }
}

fn ms(d: Duration) -> String {
    format!("{:.1} ms", d.as_secs_f64() * 1000.0)
}

fn median(mut values: Vec<Duration>) -> Duration {
    values.sort();
    values[values.len() / 2]
}

fn main() {
    let sizes: Vec<usize> = std::env::args()
        .skip(1)
        .filter_map(|a| a.parse().ok())
        .collect::<Vec<_>>();
    let sizes = if sizes.is_empty() {
        vec![10_000, 100_000]
    } else {
        sizes
    };
    println!(
        "| atoms | fresh build: assemble (compile, parallel) | one-file change: total | plan | compile + assemble | lint subjects | manifest | merge |"
    );
    println!("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for atoms in sizes {
        let docs = atoms / ATOMS_PER_DOC;
        let mut corpus = Corpus::new(docs);
        let cache = MemoryCache::new();
        let started = Instant::now();
        warm(&corpus, &cache);
        let compile_all = started.elapsed();
        let mut blocks = MemoryBlocks::new();
        let policy = MergePolicy {
            max_deltas: 64,
            max_dead_permille: 1000,
        };
        let tree = corpus.tree();
        let started = Instant::now();
        let fresh = run(None, &blocks, &cache, &corpus, tree, "c0", policy);
        let fresh_time = started.elapsed();
        for (_, bytes) in &fresh.segments {
            blocks.insert(bytes.clone());
        }
        let mut manifest = fresh.manifest;
        assert_eq!(manifest.atoms() as usize, docs * ATOMS_PER_DOC);

        let (mut totals, mut plans, mut assembles, mut subjects) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for round in 1..=7 {
            let target = (round * 7919) % docs;
            corpus.files.insert(
                format!("a{}/d{target}.md", target % 20),
                document(target, docs, round),
            );
            let governance = Governance::parse(vec![(
                KIWIOWNERS.to_owned(),
                corpus.files[KIWIOWNERS].as_bytes().to_vec(),
            )])
            .unwrap();
            // The host has the tree's blob ids from the forge; hashing is not timed.
            let tree = corpus.tree();
            let started = Instant::now();
            let planned = plan(Some(&manifest), &tree, &governance, None).unwrap();
            plans.push(started.elapsed());
            assert_eq!(planned.compile.len(), 1);
            let started = Instant::now();
            let built = run(
                Some(&manifest),
                &blocks,
                &cache,
                &corpus,
                tree,
                &format!("c{round}"),
                policy,
            );
            let total = started.elapsed();
            totals.push(total);
            assert_eq!(built.counts.compiled, 1);
            assembles.push(total.saturating_sub(plans[plans.len() - 1]));
            subjects.push(built.assembled.report.lint_evaluated);
            for (_, bytes) in &built.segments {
                blocks.insert(bytes.clone());
            }
            manifest = built.manifest;
        }
        let manifest_bytes = manifest.encode().unwrap().len();
        let started = Instant::now();
        let merged = merge(&manifest, &blocks).unwrap();
        let merge_time = started.elapsed();
        assert_eq!(merged.manifest.segments.len(), 1);
        subjects.sort();
        println!(
            "| {atoms} | {} (compile {}) | {} | {} | {} | {} | {} KiB | {} |",
            ms(fresh_time),
            ms(compile_all),
            ms(median(totals)),
            ms(median(plans)),
            ms(median(assembles)),
            subjects[subjects.len() / 2],
            manifest_bytes / 1024,
            ms(merge_time),
        );
    }
}
