//! Key checks: an id, alias, document id or path names one live atom, ignoring case;
//! only the new documents' keys are looked up, across every segment.

#![allow(clippy::unwrap_used)]

mod common;

use common::{Repo, Store, body};
use kiwi_core::manifest::MergePolicy;
use kiwi_engine::EngineError;

fn doc(id: &str, title: &str) -> String {
    format!(
        "---\nid: {id}\nsummary: S.\nowner: \"@o\"\n---\n# {title}\n\n{}\n",
        body()
    )
}

fn corpus(n: usize) -> Repo {
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", "* label=internal\n");
    for i in 0..n {
        repo.set(
            &format!("docs/d{i}.md"),
            doc(&format!("D-{i}"), &format!("Doc {i}")),
        );
    }
    repo
}

fn conflicts(result: Result<kiwi_engine::Built, EngineError>) -> Vec<(String, Vec<String>)> {
    match result {
        Err(EngineError::KeyConflicts(c)) => c.into_iter().map(|c| (c.key, c.atoms)).collect(),
        Err(other) => panic!("not a key conflict: {other}"),
        Ok(_) => panic!("the build succeeded"),
    }
}

#[test]
fn a_duplicate_id_fails_the_build_and_the_served_snapshot_stays() {
    let mut repo = corpus(5);
    let mut store = Store::new(MergePolicy::default());
    store.build(&repo, "c1", "2026-12-01").unwrap();
    let served = store.manifest.clone();
    repo.set("new/x.md", doc("d-3", "Another"));
    assert_eq!(
        conflicts(store.build(&repo, "c2", "2026-12-01")),
        vec![("d-3".into(), vec!["docs/d3".into(), "new/x".into()])]
    );
    assert_eq!(store.manifest, served, "the previous snapshot keeps serving");
    // A fresh build of the same commit fails the same way.
    let mut fresh = Store::new(MergePolicy::default());
    assert_eq!(
        conflicts(fresh.build(&repo, "c2", "2026-12-01")),
        vec![("d-3".into(), vec!["docs/d3".into(), "new/x".into()])]
    );
}

#[test]
fn only_new_keys_are_checked_and_old_versions_never_conflict() {
    let mut repo = corpus(40);
    let mut store = Store::new(MergePolicy::default());
    store.build(&repo, "c1", "2026-12-01").unwrap();
    // D-1 moves to another document in the same commit that frees it.
    repo.set("docs/d1.md", doc("D-100", "Doc 1"));
    repo.set("moved/m.md", doc("D-1", "Moved"));
    let built = store.build(&repo, "c2", "2026-12-01").unwrap();
    // Two documents' keys: each has its path, its id and its root atom id.
    assert!(
        built.assembled.report.keys_checked <= 4,
        "{:?}",
        built.assembled.report
    );
    // A document edited without a new key checks only its own.
    repo.set("docs/d7.md", format!("{}\nMore.\n", doc("D-7", "Doc 7")));
    let built = store.build(&repo, "c3", "2026-12-01").unwrap();
    assert_eq!(built.assembled.report.keys_checked, 2);
}

#[test]
fn ids_paths_and_case_collide_but_titles_do_not() {
    let mut store = Store::new(MergePolicy::default());
    let mut repo = corpus(2);
    store.build(&repo, "c1", "2026-12-01").unwrap();
    // A document id equal to another document's path.
    repo.set("a/one.md", doc("docs/d0", "One"));
    assert_eq!(conflicts(store.build(&repo, "c2", "2026-12-01"))[0].0, "docs/d0");
    repo.remove("a/one.md");
    // Two paths that differ in case only name one document: the plan refuses them.
    repo.set("Docs/D1.md", doc("X-1", "Upper"));
    let err = store.build(&repo, "c3", "2026-12-01").unwrap_err();
    assert!(err.to_string().contains("differ only in case"), "{err}");
    repo.remove("Docs/D1.md");
    // A file whose name ends in `.md.md` is the document `x.md`, not `x`.
    repo.set("docs/x.md", doc("X-2", "X"));
    repo.set("docs/x.md.md", doc("X-3", "X twice"));
    let built = store.build(&repo, "c3b", "2026-12-01").unwrap();
    assert!(built.manifest.doc("docs/x").is_some() && built.manifest.doc("docs/x.md").is_some());
    repo.remove("docs/x.md");
    repo.remove("docs/x.md.md");
    // A title equal to an id names nothing.
    repo.set("b/two.md", doc("T-1", "D-0"));
    store.build(&repo, "c4", "2026-12-01").unwrap();
}

#[test]
fn a_root_anchor_alias_collides_with_another_documents_id() {
    let mut store = Store::new(MergePolicy::default());
    let mut repo = corpus(2);
    // `# Title {#intro}` on the root makes `docs/d0#intro` an alias of the root.
    repo.set(
        "docs/d0.md",
        format!(
            "---\nid: D-0\nsummary: S.\n---\n# Doc 0 {{#intro}}\n\n{}\n",
            body()
        ),
    );
    store.build(&repo, "c1", "2026-12-01").unwrap();
    repo.set("other.md", doc("docs/d0#intro", "Other"));
    assert_eq!(
        conflicts(store.build(&repo, "c2", "2026-12-01")),
        vec![("docs/d0#intro".into(), vec!["docs/d0".into(), "other".into()])]
    );
    let mut fresh = Store::new(MergePolicy::default());
    assert_eq!(
        conflicts(fresh.build(&repo, "c2", "2026-12-01")),
        vec![("docs/d0#intro".into(), vec!["docs/d0".into(), "other".into()])]
    );
}

#[test]
fn a_section_anchor_colliding_with_a_document_id_is_found_across_segments() {
    let mut store = Store::new(MergePolicy {
        max_deltas: 8,
        max_dead_permille: 1000,
    });
    let mut repo = corpus(3);
    store.build(&repo, "c1", "2026-12-01").unwrap();
    repo.set("later.md", doc("L-1", "Later"));
    store.build(&repo, "c2", "2026-12-01").unwrap();
    assert_eq!(store.manifest.as_ref().unwrap().segments.len(), 2);
    // `docs/d2#x` would be the alias of nothing; an id equal to an atom id of another
    // segment collides.
    repo.set(
        "docs/d2.md",
        format!(
            "---\nid: D-2\nsummary: S.\n---\n# Doc 2\n\n{}\n\n## X {{#x}}\n\n{}\n",
            body(),
            body()
        ),
    );
    store.build(&repo, "c3", "2026-12-01").unwrap();
    repo.set("later.md", doc("docs/d2#x", "Later"));
    assert_eq!(
        conflicts(store.build(&repo, "c4", "2026-12-01")),
        vec![("docs/d2#x".into(), vec!["docs/d2#x".into(), "later".into()])]
    );
}
