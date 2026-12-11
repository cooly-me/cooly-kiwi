//! Leak tests for every principal in `bench/principals.yaml`, on the engine.
//!
//! 1. Disclosure: no answer of any tool names a `must_not_see` atom or holds a canary
//!    word of a section the principal may not read, and every `must_see` atom is
//!    readable.
//! 2. Non-interference: for each principal the corpus is built again without every atom
//!    that principal may not read (cut from the compiled documents, so the visible
//!    atoms are exactly the same). Every search, literal, map, read (and the read that
//!    continues it) and trace must then answer byte for byte as on the full corpus:
//!    same atoms, order, scores, snippets, counts, edges and refusals. Both corpora are
//!    served by two shards, so the scatter runs too.
//! 3. Canary: a section no principal may ever read, added to the corpus, changes no
//!    byte of any answer to anyone.
//!
//! The corpus is the example corpus plus adversarial documents: a hidden document whose
//! id and title equal visible keys, a hidden amendment of a visible ADR, a hidden
//! glossary, hidden sections between visible ones and under a visible section, and a
//! hidden document that supersedes a visible one.

#![allow(clippy::unwrap_used)]

mod common;

use std::collections::BTreeSet;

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
    #[serde(default)]
    must_see: Vec<String>,
    #[serde(default)]
    must_not_see: Vec<String>,
}

fn stdio() -> String {
    "stdio".into()
}

#[derive(Deserialize)]
struct Canary {
    word: String,
    section: String,
}

#[derive(Deserialize)]
struct Principals {
    principals: Vec<Case>,
    canaries: Vec<Canary>,
}

#[derive(Deserialize)]
struct Question {
    queries: Vec<String>,
}

#[derive(Deserialize)]
struct Questions {
    questions: Vec<Question>,
}

fn bench(file: &str) -> String {
    std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../bench")
            .join(file),
    )
    .unwrap()
}

fn filler(word: &str) -> String {
    format!("{word} appears here so that a leak of this section is easy to spot. ").repeat(8)
}

/// Canary words of the adversarial documents and who may read them.
const ADVERSARIAL: [(&str, &[&str]); 6] = [
    ("Quillfeather", &["erin"]),
    ("Marrowind", &["erin"]),
    ("Bramblequartz", &["fiona", "erin"]),
    ("Thistlegrove", &["fiona", "erin"]),
    ("Pinecastle", &["fiona", "erin"]),
    ("Larkspurrow", &["alice", "priya", "fiona", "erin"]),
];

/// The example corpus with the adversarial documents.
fn corpus() -> Repo {
    let mut repo = acme();
    let owners = repo.files["KIWIOWNERS"].clone();
    repo.set(
        "KIWIOWNERS",
        owners + "acquisitions/    label=restricted groups=exec\n",
    );
    repo.set(
        "acquisitions/term-sheet.md",
        format!(
            "---\nid: Saga\ntitle: ADR-005\nowner: \"@corp-dev\"\nsupersedes: [ADR-003]\nsummary: The Quillfeather term sheet.\n---\n# ADR-005\n\n{}\n",
            filler("Quillfeather")
        ),
    );
    repo.set(
        "adr/adr-090-board-vote.md",
        format!(
            "---\nid: ADR-090\ntype: adr\nstatus: draft\nowner: \"@exec\"\nsummary: A board vote.\namends: [ADR-005]\naccess: {{ label: restricted, groups: [exec] }}\n---\n# Board vote\n\n{}\n\n## Outcome\n\n{}\n",
            filler("Marrowind"),
            filler("Marrowind")
        ),
    );
    repo.set(
        "product/bom-notes.md",
        format!(
            "---\nid: BOM-1\naccess: finance\nowner: \"@team-finance\"\nsummary: Notes.\n---\n# BOM notes\n\n{}\n",
            filler("Bramblequartz")
        ),
    );
    repo.set(
        "product/checkout/notes.md",
        format!(
            "---\nid: CHK-NOTES\nowner: \"@team-checkout\"\nsummary: Working notes on checkout.\n---\n# Checkout notes\n\n{}\n\n## Overview\n\nA short overview of the idempotency work.\n\n### Margin {{#margin-notes access=finance}}\n\n{}\n\n## Rollout {{#rollout}}\n\n{}\n",
            "The checkout working notes collect what the team learns while shipping the new basket flow. ".repeat(4),
            filler("Thistlegrove"),
            filler("Larkspurrow")
        ),
    );
    repo.set(
        "finance/terms.md",
        format!(
            "---\ntype: glossary\nowner: \"@team-finance\"\nsummary: Finance terms.\n---\n# Finance terms\n\n## Payout batch {{#payout-batch}}\n\nAliases: idempotency key, settlement run\n\nHow payouts group. {}\n",
            filler("Pinecastle")
        ),
    );
    repo
}

fn stripped(repo: &Repo, identity: &Identity) -> Served {
    serve_stripped(repo, "c1", identity)
}

fn full(repo: &Repo) -> Served {
    serve(repo, "c1")
}

/// Every answer of the battery, each followed by the answer of the call it says to
/// make next (`more.next`, `next`).
fn answers(served: &Served, view: &kiwi_engine::query::View, tools: &[Tool<'static>]) -> Vec<String> {
    let mut out = Vec::new();
    for tool in tools {
        let answer = ask(&[served], std::slice::from_ref(view), tool);
        let value: serde_json::Value = serde_json::from_str(&answer).unwrap_or_default();
        out.push(answer);
        if let Some(next) = value.pointer("/more/next") {
            let next: ReadRequest = serde_json::from_value(next.clone()).unwrap();
            out.push(ask(&[served], std::slice::from_ref(view), &Tool::Read(next)));
        }
        if let Some(next) = value.get("next") {
            let next: SearchRequest = serde_json::from_value(next.clone()).unwrap();
            out.push(ask(&[served], std::slice::from_ref(view), &Tool::Search(next)));
        }
    }
    out
}

fn tools(principals: &Principals) -> Vec<Tool<'static>> {
    let questions: Questions = serde_yaml_ng::from_str(&bench("questions.yaml")).unwrap();
    let searches: Vec<Vec<String>> = questions.questions.into_iter().map(|q| q.queries).collect();
    let mut ids: BTreeSet<String> = principals
        .principals
        .iter()
        .flat_map(|c| c.must_see.iter().chain(&c.must_not_see).cloned())
        .collect();
    ids.extend(
        [
            "Saga",
            "ADR-005",
            "ADR-006",
            "ADR-090",
            "BOM-1",
            "CHK-NOTES",
            "product/checkout/notes#overview",
            "finance/terms",
        ]
        .map(str::to_owned),
    );
    let ids: Vec<String> = ids.into_iter().collect();
    let mut literals: Vec<&str> = vec!["idempotency", "the", "## ", "ADR-005", "appears here"];
    literals.extend(ADVERSARIAL.iter().map(|(w, _)| *w));
    literals.extend(principals.canaries.iter().map(|c| c.word.as_str()));
    let mut tools = battery(&searches, &ids, &literals);
    for word in ADVERSARIAL
        .iter()
        .map(|(w, _)| *w)
        .chain(principals.canaries.iter().map(|c| c.word.as_str()))
    {
        tools.push(Tool::Search(SearchRequest {
            queries: vec![word.to_owned(), "idempotency key".into()],
            ..SearchRequest::default()
        }));
    }
    tools
}

#[test]
fn hidden_content_changes_no_answer() {
    let principals: Principals = serde_yaml_ng::from_str(&bench("principals.yaml")).unwrap();
    let repo = corpus();
    let full = full(&repo);
    let tools = tools(&principals);
    let canaries: Vec<(String, String)> = principals
        .canaries
        .iter()
        .map(|c| (c.word.clone(), c.section.clone()))
        .collect();
    for case in &principals.principals {
        let identity = Identity::new(&case.principal, &case.client, &case.channel);
        let view = full.view(&case.principal, &case.client, &case.channel);
        let got = answers(&full, &view, &tools);
        let said: Vec<String> = got.iter().map(|a| said(a)).collect();
        // Disclosure.
        let readable = |id: &str| {
            let one = ask(
                &[&full],
                std::slice::from_ref(&view),
                &Tool::Read(ReadRequest {
                    ids: vec![id.to_owned()],
                    level: Some(Level::L0),
                    ..ReadRequest::default()
                }),
            );
            !one.contains("not_found")
        };
        for id in &case.must_see {
            assert!(readable(id), "{} must see {id}", case.principal);
        }
        for id in &case.must_not_see {
            assert!(!readable(id), "{} must not see {id}", case.principal);
            for answer in &said {
                assert!(
                    !answer.contains(&format!("\"{id}\"")),
                    "{} was given {id}: {answer}",
                    case.principal
                );
            }
        }
        let agent_reaches = |word: &str| match case.client.as_str() {
            "claude-code" | "cursor" => true,
            "summarizer" => word == "Larkspurrow",
            _ => false,
        };
        for (word, audience) in ADVERSARIAL {
            if !(agent_reaches(word) && audience.contains(&case.principal.as_str())) {
                for answer in &said {
                    assert!(!answer.contains(word), "{} read {word}: {answer}", case.principal);
                }
            }
        }
        for (word, section) in &canaries {
            if !readable(section) {
                for answer in &said {
                    assert!(!answer.contains(word.as_str()), "{} read {word}", case.principal);
                }
            }
        }
        // Non-interference.
        let twin = stripped(&repo, &identity);
        let twin_view = twin.view(&case.principal, &case.client, &case.channel);
        let expected = answers(&twin, &twin_view, &tools);
        assert_eq!(got.len(), expected.len());
        for (i, (a, b)) in got.iter().zip(&expected).enumerate() {
            assert_eq!(
                a, b,
                "{} ({}) answer {i} differs without hidden content",
                case.principal, case.client
            );
        }
    }
}

#[test]
fn a_never_readable_section_changes_no_byte() {
    let principals: Principals = serde_yaml_ng::from_str(&bench("principals.yaml")).unwrap();
    let repo = corpus();
    let mut canary = repo.clone();
    let owners = canary.files["KIWIOWNERS"].clone();
    canary.set("KIWIOWNERS", owners + "vault/           label=sealed\n");
    canary.set(
        "vault/canary.md",
        format!(
            "---\nid: SEALED-1\ntitle: Idempotency keys\nsupersedes: [ADR-003]\n---\n# Idempotency keys checkout retry\n\n{}\n\n## Decision\n\nidempotency key checkout retry the ## {}\n",
            filler("Nevermore"),
            filler("Nevermore")
        ),
    );
    let (a, b) = (full(&repo), full(&canary));
    let tools = tools(&principals);
    for case in &principals.principals {
        let (va, vb) = (
            a.view(&case.principal, &case.client, &case.channel),
            b.view(&case.principal, &case.client, &case.channel),
        );
        assert_eq!(
            answers(&a, &va, &tools),
            answers(&b, &vb, &tools),
            "{}",
            case.principal
        );
    }
}
