//! Vectors follow the embedder, its policy and its availability: what is missing is
//! counted and backfilled, what the policy no longer allows is removed, and a new model
//! writes every vector again, without compiling anything.

#![allow(clippy::unwrap_used)]

mod common;

use common::{HashVectors, Repo, Store, body, embedder, fresh};
use kiwi_core::manifest::MergePolicy;
use kiwi_engine::{backfill, plan};

const EVERYTHING: &str =
    "permit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" };\n";
const PUBLIC_ONLY: &str = "permit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" && resource.label == \"public\" };\n";

fn corpus(policy: &str) -> Repo {
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", "*  label=internal\npublic/  label=public\n");
    repo.set(".kiwi/policy.cedar", policy);
    for i in 0..4 {
        repo.set(
            &format!("public/p{i}.md"),
            format!("---\nsummary: S.\n---\n# P{i}\n\n{}\n", body()),
        );
        repo.set(
            &format!("internal/i{i}.md"),
            format!("---\nsummary: S.\n---\n# I{i}\n\n{}\n", body()),
        );
    }
    repo
}

fn vectors(store: &Store) -> usize {
    store
        .logical()
        .docs
        .iter()
        .flat_map(|d| &d.atoms)
        .filter(|a| a.vector.is_some())
        .count()
}

#[test]
fn missing_vectors_are_counted_and_backfilled_without_a_compile() {
    let repo = corpus(EVERYTHING);
    let mut store = Store::new(MergePolicy::default());
    store.available = false;
    let built = store.build(&repo, "c1", "2026-12-01").unwrap();
    assert_eq!(built.assembled.report.vectors_missing, 8);
    assert_eq!(vectors(&store), 0);
    // A backfill with the embedder back writes every vector, and compiles nothing.
    let manifest = store.manifest.clone().unwrap();
    let filled = backfill(&manifest, &store.blocks, Some(embedder("m1")), &HashVectors).unwrap();
    assert_eq!(filled.report.refreshed, 8);
    assert_eq!(filled.report.vectors_missing, 0);
    assert_eq!(filled.manifest.commit, "c1");
    store.blocks.insert(filled.segment.clone().unwrap().1);
    store.manifest = Some(filled.manifest);
    let (oracle, _) = fresh(&repo, "c1", "2026-12-01").unwrap();
    assert_eq!(
        store.logical().docs,
        oracle.logical().docs,
        "the backfill reaches the fresh build"
    );
    // Nothing is left to refresh.
    let governance = kiwi_engine::Governance::parse(
        repo.files
            .iter()
            .filter(|(p, _)| kiwi_engine::governance::is_governance(p))
            .map(|(p, t)| (p.clone(), t.clone().into_bytes()))
            .collect(),
    )
    .unwrap();
    let planned = plan(
        store.manifest.as_ref(),
        &repo.tree(),
        &governance,
        Some(&embedder("m1")),
    )
    .unwrap();
    assert!(planned.refresh.is_empty(), "{:?}", planned.refresh);
}

#[test]
fn a_policy_change_adds_and_removes_vectors_and_a_new_model_rewrites_them() {
    let mut repo = corpus(EVERYTHING);
    let mut store = Store::new(MergePolicy::default());
    store.build(&repo, "c1", "2026-12-01").unwrap();
    assert_eq!(vectors(&store), 8);
    // Narrowed: internal atoms lose their vectors, though no document changed.
    repo.set(".kiwi/policy.cedar", PUBLIC_ONLY);
    let built = store.build(&repo, "c2", "2026-12-01").unwrap();
    assert_eq!(built.counts.compiled, 0);
    assert_eq!(built.assembled.report.refreshed, 4);
    assert_eq!(vectors(&store), 4);
    // Widened again while the embedder is down: counted as missing, then backfilled.
    repo.set(".kiwi/policy.cedar", EVERYTHING);
    store.available = false;
    let built = store.build(&repo, "c3", "2026-12-01").unwrap();
    assert_eq!(built.assembled.report.vectors_missing, 4);
    store.available = true;
    let built = store.build(&repo, "c4", "2026-12-01").unwrap();
    assert_eq!(built.assembled.report.refreshed, 4);
    assert_eq!(vectors(&store), 8);
    // A new model: every vector is written again under the model's hash.
    let before = store.logical();
    store.embedder = Some(embedder("m2"));
    let built = store.build(&repo, "c5", "2026-12-01").unwrap();
    assert_eq!(built.assembled.report.refreshed, 8);
    assert_eq!(built.manifest.embedder.as_ref().unwrap().model, "m2");
    let after = store.logical();
    assert_ne!(before.docs, after.docs, "the hash of a passage names its model");
    let mut oracle = Store::new(MergePolicy::default());
    oracle.embedder = Some(embedder("m2"));
    oracle.build(&repo, "c5", "2026-12-01").unwrap();
    assert_eq!(after.docs, oracle.logical().docs);
}

#[test]
fn a_vector_of_the_wrong_size_is_refused() {
    struct Short;
    impl kiwi_engine::VectorSource for Short {
        fn vector(&self, _: &[u8; 32]) -> Option<&[f32]> {
            Some(&[1.0, 2.0])
        }
    }
    let repo = corpus(EVERYTHING);
    let mut store = Store::new(MergePolicy::default());
    store.available = false;
    store.build(&repo, "c1", "2026-12-01").unwrap();
    let err = backfill(
        store.manifest.as_ref().unwrap(),
        &store.blocks,
        Some(embedder("m1")),
        &Short,
    )
    .unwrap_err();
    assert!(err.to_string().contains("dimensions"), "{err}");
}

#[test]
fn a_backfill_follows_the_embedder_on_off_and_to_another_model_as_a_fresh_build() {
    let repo = corpus(EVERYTHING);
    let mut store = Store::new(MergePolicy::default());
    store.embedder = None;
    store.build(&repo, "c1", "2026-12-01").unwrap();
    assert_eq!(vectors(&store), 0);
    // Each step backfills the served snapshot to the embedder a deployment has now, with no
    // commit and no compile, and reaches the snapshot a fresh build under it makes.
    for (step, spec) in [Some(embedder("m1")), Some(embedder("m2")), None]
        .into_iter()
        .enumerate()
    {
        let manifest = store.manifest.clone().unwrap();
        let filled = backfill(&manifest, &store.blocks, spec.clone(), &HashVectors).unwrap();
        assert_eq!(filled.manifest.commit, "c1");
        assert_eq!(filled.report.vectors_missing, 0, "step {step}");
        if let Some((_, bytes)) = filled.segment.clone() {
            store.blocks.insert(bytes);
        }
        store.manifest = Some(filled.manifest);
        let mut oracle = Store::new(MergePolicy::default());
        oracle.embedder = spec.clone();
        oracle.build(&repo, "c1", "2026-12-01").unwrap();
        let (got, want) = (store.logical(), oracle.logical());
        assert_eq!(got.embedder, want.embedder, "step {step}");
        assert_eq!(got.vectors, want.vectors, "step {step}");
        assert_eq!(
            got.docs, want.docs,
            "step {step}: no vector of another model is left"
        );
        assert_eq!(vectors(&store), if spec.is_some() { 8 } else { 0 }, "step {step}");
    }
}
