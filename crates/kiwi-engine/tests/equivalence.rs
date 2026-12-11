//! The equivalence property: for random sequences of commits (documents added, edited,
//! removed and renamed; `KIWIOWNERS`, policy and configuration changes), a snapshot
//! built incrementally on the previous one is logically identical to a fresh build of
//! the same commit — the same global order, documents, atoms, bodies, postings,
//! vectors, live statistics, keys, edges, lint findings and governance — and a build
//! that fails fails the same way both ways.
//!
//! `PROPTEST_CASES` sets the number of sequences (64 by default).

#![allow(clippy::unwrap_used)]

mod common;

use common::{Repo, Store, embedder};
use kiwi_core::ClassId;
use kiwi_core::manifest::{ClassStats, Manifest, MergePolicy};
use kiwi_engine::EngineError;
use proptest::prelude::*;

const PATHS: [&str; 12] = [
    "adr/a1.md",
    "adr/a2.md",
    "adr/a3.md",
    "notes/n1.md",
    "notes/n2.md",
    "notes/deep/n3.md",
    "finance/f1.md",
    "glossary.md",
    "terms/more.md",
    "README.md",
    "adr/a1.md.md",
    "Notes/N1.md",
];
const IDS: [&str; 6] = ["ADR-1", "ADR-2", "ADR-3", "N-1", "F-1", "adr/a2"];
const TARGETS: [&str; 7] = ["ADR-1", "ADR-2", "ADR-3", "N-1", "adr/a1", "notes/n1", "ADR-404"];
const HEADINGS: [&str; 4] = ["Context", "Decision", "Pricing", "Notes"];
const LINKS: [&str; 6] = [
    "../adr/a1.md",
    "a2.md#decision",
    "../notes/n1.md#context",
    "#notes",
    "../../outside.md",
    "missing.md",
];
const TERMS: [&str; 4] = ["Payout", "Ledger", "Cart", "Settlement"];
const OWNERS: [&str; 4] = [
    "*  label=internal\n",
    "*  label=internal  owner=@docs\nfinance/  access=finance\n",
    "*  label=public\nadr/  label=internal  owner=@arch\n",
    "notes/  owner=@notes\n",
];
/// Policies, each also deciding what the embedder (`plugin:embed`) may read.
const POLICIES: [&str; 3] = [
    "permit (principal, action == Kiwi::Action::\"read\", resource) when { resource.label == \"public\" };\n",
    "permit (principal in Kiwi::Group::\"staff\", action == Kiwi::Action::\"read\", resource);\n\
     permit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" };\n",
    "permit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" && resource.label == \"internal\" };\n",
];
const CONFIGS: [&str; 3] = [
    "[corpus]\nnamespace = \"prop\"\n",
    "[corpus]\nnamespace = \"prop\"\n[atoms]\nmin_tokens = 30\nmax_tokens = 120\n",
    "[corpus]\nnamespace = \"prop\"\n[retrieval]\nhidden = \"stub\"\n",
];

#[derive(Debug, Clone)]
struct Section {
    heading: usize,
    anchor: bool,
    finance: bool,
    level: u8,
    words: usize,
    link: Option<usize>,
    mention: Option<usize>,
}

#[derive(Debug, Clone)]
struct Doc {
    id: Option<usize>,
    glossary: bool,
    status: usize,
    owner: bool,
    summary: bool,
    review: Option<usize>,
    supersedes: Option<usize>,
    amends: Option<usize>,
    amended_by: Option<usize>,
    access: bool,
    terms: Vec<(usize, Option<usize>)>,
    sections: Vec<Section>,
}

fn words(n: usize, salt: usize) -> String {
    const POOL: [&str; 12] = [
        "payments",
        "ledger",
        "settle",
        "Thanh",
        "toán",
        "idempotent",
        "keys",
        "retry",
        "budget",
        "review",
        "saga",
        "checkout",
    ];
    (0..n)
        .map(|i| POOL[(i * 7 + salt) % POOL.len()])
        .collect::<Vec<_>>()
        .join(" ")
}

fn render(doc: &Doc) -> String {
    let mut front = Vec::new();
    if let Some(id) = doc.id {
        front.push(format!("id: {}", IDS[id]));
    }
    if doc.glossary {
        front.push("type: glossary".into());
    }
    front.push(format!(
        "status: {}",
        ["draft", "approved", "deprecated"][doc.status]
    ));
    if doc.owner {
        front.push("owner: \"@me\"".into());
    }
    if doc.summary {
        front.push("summary: A summary.".into());
    }
    if let Some(r) = doc.review {
        front.push(format!("review_by: {}", ["2026-06-03", "2027-01-01"][r]));
    }
    for (key, target) in [
        ("supersedes", doc.supersedes),
        ("amends", doc.amends),
        ("amended_by", doc.amended_by),
    ] {
        if let Some(t) = target {
            front.push(format!("{key}: [{}]", TARGETS[t]));
        }
    }
    if doc.access {
        front.push("access: { label: confidential, groups: [legal] }".into());
    }
    let mut out = format!("---\n{}\n---\n# Title\n\n{}\n", front.join("\n"), words(30, 1));
    if doc.glossary {
        for (term, alias) in &doc.terms {
            out.push_str(&format!("\n## {}\n\n", TERMS[*term]));
            if let Some(alias) = alias {
                out.push_str(&format!("Aliases: {}\n\n", TERMS[*alias].to_lowercase()));
            }
            out.push_str(&format!("{}.\n", words(6, *term)));
        }
        return out;
    }
    for (i, s) in doc.sections.iter().enumerate() {
        let hashes = "#".repeat(usize::from(s.level));
        let mut attrs = Vec::new();
        if s.anchor {
            attrs.push(format!("#{}-{i}", HEADINGS[s.heading].to_lowercase()));
        }
        if s.finance {
            attrs.push("access=finance".into());
        }
        let attrs = if attrs.is_empty() {
            String::new()
        } else {
            format!(" {{{}}}", attrs.join(" "))
        };
        out.push_str(&format!(
            "\n{hashes} {}{attrs}\n\n{}.",
            HEADINGS[s.heading],
            words(s.words, i)
        ));
        if let Some(link) = s.link {
            out.push_str(&format!(" See [it]({}).", LINKS[link]));
        }
        if let Some(mention) = s.mention {
            out.push_str(&format!(" As {} says.", TARGETS[mention]));
        }
        out.push('\n');
    }
    out
}

fn section() -> impl Strategy<Value = Section> {
    (
        0..HEADINGS.len(),
        any::<bool>(),
        prop::bool::weighted(0.2),
        2u8..=3,
        prop::sample::select(vec![4usize, 20, 90, 260]),
        prop::option::weighted(0.4, 0..LINKS.len()),
        prop::option::weighted(0.4, 0..TARGETS.len()),
    )
        .prop_map(
            |(heading, anchor, finance, level, words, link, mention)| Section {
                heading,
                anchor,
                finance,
                level,
                words,
                link,
                mention,
            },
        )
}

fn doc() -> impl Strategy<Value = Doc> {
    (
        (
            prop::option::weighted(0.5, 0..IDS.len()),
            prop::bool::weighted(0.2),
            0..3usize,
            any::<bool>(),
            any::<bool>(),
            prop::option::weighted(0.3, 0..2usize),
        ),
        (
            prop::option::weighted(0.3, 0..TARGETS.len()),
            prop::option::weighted(0.2, 0..TARGETS.len()),
            prop::option::weighted(0.2, 0..TARGETS.len()),
            prop::bool::weighted(0.1),
        ),
        prop::collection::vec((0..TERMS.len(), prop::option::of(0..TERMS.len())), 1..3),
        prop::collection::vec(section(), 0..4),
    )
        .prop_map(
            |(
                (id, glossary, status, owner, summary, review),
                (supersedes, amends, amended_by, access),
                terms,
                sections,
            )| {
                Doc {
                    id,
                    glossary,
                    status,
                    owner,
                    summary,
                    review,
                    supersedes,
                    amends,
                    amended_by,
                    access,
                    terms,
                    sections,
                }
            },
        )
}

#[derive(Debug, Clone)]
enum Op {
    /// Whether the embedder answers from now on.
    Embedder(bool),
    /// The embedder's model.
    Model(usize),
    Put(usize, Doc),
    Delete(usize),
    Rename(usize, usize),
    Owners(usize),
    Policy(usize),
    Config(usize),
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        6 => (0..PATHS.len(), doc()).prop_map(|(p, d)| Op::Put(p, d)),
        2 => (0..PATHS.len()).prop_map(Op::Delete),
        1 => (0..PATHS.len(), 0..PATHS.len()).prop_map(|(a, b)| Op::Rename(a, b)),
        1 => (0..OWNERS.len()).prop_map(Op::Owners),
        1 => (0..POLICIES.len()).prop_map(Op::Policy),
        1 => (0..CONFIGS.len()).prop_map(Op::Config),
        2 => any::<bool>().prop_map(Op::Embedder),
        1 => (0..2usize).prop_map(Op::Model),
    ]
}

/// A commit: several operations at once.
fn commits() -> impl Strategy<Value = Vec<Vec<Op>>> {
    prop::collection::vec(prop::collection::vec(op(), 1..5), 1..8)
}

fn apply(repo: &mut Repo, op: &Op) {
    match op {
        Op::Put(path, doc) => repo.set(PATHS[*path], render(doc)),
        Op::Delete(path) => repo.remove(PATHS[*path]),
        Op::Rename(from, to) => {
            if let Some(text) = repo.files.remove(PATHS[*from]) {
                repo.set(PATHS[*to], text);
            }
        }
        Op::Owners(v) => repo.set("KIWIOWNERS", OWNERS[*v]),
        Op::Policy(v) => repo.set(".kiwi/policy.cedar", POLICIES[*v]),
        Op::Config(v) => repo.set(".kiwi/kiwi.toml", CONFIGS[*v]),
        Op::Embedder(_) | Op::Model(_) => {}
    }
}

/// A document's place in the global order: its path, atoms and statistics.
type Order = (String, u32, Vec<(ClassId, ClassStats)>);

/// How a failed build failed, comparably.
fn failure(error: &EngineError) -> String {
    match error {
        EngineError::KeyConflicts(conflicts) => format!("{conflicts:?}"),
        other => other.to_string(),
    }
}

fn run(sequence: &[Vec<Op>], policy: MergePolicy) -> Result<(), TestCaseError> {
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", OWNERS[0]);
    repo.set(".kiwi/kiwi.toml", CONFIGS[0]);
    repo.set(".kiwi/policy.cedar", POLICIES[1]);
    let mut incremental = Store::new(policy);
    let mut model = "m1";
    for (i, ops) in sequence.iter().enumerate() {
        for op in ops {
            match op {
                Op::Embedder(available) => incremental.available = *available,
                Op::Model(m) => model = ["m1", "m2"][*m],
                other => apply(&mut repo, other),
            }
        }
        incremental.embedder = Some(embedder(model));
        let commit = format!("c{i}");
        let as_of = format!("2026-06-{:02}", i + 1);
        // The oracle: a fresh build whose embedder answers.
        let mut fresh = Store::new(MergePolicy::default());
        fresh.embedder = Some(embedder(model));
        let expected = fresh.build(&repo, &commit, &as_of);
        let actual = incremental.build(&repo, &commit, &as_of);
        match (expected, actual) {
            (Ok(_), Ok(_)) if !incremental.available => {
                // Vectors wait for the embedder; everything else is already the same.
                prop_assert_eq!(
                    fresh.lexical(),
                    incremental.lexical(),
                    "snapshots differ at commit {}",
                    i
                );
            }
            (Ok(_), Ok(_)) => {
                let (a, b) = (fresh.logical(), incremental.logical());
                prop_assert_eq!(&a.docs, &b.docs, "documents differ at commit {}", i);
                prop_assert_eq!(&a.keys, &b.keys, "keys differ at commit {}", i);
                prop_assert_eq!(&a.incoming, &b.incoming, "edges differ at commit {}", i);
                prop_assert_eq!(&a.stats, &b.stats, "statistics differ at commit {}", i);
                prop_assert_eq!(&a.lint, &b.lint, "lint differs at commit {}", i);
                prop_assert_eq!(a, b, "snapshots differ at commit {}", i);
                let (fm, im) = (
                    fresh.manifest.as_ref().unwrap(),
                    incremental.manifest.as_ref().unwrap(),
                );
                let order = |m: &Manifest| -> Vec<Order> {
                    m.docs
                        .iter()
                        .map(|d| (d.path.clone(), d.atom_count, d.stats.clone()))
                        .collect()
                };
                prop_assert_eq!(order(fm), order(im), "global order differs at commit {}", i);
                // A merge of the incremental snapshot writes the fresh build's base.
                let merged = kiwi_engine::merge(im, &incremental.blocks).unwrap();
                prop_assert_eq!(
                    merged.segment.map(|(id, _)| id),
                    fm.segments.first().map(|s| s.id),
                    "the merged base differs at commit {}",
                    i
                );
            }
            (Err(a), Err(b)) => prop_assert_eq!(failure(&a), failure(&b), "failures differ at commit {}", i),
            (Ok(_), Err(b)) => {
                prop_assert!(false, "only the incremental build failed at commit {}: {}", i, b)
            }
            (Err(a), Ok(_)) => prop_assert!(false, "only the fresh build failed at commit {}: {}", i, a),
        }
    }
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: std::env::var("PROPTEST_CASES").ok().and_then(|c| c.parse().ok()).unwrap_or(64),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn incremental_builds_equal_fresh_builds(
        sequence in commits(),
        max_deltas in 1u32..4,
        max_dead_permille in prop::sample::select(vec![200u32, 500, 1000]),
    ) {
        run(&sequence, MergePolicy { max_deltas, max_dead_permille })?;
    }
}
