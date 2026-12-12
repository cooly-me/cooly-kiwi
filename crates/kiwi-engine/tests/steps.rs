//! Stepped runs, as an asynchronous host drives them.
//!
//! - A run whose later round is answered by a shard serving a newer snapshot (or whose
//!   memtable changed) is refused as stale, never answered.
//! - Whatever bytes come back as replies, a step never panics: it asks for more, answers,
//!   refuses or fails.
//! - Whatever a caller asks (empty and odd ids, needles, cursors, every budget), a run
//!   ends in a bounded number of steps.

#![allow(clippy::unwrap_used)]

mod common;

use common::*;
use kiwi_engine::query::api::*;
use kiwi_engine::query::{Corpus, QueryConfig, Replay, Reply, Step, Tool, step};
use proptest::prelude::*;

fn corpora<'a>(served: &'a Served, view: &kiwi_engine::query::View) -> Vec<Corpus<'a>> {
    vec![Corpus {
        snapshot: &served.snapshot,
        layout: &served.layout,
        view: view.clone(),
        config: QueryConfig::default(),
        embedder: None,
        reranker: None,
        memtable: served.memtable,
        namespace: None,
        judged_by: None,
    }]
}

/// Answers a round with `served`'s shards.
fn answer(served: &Served, calls: &[kiwi_engine::query::Call]) -> Vec<Reply> {
    calls
        .iter()
        .map(|call| match call.target {
            kiwi_engine::query::Target::Shard { shard, .. } => served.shards[shard]
                .query(&call.op, &call.request)
                .map_err(|e| e.to_string()),
            _ => Err("no port".into()),
        })
        .collect()
}

fn search() -> Tool<'static> {
    Tool::Search(SearchRequest {
        queries: vec!["retries create duplicate charges".into()],
        ..SearchRequest::default()
    })
}

#[test]
fn a_round_answered_by_a_newer_snapshot_is_refused() {
    let repo = acme();
    let old = serve(&repo, "c1");
    let mut changed = repo.clone();
    changed.set("notes/new.md", format!("# New\n\n{}\n", body()));
    let new = serve(&changed, "c2");
    let view = old.view("alice", "claude-code", "stdio");
    let corpora = corpora(&old, &view);
    let tool = search();
    let mut replay = Replay::new();
    let Step::Calls(first) = step(&corpora, &tool, &mut replay) else {
        panic!("a search starts with a round");
    };
    replay.reply(answer(&old, &first)).unwrap();
    let Step::Calls(second) = step(&corpora, &tool, &mut replay) else {
        panic!("a search has a second round");
    };
    // The shards moved on to the newer snapshot between the rounds.
    let replies = answer(&new, &second);
    assert!(
        replies
            .iter()
            .all(|r| r.as_ref().is_err_and(|e| e.starts_with("stale_manifest")))
    );
    replay.reply(replies).unwrap();
    assert!(matches!(step(&corpora, &tool, &mut replay), Step::Stale(_)));
    // The same run on the shards it started on answers.
    let mut replay = Replay::new();
    let answered = loop {
        match step(&corpora, &tool, &mut replay) {
            Step::Calls(calls) => replay.reply(answer(&old, &calls)).unwrap(),
            Step::Done(answer) => break answer,
            other => panic!("{other:?}"),
        }
    };
    assert!(answered.json.contains("\"results\""));
    // A round's replies must number its calls.
    let mut replay = Replay::new();
    let Step::Calls(calls) = step(&corpora, &tool, &mut replay) else {
        panic!("a round");
    };
    assert!(replay.reply(Vec::new()).is_err() || calls.is_empty());
}

#[test]
fn a_memtable_that_changed_between_rounds_is_refused() {
    let repo = acme();
    let served = serve_layered(
        &repo,
        "c1",
        &Layering {
            records: &["vision.md"],
            seed: 3,
            ..Layering::default()
        },
    );
    let view = served.view("alice", "claude-code", "stdio");
    let corpora = corpora(&served, &view);
    let tool = search();
    let mut replay = Replay::new();
    let Step::Calls(first) = step(&corpora, &tool, &mut replay) else {
        panic!("a round");
    };
    replay.reply(answer(&served, &first)).unwrap();
    let Step::Calls(second) = step(&corpora, &tool, &mut replay) else {
        panic!("a second round");
    };
    // An ingest lands between the rounds.
    let moved = serve_layered(
        &repo,
        "c1",
        &Layering {
            records: &["vision.md"],
            deleted: &["glossary.md"],
            seed: 3,
            ..Layering::default()
        },
    );
    let replies = answer(&moved, &second);
    let stale = replies
        .iter()
        .any(|r| r.as_ref().is_err_and(|e| e.starts_with("stale_manifest")));
    assert!(stale, "the memtable's shard refuses the old state");
    replay.reply(replies).unwrap();
    assert!(matches!(step(&corpora, &tool, &mut replay), Step::Stale(_)));
}

/// A reply as an adversarial host might give it.
#[derive(Debug, Clone)]
enum Fake {
    /// The shard's real answer.
    Real,
    /// The real answer cut short.
    Cut(usize),
    /// Arbitrary bytes.
    Bytes(Vec<u8>),
    /// Valid JSON of another shape.
    Json(String),
    /// A failure.
    Error,
}

fn fake() -> impl Strategy<Value = Fake> {
    prop_oneof![
        4 => Just(Fake::Real),
        1 => (0usize..400).prop_map(Fake::Cut),
        1 => prop::collection::vec(any::<u8>(), 0..64).prop_map(Fake::Bytes),
        1 => prop::sample::select(vec![
            "{}".to_owned(),
            "[]".to_owned(),
            r#"{"keys":[]}"#.to_owned(),
            r#"{"keys":[{"holders":[],"hidden":0,"hidden_id":false}],"any_candidate":true}"#.to_owned(),
            r#"{"df":[],"dense":[[[1,99999]]],"dense_capped":false}"#.to_owned(),
            r#"{"lexical":[[[4000000000,1.0]]],"dense":[[]],"listing":[999999],"status":{}}"#.to_owned(),
            r#"{"atoms":[{"ord":0,"visible":true,"parent":7,"anchor":"x"}],"docs":[]}"#.to_owned(),
            r#"{"total":5,"hidden":0,"nodes":[],"more":[0,1]}"#.to_owned(),
            r#"{"matches":[],"scanned":[],"frontier":[0,0]}"#.to_owned(),
            r#"{"version":"x","excluded":[99999],"docs":[{"path":"z","ord":0,"atoms":4000000000}],"stats":[]}"#.to_owned(),
        ]).prop_map(Fake::Json),
        1 => Just(Fake::Error),
    ]
}

fn tools() -> Vec<Tool<'static>> {
    vec![
        search(),
        Tool::Search(SearchRequest {
            literal: Some("idempotency".into()),
            budget: Some(60),
            ..SearchRequest::default()
        }),
        Tool::Map(MapRequest::default()),
        Tool::Read(ReadRequest {
            ids: vec!["ADR-005".into(), "glossary".into()],
            budget: Some(80),
            ..ReadRequest::default()
        }),
        Tool::Trace(TraceRequest {
            id: "ADR-005".into(),
            ..TraceRequest::default()
        }),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: std::env::var("PROPTEST_CASES").ok().and_then(|c| c.parse().ok()).map_or(64, |c: u32| c / 4).max(16),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn arbitrary_replies_never_panic(tool in 0usize..5, fakes in prop::collection::vec(fake(), 1..400)) {
        thread_local! {
            static SERVED: Served = serve_layered(&acme(), "c1", &Layering {
                records: &["vision.md"],
                seed: 5,
                ..Layering::default()
            });
        }
        SERVED.with(|served| {
            let view = served.view("alice", "claude-code", "stdio");
            let corpora = corpora(served, &view);
            let tool = &tools()[tool];
            let mut replay = Replay::new();
            let mut fakes = fakes.into_iter().cycle();
            for _ in 0..64 {
                match step(&corpora, tool, &mut replay) {
                    Step::Calls(calls) => {
                        let real = answer(served, &calls);
                        let replies = real
                            .into_iter()
                            .map(|reply| match fakes.next().unwrap_or(Fake::Real) {
                                Fake::Real => reply,
                                Fake::Cut(at) => reply.map(|b| b[..at.min(b.len())].to_vec()),
                                Fake::Bytes(bytes) => Ok(bytes),
                                Fake::Json(text) => Ok(text.into_bytes()),
                                Fake::Error => Err("down".into()),
                            })
                            .collect();
                        replay.reply(replies).unwrap();
                    }
                    _ => break,
                }
            }
        });
    }
}

/// The example corpus with a note whose every line is longer than the least budget.
fn long_lines() -> Repo {
    let mut repo = acme();
    let mut text = String::from("# Rollout\n");
    for i in 0..4 {
        text.push_str(&format!(
            "\n## Step {i}\n\n{}\n",
            format!("Step {i} of the rollout retries the zirconium check. ").repeat(12)
        ));
    }
    repo.set("runbooks/rollout.md", text);
    repo
}

/// Request text a caller may send: real ids and needles, empty and odd strings, cursors.
fn text() -> impl Strategy<Value = String> {
    prop_oneof![
        prop::sample::select(vec![
            String::new(),
            "ADR-005".to_owned(),
            "glossary".to_owned(),
            "adr/".to_owned(),
            "adr/adr-005-idempotency-keys".to_owned(),
            "idempotency".to_owned(),
            "rollout".to_owned(),
            "zirconium".to_owned(),
            "a".to_owned(),
            ":".to_owned(),
            "x:4294967295".to_owned(),
            "adr/adr-005-idempotency-keys:1".to_owned(),
            "\u{0}".to_owned(),
            "#".to_owned(),
        ]),
        "[ -~]{0,24}",
    ]
}

/// A request of each tool, with arbitrary fields within the tools' bounds.
fn request() -> impl Strategy<Value = Tool<'static>> {
    let budget = prop::option::of(prop::sample::select(vec![50u32, 51, 60, 200, 4_000, 32_000]));
    prop_oneof![
        (
            prop::collection::vec(text(), 0..4),
            budget.clone(),
            prop::option::of(1u32..60)
        )
            .prop_map(|(queries, budget, limit)| Tool::Search(SearchRequest {
                queries,
                budget,
                limit,
                ..SearchRequest::default()
            })),
        (text(), budget.clone(), any::<bool>(), prop::option::of(text())).prop_map(
            |(needle, budget, ignore_case, after)| Tool::Search(SearchRequest {
                literal: Some(needle),
                budget,
                ignore_case,
                after,
                ..SearchRequest::default()
            })
        ),
        (prop::option::of(text()), prop::option::of(0u8..6), budget.clone())
            .prop_map(|(scope, depth, budget)| Tool::Map(MapRequest { scope, depth, budget })),
        (
            prop::collection::vec(text(), 0..4),
            budget,
            prop::option::of(text())
        )
            .prop_map(|(ids, budget, after)| Tool::Read(ReadRequest {
                ids,
                budget,
                after,
                ..ReadRequest::default()
            })),
        (text(), prop::option::of(0u8..8)).prop_map(|(id, depth)| Tool::Trace(TraceRequest {
            id,
            relation: Some("any".into()),
            depth,
            ..TraceRequest::default()
        })),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: std::env::var("PROPTEST_CASES").ok().and_then(|c| c.parse().ok()).map_or(64, |c: u32| c / 4).max(16),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    /// Whatever a caller asks, a run ends with an answer or a refusal, in a bounded number
    /// of steps, and no step spins.
    #[test]
    fn arbitrary_requests_always_end(tool in request()) {
        thread_local! {
            // The example corpus, with lines longer than the least budget.
            static SERVED: Served = serve_layered(&long_lines(), "c1", &Layering {
                records: &["vision.md"],
                seed: 7,
                ..Layering::default()
            });
        }
        SERVED.with(|served| {
            let view = served.view("alice", "claude-code", "stdio");
            let corpora = corpora(served, &view);
            let mut replay = Replay::new();
            let mut ended = false;
            for _ in 0..256 {
                match step(&corpora, &tool, &mut replay) {
                    Step::Calls(calls) => replay.reply(answer(served, &calls)).unwrap(),
                    // With the shards' real replies, a run never fails: it answers or
                    // refuses the request.
                    Step::Failed(error) => {
                        prop_assert!(false, "{tool:?} failed: {error}");
                    }
                    _ => {
                        ended = true;
                        break;
                    }
                }
            }
            prop_assert!(ended, "{tool:?} did not end");
            Ok(())
        })?;
    }
}
