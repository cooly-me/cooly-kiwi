//! Builds of the fixture corpus and of small corpora: fresh, incremental and merged.

#![allow(clippy::unwrap_used)]

mod common;

use common::{Repo, Store, acme, body, fresh};
use kiwi_core::manifest::{Manifest, MergePolicy, Tier};

#[test]
fn the_fixture_builds_with_its_lint_warnings() {
    let repo = acme();
    let (store, built) = fresh(&repo, "c1", "2026-12-01").unwrap();
    let manifest = store.manifest.as_ref().unwrap();
    assert_eq!(manifest.namespace, "acme");
    assert_eq!(manifest.segments.len(), 1);
    assert_eq!(manifest.segments[0].tier, Tier::Base);
    assert!(manifest.docs.len() > 15, "{}", manifest.docs.len());
    assert!(built.counts.compiled == manifest.docs.len());
    let rules: Vec<&str> = manifest.lint.iter().map(|f| f.rule.as_str()).collect();
    assert!(rules.contains(&"missing-owner"), "{rules:?}");
    assert!(rules.contains(&"review-overdue"), "{rules:?}");
    assert!(
        manifest
            .lint
            .iter()
            .all(|f| f.severity == kiwi_core::model::Severity::Warning),
        "{:?}",
        manifest
            .lint
            .iter()
            .filter(|f| f.severity == kiwi_core::model::Severity::Error)
            .collect::<Vec<_>>()
    );
    assert!(manifest.classes.len() >= 4);
    let decoded = Manifest::decode(&built.manifest_bytes).unwrap();
    assert_eq!(&decoded, manifest);
}

#[test]
fn an_unchanged_commit_compiles_nothing_and_a_policy_change_is_a_manifest_only() {
    let mut repo = acme();
    let (mut store, _) = fresh(&repo, "c1", "2026-12-01").unwrap();
    let again = store.build(&repo, "c2", "2026-12-01").unwrap();
    assert_eq!(again.counts.compiled + again.counts.cached, 0);
    assert!(again.assembled.segment.is_none());
    let mut policy = repo.files[".kiwi/policy.cedar"].clone();
    policy.push_str("\n// a comment\n");
    repo.set(".kiwi/policy.cedar", policy);
    let changed = store.build(&repo, "c3", "2026-12-01").unwrap();
    assert!(
        changed.assembled.segment.is_none(),
        "a policy change compiles nothing"
    );
    assert_ne!(changed.manifest.governance, again.manifest.governance);
    assert_eq!(changed.manifest.parent.as_deref(), Some("c2"));
}

#[test]
fn one_changed_document_is_one_delta_and_merges_restore_a_fresh_layout() {
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", "* label=internal owner=@docs\n");
    for i in 0..6 {
        repo.set(
            &format!("notes/n{i}.md"),
            format!("---\nid: N-{i}\nsummary: S.\n---\n# Note {i}\n\n{}\n", body()),
        );
    }
    let mut store = Store::new(MergePolicy {
        max_deltas: 2,
        max_dead_permille: 1000,
    });
    store.build(&repo, "c0", "2026-12-01").unwrap();
    for round in 1..=3 {
        repo.set(
            &format!("notes/n{round}.md"),
            format!(
                "---\nid: N-{round}\nsummary: S.\n---\n# Note {round} v2\n\n{}\n",
                body()
            ),
        );
        let built = store.build(&repo, &format!("c{round}"), "2026-12-01").unwrap();
        assert_eq!(built.counts.compiled, 1);
        assert_eq!(built.counts.merged, round == 3, "round {round}");
        // A published snapshot holds at most `max_deltas` deltas, besides its base.
        let deltas = store.manifest.as_ref().unwrap().segments.len() - 1;
        assert!(deltas <= 2, "round {round}: {deltas} deltas");
    }
    let manifest = store.manifest.as_ref().unwrap();
    assert_eq!(manifest.segments.len(), 1, "merged into one base");
    let (fresh_store, _) = fresh(&repo, "c3", "2026-12-01").unwrap();
    let fresh_manifest = fresh_store.manifest.as_ref().unwrap();
    assert_eq!(
        manifest.segments[0].id, fresh_manifest.segments[0].id,
        "a merged base is byte-identical to a fresh one"
    );
    assert_eq!(store.logical().docs, fresh_store.logical().docs);
}

#[test]
fn a_record_corpus_takes_paths_under_its_prefixes_and_no_frontmatter_access() {
    use kiwi_core::manifest::SourceKind;
    use kiwi_engine::{Commit, MemoryBlocks, MemoryCache, NoVectors, RecordRules, TreeEntry, build};

    let flush = |files: &[(&str, &str)]| {
        let tree: Vec<TreeEntry> = files
            .iter()
            .map(|(path, text)| TreeEntry {
                path: (*path).to_owned(),
                blob: blake3::hash(text.as_bytes()).to_hex().to_string(),
            })
            .collect();
        let fetch = |path: &str| -> kiwi_engine::Result<Vec<u8>> {
            Ok(files
                .iter()
                .find(|(p, _)| *p == path)
                .map(|(_, t)| t.as_bytes().to_vec())
                .unwrap_or_default())
        };
        build(
            None,
            &MemoryBlocks::new(),
            &MemoryCache::new(),
            Commit {
                source: SourceKind::Records,
                commit: "flush-1".into(),
                as_of: "2026-12-01".into(),
                tree,
                fetch: &fetch,
                records: Some(RecordRules {
                    prefixes: vec!["tickets/".into()],
                }),
                embedder: None,
            },
            &NoVectors,
            MergePolicy::default(),
        )
    };
    let built = flush(&[
        ("KIWIOWNERS", "tickets/ label=internal\n"),
        ("tickets/t1.md", "# Ticket 1\n\nOpen.\n"),
    ])
    .unwrap();
    assert!(built.manifest.governance_pin.is_some());
    assert!(
        flush(&[("other/t1.md", "# Ticket\n")])
            .unwrap_err()
            .to_string()
            .contains("prefixes")
    );
    let declared = flush(&[("tickets/t2.md", "---\naccess: public\n---\n# Ticket 2\n")]).unwrap_err();
    assert!(declared.to_string().contains("access"), "{declared}");
}

#[test]
fn another_engine_revision_or_configuration_builds_in_full_and_never_as_a_delta() {
    use kiwi_engine::governance::is_governance;
    use kiwi_engine::{AssembleInput, Governance, NoVectors, assemble, compile_revision, plan};

    let revision = compile_revision();
    for part in [
        kiwi_compile::COMPILE_REVISION,
        kiwi_index::ANALYZER_REVISION,
        kiwi_index::INDEX_REVISION,
        kiwi_policy::MATCHING_REVISION,
    ] {
        assert!(revision.contains(part), "{revision} lacks {part}");
    }
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", "* label=internal\n");
    repo.set("a.md", format!("# A\n\n{}\n", body()));
    let (store, _) = fresh(&repo, "c1", "2026-12-01").unwrap();
    let governance = |repo: &Repo| {
        Governance::parse(
            repo.files
                .iter()
                .filter(|(p, _)| is_governance(p))
                .map(|(p, t)| (p.clone(), t.clone().into_bytes()))
                .collect(),
        )
        .unwrap()
    };
    // A manifest of another engine revision plans a full build.
    let mut old = store.manifest.clone().unwrap();
    old.compile_revision = "compile-1+analyzer-1".into();
    assert!(
        plan(Some(&old), &repo.tree(), &governance(&repo), None)
            .unwrap()
            .full
    );
    // And an assembly that is not full is refused, for a revision or a configuration.
    repo.set(".kiwi/kiwi.toml", "[atoms]\nmin_tokens = 40\n");
    for (previous, governance) in [
        (&old, governance(&Repo::default())),
        (store.manifest.as_ref().unwrap(), governance(&repo)),
    ] {
        let err = assemble(AssembleInput {
            previous: Some(previous),
            blocks: &store.blocks,
            full: false,
            source: kiwi_core::manifest::SourceKind::Git,
            commit: "c2".into(),
            as_of: "2026-12-01".into(),
            governance: &governance,
            files: Vec::new(),
            docs: Vec::new(),
            removed: Vec::new(),
            embedder: None,
            vectors: &NoVectors,
            records: None,
            merge: MergePolicy::default(),
        })
        .unwrap_err();
        assert!(err.to_string().contains("must be full"), "{err}");
    }
}
