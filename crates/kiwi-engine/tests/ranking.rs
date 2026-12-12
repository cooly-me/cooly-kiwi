//! How `kiwi_search` ranks: one query's clear answer is not buried by what other queries
//! rank low, the order does not depend on the limit, a whole query naming an id or a
//! title leads, a query that is only a glossary alias is still searched, and BM25F
//! saturates a word once over an atom's fields.

#![allow(clippy::unwrap_used)]

mod common;

use common::*;
use kiwi_core::manifest::MergePolicy;
use kiwi_engine::query::Tool;
use kiwi_engine::query::api::*;

fn ids(answer: &str) -> Vec<String> {
    let value: serde_json::Value = serde_json::from_str(answer).unwrap();
    value["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap().to_owned())
        .collect()
}

fn search(queries: &[&str], limit: Option<u32>) -> Tool<'static> {
    Tool::Search(SearchRequest {
        queries: queries.iter().map(|q| (*q).to_owned()).collect(),
        limit,
        budget: Some(32_000),
        ..SearchRequest::default()
    })
}

fn served(repo: &Repo) -> Served {
    let mut store = Store::new(MergePolicy::default());
    store.build(repo, "c0", "2026-06-01").unwrap();
    Served::new(store.manifest.as_ref().unwrap(), &store.blocks, &[])
}

fn open_repo() -> Repo {
    let mut repo = Repo::default();
    repo.set(
        ".kiwi/principals.yaml",
        "principals:\n  - id: reader\n    groups: [staff]\nclients:\n  - id: cli\n",
    );
    repo.set(
        ".kiwi/policy.cedar",
        "permit (principal in Kiwi::Group::\"staff\", action == Kiwi::Action::\"read\", resource);\n",
    );
    repo.set("KIWIOWNERS", "*  label=internal\n");
    repo
}

#[test]
fn the_answer_of_one_query_is_not_buried_by_what_two_queries_rank_low() {
    let mut repo = open_repo();
    // The first query's answer, which the second query does not find.
    repo.set(
        "notes/reconcile.md",
        format!(
            "# Nightly reconciliation\n\nThe ledger is reconciled nightly against the bank.\n\n{}",
            body()
        ),
    );
    // Many notes each query ranks higher than these, and a few both rank low.
    for i in 0..12 {
        repo.set(
            &format!("notes/ledger-{i}.md"),
            format!(
                "# Ledger note {i}\n\nThe ledger ledger keeps entries. Reconciled once.\n\n{}",
                body()
            ),
        );
        repo.set(
            &format!("notes/payout-{i}.md"),
            format!(
                "# Payout note {i}\n\nPayout payout schedules run weekly.\n\n{}",
                body()
            ),
        );
    }
    for i in 0..4 {
        repo.set(
            &format!("notes/both-{i}.md"),
            format!(
                "# Shared note {i}\n\n{}The ledger and a payout are mentioned once each here.\n",
                body().repeat(3)
            ),
        );
    }
    let served = served(&repo);
    let view = served.view("reader", "cli", "stdio");
    let answer = ask(
        &[&served],
        std::slice::from_ref(&view),
        &search(&["ledger reconciled nightly", "payout schedule"], None),
    );
    let ids = ids(&answer);
    let at = ids.iter().position(|id| id == "notes/reconcile").unwrap();
    assert!(at < 3, "{ids:?}");
    assert!(
        ids.iter().take(3).all(|id| !id.starts_with("notes/both-")),
        "{ids:?}"
    );
}

#[test]
fn a_larger_limit_adds_results_after_the_same_order() {
    let repo = acme();
    let served = serve(&repo, "c0");
    let view = served.view("alice", "claude-code", "stdio");
    for queries in [
        &["refund dispute window", "chargeback evidence deadline"][..],
        &[
            "idempotency key retries",
            "payment capture saga",
            "ledger double entry",
        ][..],
        &["seller payout schedule"][..],
    ] {
        let small = ids(&ask(
            &[&served],
            std::slice::from_ref(&view),
            &search(queries, Some(3)),
        ));
        for limit in [10, 30, 50] {
            let large = ids(&ask(
                &[&served],
                std::slice::from_ref(&view),
                &search(queries, Some(limit)),
            ));
            assert_eq!(small[..2], large[..2], "{queries:?} at limit {limit}");
        }
        let ten = ids(&ask(
            &[&served],
            std::slice::from_ref(&view),
            &search(queries, Some(10)),
        ));
        let fifty = ids(&ask(
            &[&served],
            std::slice::from_ref(&view),
            &search(queries, Some(50)),
        ));
        assert_eq!(ten[..5], fifty[..5], "{queries:?}");
    }
}

#[test]
fn a_whole_query_naming_an_id_or_a_title_leads() {
    let repo = acme();
    let served = serve(&repo, "c0");
    let view = served.view("alice", "claude-code", "stdio");
    for (queries, first) in [
        (
            &["ADR-005", "retries of a payment capture"][..],
            "adr/adr-005-idempotency-keys",
        ),
        (&["refund dispute window", "Acme Market vision"][..], "vision"),
    ] {
        let found = ids(&ask(
            &[&served],
            std::slice::from_ref(&view),
            &search(queries, None),
        ));
        assert_eq!(
            found.first().map(String::as_str),
            Some(first),
            "{queries:?}: {found:?}"
        );
    }
}

#[test]
fn a_query_that_is_only_a_glossary_alias_is_still_searched() {
    let repo = acme();
    let served = serve(&repo, "c0");
    let view = served.view("alice", "claude-code", "stdio");
    let found = ids(&ask(
        &[&served],
        std::slice::from_ref(&view),
        &search(&["merchant"], None),
    ));
    assert_eq!(
        found.first().map(String::as_str),
        Some("glossary#seller"),
        "{found:?}"
    );
    assert!(found.len() > 3, "{found:?}");
}

#[test]
fn a_long_section_with_every_word_outranks_a_short_title_with_one() {
    let mut repo = open_repo();
    repo.set(
        "notes/release.md",
        format!(
            "# Release steps\n\n{}Before the cutover, freeze writes and check the replica.\n\n{}",
            body(),
            body()
        ),
    );
    // Each word is common in bodies and in one title only: an idf per field would make
    // that title's word worth more than all three in a body.
    for word in ["Cutover", "Freeze", "Replica"] {
        repo.set(
            &format!("notes/{}.md", word.to_lowercase()),
            format!("# {word} plan\n\nThe plan in short.\n"),
        );
        for i in 0..8 {
            repo.set(
                &format!("notes/{}-{i}.md", word.to_lowercase()),
                format!("# Note {i}\n\nA {word} was mentioned.\n\n{}", body()),
            );
        }
    }
    let served = served(&repo);
    let view = served.view("reader", "cli", "stdio");
    let found = ids(&ask(
        &[&served],
        std::slice::from_ref(&view),
        &search(&["cutover freeze replica"], None),
    ));
    assert_eq!(
        found.first().map(String::as_str),
        Some("notes/release"),
        "{found:?}"
    );
}
