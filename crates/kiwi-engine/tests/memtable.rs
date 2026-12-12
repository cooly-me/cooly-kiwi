//! A record corpus's memtable on its shard: rows are searchable like snapshot atoms,
//! under the same view filtering, with classes the snapshot does not list judged for
//! the caller (and refused to a view that cannot judge them).

#![allow(clippy::unwrap_used)]

mod common;

use common::*;
use kiwi_core::manifest::MergePolicy;
use kiwi_engine::query::Tool;
use kiwi_engine::query::api::*;

const PRINCIPALS: &str =
    "principals:\n  - id: alice\n    groups: [staff]\n  - id: bob\n    groups: []\nclients:\n  - id: cli\n";
const POLICY: &str = "permit (principal in Kiwi::Group::\"staff\", action == Kiwi::Action::\"read\", resource);\npermit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" };\npermit (principal, action == Kiwi::Action::\"read\", resource) when { resource.label == \"public\" };\n";

fn repo() -> Repo {
    let mut repo = Repo::default();
    repo.set(".kiwi/principals.yaml", PRINCIPALS);
    repo.set("KIWIOWNERS", "*  label=public\nrecords/  label=internal\n");
    repo.set(".kiwi/kiwi.toml", "[corpus]\nnamespace = \"rec\"\n");
    repo.set(".kiwi/policy.cedar", POLICY);
    repo.set(
        "notes/plain.md",
        "# Plain\n\nA public note about the weather in the harbour.\n",
    );
    repo
}

fn record(repo: &Repo, path: &str, text: &str, version: u64) -> kiwi_engine::query::shard::MemtableRow {
    let mut with = repo.clone();
    with.set(path, text);
    let (governance, docs, _) = compiled(&with);
    let stem = path.strip_suffix(".md").unwrap();
    let input = docs.iter().find(|i| i.doc.path == stem).unwrap();
    record_row(input, &governance, &embedder("m1"), version)
}

fn served(repo: &Repo, rows: &[kiwi_engine::query::shard::MemtableRow]) -> Served {
    let mut store = Store::new(MergePolicy::default());
    store.embedder = Some(embedder("m1"));
    store.build(repo, "c0", "2026-06-01").unwrap();
    Served::new(store.manifest.as_ref().unwrap(), &store.blocks, &[]).with_memtable(rows)
}

fn search(words: &str) -> Tool<'static> {
    Tool::Search(SearchRequest {
        queries: vec![words.into()],
        ..SearchRequest::default()
    })
}

fn read(id: &str) -> Tool<'static> {
    Tool::Read(ReadRequest {
        ids: vec![id.into()],
        ..ReadRequest::default()
    })
}

#[test]
fn records_of_a_class_the_snapshot_lacks_are_judged_for_the_caller() {
    let repo = repo();
    let rows = [record(
        &repo,
        "records/r1.md",
        "---\nid: REC-1\n---\n# Ledger record\n\nThe payments ledger keeps idempotent keys for every retry.\n",
        3,
    )];
    let served = served(&repo, &rows);
    // The snapshot holds only public content: the record's class is new.
    assert_eq!(served.snapshot.manifest.classes.len(), 1);
    let alice = served.view("alice", "cli", "stdio");
    let bob = served.view("bob", "cli", "stdio");
    let found = ask(
        &[&served],
        std::slice::from_ref(&alice),
        &search("payments ledger"),
    );
    assert!(found.contains("REC-1"), "{found}");
    assert!(ask(&[&served], std::slice::from_ref(&alice), &read("REC-1")).contains("idempotent keys"));
    // Bob may not read internal content, whatever the tool.
    for tool in [
        search("payments ledger"),
        read("REC-1"),
        Tool::Map(MapRequest::default()),
    ] {
        let answer = said(&ask(&[&served], std::slice::from_ref(&bob), &tool));
        assert!(
            !answer.contains("REC-1") && !answer.contains("idempotent"),
            "{answer}"
        );
    }
    // A view given as bare classes cannot judge new ones, and reads none of them.
    let bare = kiwi_engine::query::View::from_hex(&alice.to_hex()).unwrap();
    let answer = ask(
        &[&served],
        std::slice::from_ref(&bare),
        &search("payments ledger"),
    );
    assert!(!answer.contains("REC-1"), "{answer}");
    // The dense tier reads the record's vectors: found by meaning alone.
    let dense = ask_opts(
        &[&served],
        std::slice::from_ref(&alice),
        &search("The payments ledger keeps idempotent keys for every retry."),
        Options::default(),
        None,
    );
    assert!(dense.contains("\"vec\""), "{dense}");
}

#[test]
fn a_record_replaces_and_a_delete_removes_snapshot_documents() {
    let mut repo = repo();
    repo.set(
        "records/r2.md",
        "---\nid: REC-2\n---\n# Old record\n\nThe obsolete harbour fee schedule.\n",
    );
    repo.set(
        "records/r3.md",
        "---\nid: REC-3\n---\n# Gone record\n\nA tide table nobody keeps.\n",
    );
    let rows = [
        record(
            &repo,
            "records/r2.md",
            "---\nid: REC-2\n---\n# New record\n\nThe current harbour fee schedule.\n",
            4,
        ),
        kiwi_engine::query::shard::MemtableRow {
            path: "records/r3.md".into(),
            version: 5,
            deleted: true,
            body: None,
            vector: None,
        },
    ];
    let served = served(&repo, &rows);
    let alice = served.view("alice", "cli", "stdio");
    let answer = ask(&[&served], std::slice::from_ref(&alice), &read("REC-2"));
    assert!(
        answer.contains("current harbour") && !answer.contains("obsolete"),
        "{answer}"
    );
    let answer = ask(
        &[&served],
        std::slice::from_ref(&alice),
        &search("obsolete harbour fee"),
    );
    assert!(!answer.contains("obsolete"), "{answer}");
    let answer = ask(&[&served], std::slice::from_ref(&alice), &read("REC-3"));
    assert!(answer.contains("not_found"), "{answer}");
    let answer = ask(&[&served], std::slice::from_ref(&alice), &search("tide table"));
    assert!(!answer.contains("REC-3"), "{answer}");
}

#[test]
fn changes_applied_by_delta_answer_as_the_whole_memtable_set_at_once() {
    let repo = repo();
    let one = record(
        &repo,
        "records/r1.md",
        "# One\n\nThe payments ledger keeps keys.\n",
        1,
    );
    let two = record(&repo, "records/r2.md", "# Two\n\nThe ledger retries twice.\n", 1);
    let two_again = record(&repo, "records/r2.md", "# Two\n\nThe ledger retries thrice.\n", 2);
    let three = record(
        &repo,
        "records/r3.md",
        "# Three\n\nA ledger of harbour weather.\n",
        1,
    );
    let gone = kiwi_engine::query::shard::MemtableRow {
        path: "notes/plain.md".into(),
        version: 4,
        deleted: true,
        body: None,
        vector: None,
    };
    // By deltas: two rows, then one replaced, one added, one removed and a tombstone.
    let mut delta = served(&repo, &[one.clone(), two.clone()]);
    delta.shards[0]
        .apply_memtable(
            &[two_again.clone(), three.clone(), gone.clone()],
            &["records/r1.md".into()],
        )
        .unwrap();
    // At once: the rows the memtable holds after those changes.
    let whole = served(&repo, &[two_again, three, gone]);
    let alice = whole.view("alice", "cli", "stdio");
    for tool in [
        search("ledger"),
        search("weather harbour"),
        read("records/r2"),
        Tool::Map(MapRequest::default()),
    ] {
        assert_eq!(
            ask(&[&delta], std::slice::from_ref(&alice), &tool),
            ask(&[&whole], std::slice::from_ref(&alice), &tool)
        );
    }
    let answer = ask(&[&delta], std::slice::from_ref(&alice), &search("ledger"));
    assert!(
        answer.contains("thrice") || answer.contains("records/r2"),
        "{answer}"
    );
    assert!(!answer.contains("records/r1"), "{answer}");
}
