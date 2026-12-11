//! Lint as state per snapshot: a change re-runs only the rules whose dependency keys it
//! touches, and the result equals a fresh evaluation.

#![allow(clippy::unwrap_used)]

mod common;

use common::{Repo, Store, body, fresh};
use kiwi_core::manifest::MergePolicy;
use kiwi_core::model::{Dep, Finding};

fn doc(front: &str, extra: &str) -> String {
    format!(
        "---\nsummary: S.\nowner: \"@o\"\n{front}\n---\n# Title\n\n{}\n{extra}\n",
        body()
    )
}

fn corpus() -> Repo {
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", "* label=internal\n");
    for i in 0..30 {
        repo.set(&format!("filler/f{i}.md"), doc(&format!("id: F-{i}"), ""));
    }
    repo
}

fn rules(findings: &[Finding], subject: &str) -> Vec<String> {
    findings
        .iter()
        .filter(|f| f.subject == subject)
        .map(|f| f.rule.clone())
        .collect()
}

/// Builds `repo` incrementally, checks the lint state against a fresh build, and
/// returns the build.
fn step(store: &mut Store, repo: &Repo, commit: &str, as_of: &str) -> kiwi_engine::Built {
    let built = store.build(repo, commit, as_of).unwrap();
    let (fresh, _) = fresh(repo, commit, as_of).unwrap();
    assert_eq!(
        store.manifest.as_ref().unwrap().lint,
        fresh.manifest.as_ref().unwrap().lint,
        "incremental lint equals fresh lint at {commit}"
    );
    built
}

#[test]
fn a_new_document_fixes_a_broken_link_in_an_unchanged_one() {
    let mut repo = corpus();
    repo.set("a.md", doc("id: A-1", "See [b](b.md#detail)."));
    let mut store = Store::new(MergePolicy::default());
    let built = step(&mut store, &repo, "c1", "2026-12-01");
    assert_eq!(rules(&built.manifest.lint, "a"), vec!["broken-link"]);
    let finding = built
        .manifest
        .lint
        .iter()
        .find(|f| f.rule == "broken-link")
        .unwrap();
    assert!(finding.deps.contains(&Dep::Key("b#detail".into())));

    repo.set(
        "b.md",
        doc(
            "id: B-1",
            "## Detail {#detail}\n\nThe detail, long enough to stand alone as an atom of its own here.",
        ),
    );
    let built = step(&mut store, &repo, "c2", "2026-12-01");
    assert!(rules(&built.manifest.lint, "a").is_empty());
    assert_eq!(
        built.assembled.lint.removed.len(),
        1,
        "{:?}",
        built.assembled.lint
    );
    // Only `b` and the document linking to it were evaluated, not the 30 others.
    assert_eq!(built.assembled.report.lint_evaluated, 2);

    repo.remove("b.md");
    let built = step(&mut store, &repo, "c3", "2026-12-01");
    assert_eq!(rules(&built.manifest.lint, "a"), vec!["broken-link"]);
    assert_eq!(built.assembled.report.lint_evaluated, 1);
}

#[test]
fn superseding_and_amending_reach_the_unchanged_side() {
    let mut repo = corpus();
    repo.set("adr/old.md", doc("id: ADR-1\nstatus: approved", ""));
    let mut store = Store::new(MergePolicy::default());
    step(&mut store, &repo, "c1", "2026-12-01");

    repo.set(
        "adr/new.md",
        doc(
            "id: ADR-2\nstatus: approved\nsupersedes: ADR-1\namends: ADR-1",
            "",
        ),
    );
    let built = step(&mut store, &repo, "c2", "2026-12-01");
    assert_eq!(
        rules(&built.manifest.lint, "adr/old"),
        vec!["conflicting-decisions"]
    );
    assert_eq!(
        rules(&built.manifest.lint, "adr/new"),
        vec!["amendment-unmatched"]
    );
    assert_eq!(built.assembled.report.lint_evaluated, 2);

    repo.set(
        "adr/old.md",
        doc("id: ADR-1\nstatus: deprecated\namended_by: [ADR-2]", ""),
    );
    let built = step(&mut store, &repo, "c3", "2026-12-01");
    assert!(rules(&built.manifest.lint, "adr/old").is_empty());
    assert!(
        rules(&built.manifest.lint, "adr/new").is_empty(),
        "the other side now answers"
    );

    repo.remove("adr/new.md");
    let built = step(&mut store, &repo, "c4", "2026-12-01");
    assert_eq!(
        rules(&built.manifest.lint, "adr/old"),
        vec!["broken-reference", "deprecated-without-successor"],
        "its `amended_by` now names nothing, and nothing supersedes it"
    );
}

#[test]
fn a_term_defined_twice_is_reported_on_both_sides() {
    let glossary = |terms: &[&str]| -> String {
        let mut text = "---\ntype: glossary\nsummary: S.\nowner: \"@o\"\n---\n# Terms\n\n".to_owned();
        for term in terms {
            text.push_str(&format!(
                "## {term}\n\nAliases: {}-alias\n\nMeaning.\n\n",
                term.to_lowercase()
            ));
        }
        text
    };
    let mut repo = corpus();
    repo.set("glossary.md", glossary(&["Payout", "Ledger"]));
    let mut store = Store::new(MergePolicy::default());
    step(&mut store, &repo, "c1", "2026-12-01");
    repo.set("more/terms.md", glossary(&["Payout"]));
    let built = step(&mut store, &repo, "c2", "2026-12-01");
    assert_eq!(
        rules(&built.manifest.lint, "glossary"),
        vec!["duplicate-term", "duplicate-term"]
    );
    assert_eq!(
        rules(&built.manifest.lint, "more/terms"),
        vec!["duplicate-term", "duplicate-term"]
    );
    repo.set("more/terms.md", glossary(&["Cart"]));
    let built = step(&mut store, &repo, "c3", "2026-12-01");
    assert!(rules(&built.manifest.lint, "glossary").is_empty());
}

#[test]
fn reviews_fall_due_with_the_snapshot_date_alone() {
    let mut repo = corpus();
    repo.set("due.md", doc("id: DUE-1\nreview_by: 2026-12-15", ""));
    let mut store = Store::new(MergePolicy::default());
    let built = step(&mut store, &repo, "c1", "2026-12-01");
    assert!(rules(&built.manifest.lint, "due").is_empty());
    let built = step(&mut store, &repo, "c2", "2026-12-20");
    assert_eq!(rules(&built.manifest.lint, "due"), vec!["review-overdue"]);
    assert_eq!(built.assembled.report.lint_evaluated, 0, "no document changed");
    assert_eq!(built.assembled.lint.added.len(), 1);
}
