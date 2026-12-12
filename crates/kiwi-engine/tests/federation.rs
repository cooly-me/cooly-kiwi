//! The federation leak suite: two corpora answered in one call.
//!
//! For each principal of `bench/principals.yaml`, both corpora are built again without
//! every atom the principal may not read, and every federated answer (searches across
//! both, qualified and bare ids, maps of every corpus and of one, literals across
//! corpora, reads that continue, traces) must be byte-identical to the answer on the
//! full corpora. A corpus the principal can read nothing of then contributes nothing:
//! not its namespace, not its snapshot, not a count. No answer holds a word of a
//! section the principal may not read.

#![allow(clippy::unwrap_used)]

mod common;

use common::*;
use kiwi_engine::query::Tool;
use kiwi_engine::query::api::*;
use kiwi_policy::Identity;
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    principal: String,
    client: String,
    #[serde(default = "stdio")]
    channel: String,
}

fn stdio() -> String {
    "stdio".into()
}

#[derive(Deserialize)]
struct Principals {
    principals: Vec<Case>,
}

fn principals() -> Principals {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../bench/principals.yaml");
    serde_yaml_ng::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// A second corpus with the example corpus's policy and principals: an id that clashes
/// with one of `acme`, a confidential document and an internal one.
fn beta() -> Repo {
    let acme = acme();
    let mut repo = Repo::default();
    for file in [".kiwi/policy.cedar", ".kiwi/principals.yaml"] {
        repo.set(file, acme.files[file].clone());
    }
    repo.set(".kiwi/kiwi.toml", "[corpus]\nnamespace = \"beta\"\n");
    repo.set(
        "KIWIOWNERS",
        "*  label=internal\nsecret/  label=confidential groups=finance\n",
    );
    let text =
        "Retries of a payout reuse the idempotency key of the first attempt, so the ledger books it once. ";
    repo.set(
        "notes/ledger.md",
        format!(
            "---\nid: ADR-005\nsummary: How the ledger books retries.\nsupersedes: [OPEN-1]\n---\n# Ledger retries\n\n{}\n\n## Saga\n\n{}\n",
            text.repeat(3),
            text.repeat(2)
        ),
    );
    repo.set(
        "secret/plan.md",
        format!(
            "---\nid: BETA-SECRET\nsummary: The Wolfsbane plan.\n---\n# Wolfsbane plan\n\n{}\n\n## Idempotency key budget\n\n{}\n",
            "Wolfsbane idempotency key budget appears here. ".repeat(8),
            "Wolfsbane checkout retry appears here. ".repeat(8)
        ),
    );
    repo.set(
        "open/intro.md",
        format!(
            "---\nid: OPEN-1\nstatus: deprecated\nsummary: An introduction.\n---\n# Introduction\n\n{}\n",
            "The beta corpus introduces the ledger and its idempotency rules to everyone. ".repeat(4)
        ),
    );
    repo
}

fn answers(served: &[&Served], views: &[kiwi_engine::query::View], tools: &[Tool<'static>]) -> Vec<String> {
    let mut out = Vec::new();
    for tool in tools {
        let answer = ask(served, views, tool);
        let value: serde_json::Value = serde_json::from_str(&answer).unwrap_or_default();
        out.push(answer);
        if let Some(next) = value.pointer("/more/next") {
            let next: ReadRequest = serde_json::from_value(next.clone()).unwrap();
            out.push(ask(served, views, &Tool::Read(next)));
        }
        if let Some(next) = value.get("next") {
            let next: SearchRequest = serde_json::from_value(next.clone()).unwrap();
            out.push(ask(served, views, &Tool::Search(next)));
        }
    }
    out
}

fn tools() -> Vec<Tool<'static>> {
    let searches: Vec<Vec<String>> = [
        vec!["idempotency key", "ledger retries"],
        vec!["ADR-005"],
        vec!["Wolfsbane plan"],
        vec!["checkout saga compensation", "payout ledger"],
        vec!["beta:ADR-005 retries"],
    ]
    .iter()
    .map(|q| q.iter().map(|s| (*s).to_owned()).collect())
    .collect();
    let ids: Vec<String> = [
        "ADR-005",
        "acme:ADR-005",
        "beta:ADR-005",
        "BETA-SECRET",
        "beta:BETA-SECRET",
        "beta:OPEN-1",
        "acme:product/checkout/prd",
        "vision",
    ]
    .map(str::to_owned)
    .to_vec();
    let mut tools = battery(&searches, &ids, &["idempotency", "Wolfsbane", "Retries of"]);
    for scope in ["beta:", "beta", "acme:product/", "beta:secret/"] {
        tools.push(Tool::Map(MapRequest {
            scope: Some(scope.into()),
            ..MapRequest::default()
        }));
    }
    tools.push(Tool::Search(SearchRequest {
        queries: vec!["idempotency".into()],
        filters: Filters {
            namespace: vec!["beta".into()],
            ..Filters::default()
        },
        ..SearchRequest::default()
    }));
    tools
}

#[test]
fn hidden_content_changes_no_federated_answer() {
    let (acme_repo, beta_repo) = (acme(), beta());
    let (a, b) = (serve(&acme_repo, "c1"), serve(&beta_repo, "c2"));
    let tools = tools();
    for case in principals().principals {
        let identity = Identity::new(&case.principal, &case.client, &case.channel);
        let views = [
            a.view(&case.principal, &case.client, &case.channel),
            b.view(&case.principal, &case.client, &case.channel),
        ];
        let got = answers(&[&a, &b], &views, &tools);
        let (ta, tb) = (
            serve_stripped(&acme_repo, "c1", &identity),
            serve_stripped(&beta_repo, "c2", &identity),
        );
        let twin_views = [
            ta.view(&case.principal, &case.client, &case.channel),
            tb.view(&case.principal, &case.client, &case.channel),
        ];
        let expected = answers(&[&ta, &tb], &twin_views, &tools);
        for (i, (x, y)) in got.iter().zip(&expected).enumerate() {
            assert_eq!(x, y, "{} ({}) answer {i}", case.principal, case.client);
        }
        let reads_finance = case.principal == "fiona" || case.principal == "erin";
        let reaches = case.client == "claude-code" || case.client == "cursor";
        let got: Vec<String> = got.iter().map(|a| said(a)).collect();
        if !(reads_finance && reaches) {
            for answer in &got {
                assert!(
                    !answer.contains("Wolfsbane plan\""),
                    "{}: {answer}",
                    case.principal
                );
                assert!(!answer.contains("appears here"), "{}: {answer}", case.principal);
            }
        }
        if case.principal == "carl" {
            // A refusal echoes the id asked for; everything else says nothing of beta.
            for answer in got.iter().filter(|a| !a.starts_with("invalid")) {
                assert!(
                    !answer.contains("\"beta\""),
                    "carl sees nothing of beta: {answer}"
                );
                assert!(!answer.contains("beta:"), "carl sees nothing of beta: {answer}");
            }
        }
    }
}

#[test]
fn bare_ids_resolve_in_the_one_corpus_that_shows_them() {
    let (a, b) = (serve(&acme(), "c1"), serve(&beta(), "c2"));
    let views = [
        a.view("alice", "claude-code", "stdio"),
        b.view("alice", "claude-code", "stdio"),
    ];
    let read = |id: &str| {
        ask(
            &[&a, &b],
            &views,
            &Tool::Read(ReadRequest {
                ids: vec![id.into()],
                level: Some(Level::L0),
                ..ReadRequest::default()
            }),
        )
    };
    assert!(read("ADR-005").starts_with("invalid: `ADR-005` exists in several namespaces (acme, beta)"));
    assert!(read("beta:ADR-005").contains("\"id\":\"beta:notes/ledger\""));
    assert!(read("vision").contains("\"cite\":\"kiwi://atom/acme%3Avision@c1\""));
    let map = ask(&[&a, &b], &views, &Tool::Map(MapRequest::default()));
    assert!(
        map.contains("\"id\":\"acme:\"") && map.contains("\"id\":\"beta:\""),
        "{map}"
    );
    assert!(
        map.contains("\"snapshots\":{\"acme\":\"c1\",\"beta\":\"c2\"}"),
        "{map}"
    );
}
