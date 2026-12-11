//! What calls cost on a shard and in a run: each bound the engine keeps, held on a
//! corpus large enough to break it.
//!
//! - Exact-key lookups read only the holders of the kinds each key needs.
//! - Phase 1 reads only the postings partitions of the caller's classes.
//! - A paragraph is found by its hash, not by scanning bodies.
//! - A map's shard replies stay within their chunk; federated levels share rounds.
//! - A literal page does bounded work and ends with a cursor.
//! - A trace asks round 2 only for nodes that expand.
//! - The dense cap counts what the view and filters let through, per shard, and a
//!   capped shard degrades only its own corpus.

#![allow(clippy::unwrap_used)]

mod common;

use std::cell::RefCell;

use common::*;
use kiwi_core::model::key_kind;
use kiwi_engine::query::api::*;
use kiwi_engine::query::{Call, Cluster, Corpus, LocalCluster, QueryConfig, Reply, Stop, Tool};

const PRINCIPALS: &str =
    "principals:\n  - id: alice\n    groups: [staff]\n  - id: bob\n    groups: []\nclients:\n  - id: cli\n";
const POLICY: &str = "permit (principal in Kiwi::Group::\"staff\", action == Kiwi::Action::\"read\", resource);\npermit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" };\npermit (principal, action == Kiwi::Action::\"read\", resource) when { resource.label == \"public\" };\n";

/// Documents in `secret/`, and sections in each.
const SECRET_DOCS: usize = 80;
const SECTIONS: usize = 110;

/// A corpus of many internal sections all saying `ledger` and headed `Overview`, a few
/// public notes, and a hub thirty public notes depend on.
fn big(namespace: &str) -> Repo {
    let mut repo = Repo::default();
    repo.set(".kiwi/principals.yaml", PRINCIPALS);
    repo.set("KIWIOWNERS", "*  label=public\nsecret/  label=internal\n");
    repo.set(
        ".kiwi/kiwi.toml",
        format!("[corpus]\nnamespace = \"{namespace}\"\n[atoms]\nmin_tokens = 1\nmax_tokens = 200\n"),
    );
    repo.set(".kiwi/policy.cedar", POLICY);
    for i in 0..SECRET_DOCS {
        let mut text = format!("# Secret {i}\n\n## Overview\n\nThe ledger of desk {i}.\n");
        for j in 0..SECTIONS {
            text.push_str(&format!(
                "\n## Part {j}\n\nThe ledger entry {j} of desk {i} records a transfer between accounts.\n"
            ));
        }
        repo.set(&format!("secret/s{i:03}.md"), text);
    }
    for i in 0..3 {
        repo.set(
            &format!("public/p{i}.md"),
            format!("# Public {i}\n\nThe ledger in public note {i}.\n"),
        );
    }
    repo.set(
        "hub.md",
        "---\nid: HUB-1\n---\n# Hub\n\nThe hub every note depends on.\n",
    );
    for i in 0..30 {
        repo.set(
            &format!("public/l{i:02}.md"),
            format!("---\nid: L-{i}\ndepends_on: [HUB-1]\n---\n# Link {i}\n\nA note on the hub.\n"),
        );
    }
    repo
}

fn big_served(seed: u64) -> Served {
    serve_layered(
        &big(if seed == 1 { "big" } else { "other" }),
        "c1",
        &Layering {
            seed,
            ..Layering::default()
        },
    )
}

/// Runs one shard operation on every shard and returns the replies with the bytes each
/// requested.
fn on_shards(served: &Served, op: &str, request: &serde_json::Value) -> Vec<(serde_json::Value, u64)> {
    let envelope = serde_json::json!({
        "manifest": served.snapshot.id.to_hex(),
        "request": request,
    });
    let bytes = serde_json::to_vec(&envelope).unwrap();
    served
        .shards
        .iter()
        .map(|shard| {
            let before = shard.bytes_requested();
            let reply = shard.query(op, &bytes).unwrap();
            (
                serde_json::from_slice(&reply).unwrap(),
                shard.bytes_requested() - before,
            )
        })
        .collect()
}

/// A cluster that keeps every call and reply of a run.
struct Recording<'s> {
    inner: LocalCluster<'s>,
    calls: RefCell<Vec<(usize, String, serde_json::Value, usize)>>,
    /// The corpus of each call, in the order of `calls`.
    corpora: RefCell<Vec<usize>>,
    round: usize,
}

impl<'s> Recording<'s> {
    fn new(served: &[&'s Served]) -> Self {
        Self {
            inner: LocalCluster::new(served.iter().map(|s| s.shards.iter().collect()).collect()),
            calls: RefCell::default(),
            corpora: RefCell::default(),
            round: 0,
        }
    }

    /// The requests of op `op`, by round.
    fn requests(&self, op: &str) -> Vec<(usize, serde_json::Value)> {
        self.calls
            .borrow()
            .iter()
            .filter(|(_, o, _, _)| o == op)
            .map(|(round, _, request, _)| (*round, request.clone()))
            .collect()
    }
}

impl Cluster for Recording<'_> {
    fn round(&mut self, calls: Vec<Call>) -> Result<Vec<Reply>, Stop> {
        let round = self.round;
        self.round += 1;
        self.corpora
            .borrow_mut()
            .extend(calls.iter().map(|c| match c.target {
                kiwi_engine::query::Target::Shard { corpus, .. }
                | kiwi_engine::query::Target::Embed { corpus } => corpus,
                _ => usize::MAX,
            }));
        let ops: Vec<(String, serde_json::Value)> = calls
            .iter()
            .map(|c| {
                let envelope: serde_json::Value = serde_json::from_slice(&c.request).unwrap_or_default();
                (c.op.clone(), envelope.get("request").cloned().unwrap_or(envelope))
            })
            .collect();
        let replies = self.inner.round(calls)?;
        for ((op, request), reply) in ops.into_iter().zip(&replies) {
            let size = reply.as_ref().map_or(0, Vec::len);
            self.calls.borrow_mut().push((round, op, request, size));
        }
        Ok(replies)
    }
}

fn corpus<'a>(served: &'a Served, view: &kiwi_engine::query::View) -> Corpus<'a> {
    Corpus {
        snapshot: &served.snapshot,
        layout: &served.layout,
        view: view.clone(),
        config: QueryConfig::default(),
        embedder: None,
        reranker: None,
        memtable: served.memtable,
        namespace: None,
        judged_by: None,
    }
}

#[test]
fn exact_key_lookups_read_only_the_kinds_each_key_needs() {
    let served = big_served(1);
    let view = served.view("alice", "cli", "stdio").to_hex();
    let key = kiwi_core::text::key("Overview");
    let ask = |kinds: Vec<u8>| {
        on_shards(
            &served,
            "lookup",
            &serde_json::json!({ "view": view, "keys": [key], "kinds": kinds }),
        )
    };
    let all = ask(Vec::new());
    eprintln!(
        "DEBUG atoms {} key {key} {:?}",
        served.snapshot.ords.total(),
        all.iter()
            .map(|(r, b)| (r.to_string().chars().take(400).collect::<String>(), *b))
            .collect::<Vec<_>>()
    );
    let holders = |replies: &[(serde_json::Value, u64)]| -> usize {
        replies
            .iter()
            .map(|(r, _)| r["keys"][0]["holders"].as_array().map_or(0, Vec::len))
            .sum()
    };
    assert!(
        holders(&all) >= SECRET_DOCS,
        "every `Overview` heading holds the key"
    );
    let narrow = ask(vec![key_kind::IDS | key_kind::TERM]);
    assert_eq!(holders(&narrow), 0, "no id or term is `overview`");
    let cost = |replies: &[(serde_json::Value, u64)]| replies.iter().map(|(_, b)| b).sum::<u64>();
    assert!(
        cost(&narrow) * 4 < cost(&all),
        "{} vs {}",
        cost(&narrow),
        cost(&all)
    );
}

#[test]
fn phase_one_reads_only_the_postings_partitions_of_the_view() {
    let served = big_served(1);
    let terms: Vec<String> = kiwi_index::Analyzer::new()
        .query_terms("ledger")
        .into_iter()
        .map(|t| t.term)
        .collect();
    let stats = |principal: &str| {
        let view = served.view(principal, "cli", "stdio").to_hex();
        let replies = on_shards(
            &served,
            "stats",
            &serde_json::json!({ "view": view, "terms": terms }),
        );
        let df: u64 = replies
            .iter()
            .map(|(r, _)| {
                r["df"][0]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_u64().unwrap())
                    .sum::<u64>()
            })
            .sum();
        (df, replies.iter().map(|(_, b)| b).sum::<u64>())
    };
    let (alice_df, alice_bytes) = stats("alice");
    let (bob_df, bob_bytes) = stats("bob");
    assert!(alice_df as usize > SECRET_DOCS * SECTIONS);
    assert!(bob_df > 0 && bob_df < 10);
    // Every posting takes at least two bytes (an ordinal step and a frequency); live
    // frequencies come from the partition directory without them.
    assert!(
        alice_bytes < alice_df,
        "alice's frequencies read {alice_bytes} bytes"
    );
    assert!(bob_bytes < alice_df, "bob's frequencies read {bob_bytes} bytes");
    // Phase 2 reads only the partitions of the caller's classes.
    let search = |principal: &str| {
        let view = served.view(principal, "cli", "stdio").to_hex();
        let request = serde_json::json!({
            "view": view,
            "lexical": [{ "terms": [[terms[0], 1.0]], "limit": 10 }],
            "stats": { "atoms": 10000, "lengths": [10000, 10000, 10000, 10000], "df": { (terms[0].clone()): [alice_df, 0, 0, alice_df] } },
        });
        on_shards(&served, "search", &request)
            .iter()
            .map(|(_, b)| b)
            .sum::<u64>()
    };
    let (alice_search, bob_search) = (search("alice"), search("bob"));
    assert!(
        bob_search * 3 < alice_search,
        "bob's scoring read {bob_search} bytes, alice's {alice_search}"
    );
}

#[test]
fn a_paragraph_is_found_by_its_hash() {
    let served = big_served(1);
    let view = served.view("alice", "cli", "stdio").to_hex();
    let hash =
        kiwi_index::paragraph_hashes("The ledger entry 7 of desk 41 records a transfer between accounts.")[0];
    let missing = [0u8; 16];
    let replies = on_shards(
        &served,
        "paragraphs",
        &serde_json::json!({
            "view": view,
            "hashes": [kiwi_core::ids::hex(&hash), kiwi_core::ids::hex(&missing)],
        }),
    );
    let held: Vec<bool> = (0..2)
        .map(|i| {
            replies
                .iter()
                .any(|(r, _)| r["held"][i][0] == serde_json::Value::Bool(true))
        })
        .collect();
    assert_eq!(held, [true, false]);
    let bytes: u64 = replies.iter().map(|(_, b)| b).sum();
    assert!(bytes < 64 * 1024, "the lookup read {bytes} bytes");
}

#[test]
fn map_replies_stay_within_their_chunk_and_federated_levels_share_rounds() {
    let (a, b) = (big_served(1), big_served(2));
    let view = a.view("alice", "cli", "stdio");
    let map = Tool::Map(MapRequest {
        depth: Some(2),
        budget: Some(4000),
        ..MapRequest::default()
    });
    let mut one = Recording::new(&[&a]);
    kiwi_engine::query::run(&[corpus(&a, &view)], &map, &mut one).unwrap();
    let mut nodes = 0;
    for (_, op, _, size) in one.calls.borrow().iter() {
        if op == "map" {
            assert!(*size < 128 * 1024, "a map reply of {size} bytes");
        }
    }
    for (_, request) in one.requests("map") {
        nodes += 1;
        assert!(request["limit"].as_u64().unwrap() <= 512, "{request}");
    }
    assert!(nodes > 0);
    // A small budget stops reading a level soon after it fills.
    let small = Tool::Map(MapRequest {
        depth: Some(2),
        budget: Some(1500),
        ..MapRequest::default()
    });
    let mut few = Recording::new(&[&a]);
    kiwi_engine::query::run(&[corpus(&a, &view)], &small, &mut few).unwrap();
    assert!(few.round <= 5, "{} rounds", few.round);
    // Federated, the corpora's levels are asked in the same rounds.
    let mut two = Recording::new(&[&a, &b]);
    let view_b = b.view("alice", "cli", "stdio");
    kiwi_engine::query::run(&[corpus(&a, &view), corpus(&b, &view_b)], &map, &mut two).unwrap();
    let rounds = |corpus: Option<usize>| -> std::collections::BTreeSet<usize> {
        two.calls
            .borrow()
            .iter()
            .zip(two.corpora.borrow().iter())
            .filter(|((_, op, _, _), c)| op == "map" && corpus.is_none_or(|x| x == **c))
            .map(|((round, _, _, _), _)| *round)
            .collect()
    };
    let (both, first, second) = (rounds(None), rounds(Some(0)), rounds(Some(1)));
    assert!(!first.is_empty() && !second.is_empty());
    assert_eq!(both.len(), first.len().max(second.len()), "{first:?} {second:?}");
}

#[test]
fn a_short_literal_does_bounded_work_and_ends_with_a_cursor() {
    let served = big_served(1);
    let view = served.view("alice", "cli", "stdio");
    let before: u64 = served.shards.iter().map(|s| s.bytes_requested()).sum();
    let answer = ask(
        &[&served],
        std::slice::from_ref(&view),
        &Tool::Search(SearchRequest {
            literal: Some("qz".into()),
            ..SearchRequest::default()
        }),
    );
    let after: u64 = served.shards.iter().map(|s| s.bytes_requested()).sum();
    let value: serde_json::Value = serde_json::from_str(&answer).unwrap();
    assert!(value["matches"].as_array().unwrap().is_empty());
    // No needle of fewer than three letters narrows by trigrams: the page stops at its
    // work bound, short of the corpus's end, with a cursor.
    assert!(
        value.get("next").is_some(),
        "the page ends with a cursor: {answer}"
    );
    assert!(after - before < 4 << 20, "the page read {} bytes", after - before);
}

#[test]
fn a_trace_asks_round_two_only_for_nodes_that_expand() {
    let served = big_served(1);
    let view = served.view("alice", "cli", "stdio");
    let mut cluster = Recording::new(&[&served]);
    let answer = kiwi_engine::query::run(
        &[corpus(&served, &view)],
        &Tool::Trace(TraceRequest {
            id: "HUB-1".into(),
            depth: Some(1),
            relation: Some("any".into()),
            ..TraceRequest::default()
        }),
        &mut cluster,
    )
    .unwrap();
    assert_eq!(answer.json.matches("\"L-").count(), 30, "{}", answer.json);
    // Only the hub expands: the thirty notes at the last hop are never looked through.
    let asked: usize = cluster
        .requests("incoming")
        .iter()
        .map(|(_, r)| r["keys"].as_array().map_or(0, Vec::len))
        .sum::<usize>()
        / served.shards.len().max(1);
    assert!(asked <= 4, "{asked} keys asked for edges in");
}

fn dense_search(path: Option<&str>) -> Tool<'static> {
    Tool::Search(SearchRequest {
        queries: vec!["The ledger entry 7 of desk 41 records a transfer between accounts.".into()],
        filters: Filters {
            path: path.map(str::to_owned),
            ..Filters::default()
        },
        ..SearchRequest::default()
    })
}

#[test]
fn the_dense_cap_counts_what_passes_and_degrades_only_its_shard_and_corpus() {
    let mut a = big_served(1);
    assert!(a.shards.len() >= 2);
    let b = big_served(2);
    let held = |served: &Served, shard: usize| served.layout.shards[shard].len();
    assert!(held(&a, 0) > 0 && held(&a, 1) > 0);
    // Shard 1 may scan four vectors.
    a.shards[1].set_dense_cap(4);
    let view = a.view("alice", "cli", "stdio");
    let answer = ask(&[&a], std::slice::from_ref(&view), &dense_search(None));
    assert!(answer.contains("degraded"), "{answer}");
    assert!(
        answer.contains("\"vec\""),
        "the other shard's candidates still count: {answer}"
    );
    // Behind a filter only three public notes pass: under the cap, nothing degrades.
    let answer = ask(
        &[&a],
        std::slice::from_ref(&view),
        &dense_search(Some("public/p")),
    );
    assert!(!answer.contains("degraded"), "{answer}");
    // Federated, only the capped corpus is audited degraded.
    let embedder = |s: &Served| {
        let e = s.snapshot.manifest.embedder.as_ref().unwrap();
        kiwi_engine::query::embedder_view(
            &s.snapshot.manifest,
            &kiwi_engine::EmbedderSpec {
                name: e.name.clone(),
                model: e.model.clone(),
                dims: e.dims,
                network: e.network,
            },
        )
        .unwrap()
    };
    let view_b = b.view("alice", "cli", "stdio");
    let corpora = [
        Corpus {
            embedder: Some(embedder(&a)),
            ..corpus(&a, &view)
        },
        Corpus {
            embedder: Some(embedder(&b)),
            ..corpus(&b, &view_b)
        },
    ];
    let embed = |texts: &[String]| -> Result<Vec<Vec<f32>>, String> {
        Ok(texts
            .iter()
            .map(|t| kiwi_engine::query::embed::hash_embed(t))
            .collect())
    };
    let mut cluster = LocalCluster::new(vec![a.shards.iter().collect(), b.shards.iter().collect()]);
    cluster.embed = Some(&embed);
    let answer = kiwi_engine::query::run(&corpora, &dense_search(None), &mut cluster).unwrap();
    let degraded: Vec<bool> = answer.audit.iter().map(|p| p.degraded).collect();
    assert_eq!(degraded, [true, false]);
}

#[test]
fn a_named_namespace_qualifies_a_corpus_sharing_its_governance() {
    // Two snapshots of one governance (the same `[corpus] namespace`), as a server
    // federating a record corpus with its repository serves them: each is named.
    let a = big_served(1);
    let b = serve_layered(&big("big"), "c2", &Layering::default());
    let view_a = a.view("alice", "cli", "stdio");
    let view_b = b.view("alice", "cli", "stdio");
    let corpora = [
        corpus(&a, &view_a),
        Corpus {
            namespace: Some("tickets".into()),
            ..corpus(&b, &view_b)
        },
    ];
    let tool = Tool::Search(SearchRequest {
        queries: vec!["ledger".into()],
        ..SearchRequest::default()
    });
    let mut cluster = LocalCluster::new(vec![a.shards.iter().collect(), b.shards.iter().collect()]);
    let answer = kiwi_engine::query::run(&corpora, &tool, &mut cluster).unwrap();
    let namespaces: Vec<&str> = answer.audit.iter().map(|p| p.namespace.as_str()).collect();
    assert_eq!(namespaces, ["big", "tickets"]);
    assert!(answer.json.contains("\"tickets:"), "{}", answer.json);
    assert!(answer.json.contains("\"big:"), "{}", answer.json);
}

#[test]
fn a_match_larger_than_the_budget_ends_its_page() {
    // Each section is one long line holding the needle: a match alone passes the least
    // budget, so every page holds one match and ends with a cursor to the next.
    let mut repo = Repo::default();
    repo.set(".kiwi/principals.yaml", PRINCIPALS);
    repo.set("KIWIOWNERS", "*  label=public\n");
    repo.set(".kiwi/policy.cedar", POLICY);
    let mut text = String::from("# Long\n");
    for i in 0..3 {
        text.push_str(&format!(
            "\n## Part {i}\n\n{}\n",
            format!("Step {i} of the long procedure explains the rollout. ").repeat(12)
        ));
    }
    repo.set("long.md", text);
    let served = serve_layered(&repo, "c1", &Layering::default());
    let view = served.view("alice", "cli", "stdio");
    let page = |after: Option<String>| -> serde_json::Value {
        let answer = ask(
            &[&served],
            std::slice::from_ref(&view),
            &Tool::Search(SearchRequest {
                literal: Some("Step".into()),
                budget: Some(50),
                after,
                ..SearchRequest::default()
            }),
        );
        serde_json::from_str(&answer).unwrap()
    };
    let mut after = None;
    let mut lines = Vec::new();
    for _ in 0..4 {
        let value = page(after.clone());
        for found in value["matches"].as_array().unwrap() {
            lines.push(found["id"].as_str().unwrap().to_owned());
        }
        after = value["next"]["after"].as_str().map(str::to_owned);
        if after.is_none() {
            break;
        }
    }
    assert_eq!(lines, ["long#part-0", "long#part-1", "long#part-2"]);
}
