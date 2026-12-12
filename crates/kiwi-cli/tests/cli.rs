//! `kiwi build`, `lint`, `check`, `policy test` and the leak checks of `kiwi bench` on the fixture corpus.

#![allow(clippy::unwrap_used)]

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const KIWI: &str = env!("CARGO_BIN_EXE_kiwi");

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/acme-kb")
}

fn copy_tree(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_name() == "build" {
            continue;
        }
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

struct Corpus {
    _dir: tempfile::TempDir,
    root: PathBuf,
}

impl Corpus {
    fn copy() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("acme-kb");
        copy_tree(&fixture(), &root);
        Self { _dir: dir, root }
    }

    fn git(&self, args: &[&str]) {
        let out = Command::new("git")
            .args(["-c", "user.email=t@test", "-c", "user.name=T"])
            .args(args)
            .current_dir(&self.root)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn committed() -> Self {
        let corpus = Self::copy();
        corpus.git(&["init", "-q", "-b", "main"]);
        corpus.git(&["add", "-A"]);
        corpus.git(&["commit", "-q", "-m", "init"]);
        corpus
    }

    fn kiwi(&self, args: &[&str]) -> Output {
        Command::new(KIWI)
            .args(args)
            .current_dir(&self.root)
            .output()
            .unwrap()
    }

    fn json(&self, args: &[&str]) -> serde_json::Value {
        let out = self.kiwi(args);
        assert!(
            out.status.code().is_some_and(|c| c <= 1),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }
}

#[test]
fn a_commit_builds_and_rebuilds_incrementally() {
    let corpus = Corpus::committed();
    let first = corpus.json(&["build", ".", "--json"]);
    assert_eq!(first["segments"], 1);
    assert!(first["compiled"].as_u64().unwrap() > 15);
    assert_eq!(first["commit"].as_str().unwrap().len(), 40, "a Git commit");
    let again = corpus.json(&["build", ".", "--json"]);
    assert_eq!(again["compiled"], 0);
    assert_eq!(again["manifest"], first["manifest"], "same commit, same manifest");

    let vision = corpus.root.join("vision.md");
    let mut text = std::fs::read_to_string(&vision).unwrap();
    text.push_str("\nOne more line.\n");
    std::fs::write(&vision, text).unwrap();
    corpus.git(&["commit", "-qam", "edit"]);
    let edited = corpus.json(&["build", ".", "--json"]);
    assert_eq!(edited["compiled"], 1);
    assert_eq!(edited["segments"], 2, "a delta on the base");
    // The working files differ from no commit: --worktree builds them as `dir:`.
    let worktree = corpus.json(&["build", ".", "--worktree", "--json"]);
    assert!(worktree["commit"].as_str().unwrap().starts_with("dir:"));
    assert_eq!(
        worktree["compiled"], 0,
        "the compile cache already holds every document"
    );
    let segments = std::fs::read_dir(corpus.root.join(".kiwi/build/segments"))
        .unwrap()
        .count();
    assert_eq!(
        segments,
        worktree["segments"].as_u64().unwrap() as usize,
        "only served segments are kept"
    );
}

#[test]
fn the_fixture_lints_with_warnings_only_and_a_broken_corpus_fails() {
    let corpus = Corpus::copy();
    let findings = corpus.json(&["lint", ".", "--json"]);
    let rules: Vec<&str> = findings
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["rule"].as_str().unwrap())
        .collect();
    assert!(rules.contains(&"missing-owner"), "{rules:?}");
    assert!(rules.contains(&"review-overdue"), "{rules:?}");
    assert!(corpus.kiwi(&["lint", "."]).status.success());
    assert!(
        !corpus.root.join(".kiwi/build/HEAD").exists(),
        "lint writes no snapshot"
    );

    std::fs::write(
        corpus.root.join("adr/adr-099-broken.md"),
        "---\nid: ADR-099\ntype: adr\nstatus: approved\nowner: \"@x\"\nsummary: s.\nsupersedes: [ADR-404]\n---\n\n# Broken\n\nSee [nothing](nothing.md).\n",
    )
    .unwrap();
    let glossary = corpus.root.join("glossary.md");
    let mut text = std::fs::read_to_string(&glossary).unwrap();
    text.push_str("\n## Cart {#cart-again}\n\nAliases: basket\n\nDefined twice on purpose.\n");
    std::fs::write(&glossary, text).unwrap();
    let out = corpus.kiwi(&["lint", ".", "--json"]);
    assert_eq!(out.status.code(), Some(1));
    let findings: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let rules: Vec<&str> = findings
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["rule"].as_str().unwrap())
        .collect();
    for rule in ["broken-link", "broken-reference", "duplicate-term"] {
        assert!(rules.contains(&rule), "{rule} missing in {rules:?}");
    }
}

#[test]
fn check_runs_key_checks_lint_and_policy_tests() {
    let corpus = Corpus::copy();
    let ok = corpus.json(&["check", ".", "--json"]);
    assert_eq!(ok["ok"], true, "{ok}");
    assert_eq!(ok["policy_failed"], 0);

    std::fs::write(
        corpus.root.join("adr/copy.md"),
        "---\nid: ADR-005\n---\n# A copy of an id\n",
    )
    .unwrap();
    let out = corpus.kiwi(&["check", ".", "--json"]);
    assert_eq!(out.status.code(), Some(1));
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["key_conflicts"][0]["key"], "adr-005", "{report}");
}

#[test]
fn policy_tests_pass_and_catch_a_bad_policy() {
    let corpus = Corpus::copy();
    let out = corpus.kiwi(&["policy", "test", "."]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
    assert!(String::from_utf8_lossy(&out.stdout).contains("27 passed, 0 failed"));
    let policy = corpus.root.join(".kiwi/policy.cedar");
    let mut text = std::fs::read_to_string(&policy).unwrap();
    text.push_str("\npermit (principal, action == Kiwi::Action::\"read\", resource);\n");
    std::fs::write(&policy, text).unwrap();
    assert_eq!(corpus.kiwi(&["policy", "test", "."]).status.code(), Some(1));
}

#[test]
fn malformed_governance_and_documents_stop_the_build() {
    let corpus = Corpus::copy();
    std::fs::write(corpus.root.join("KIWIOWNERS"), "* lable=internal\n").unwrap();
    let out = corpus.kiwi(&["build", "."]);
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("KIWIOWNERS"));
    let corpus = Corpus::copy();
    std::fs::write(corpus.root.join("bad.md"), "---\nacess: public\n---\n# Bad\n").unwrap();
    let out = corpus.kiwi(&["build", "."]);
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("bad.md"));
}

/// Runs `kiwi bench` on the example corpus with the suite's questions and `principals`,
/// without timings: its exit code and JSON report.
fn bench(principals: &Path) -> (Option<i32>, serde_json::Value) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let out = Command::new(KIWI)
        .arg("bench")
        .arg(fixture())
        .arg("--questions")
        .arg(root.join("bench/questions.yaml"))
        .arg("--principals")
        .arg(principals)
        .args(["--repeat", "0", "--json"])
        .output()
        .unwrap();
    let report = serde_json::from_slice(&out.stdout)
        .unwrap_or_else(|_| panic!("kiwi bench: {}", String::from_utf8_lossy(&out.stderr)));
    (out.status.code(), report)
}

#[test]
fn bench_holds_each_principal_to_what_it_may_read_and_its_canaries() {
    let suite = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../bench/principals.yaml");
    let (code, report) = bench(&suite);
    assert_eq!(code, Some(0));
    let principals = report["principals"].as_array().unwrap();
    assert_eq!(principals.len(), 7);
    for p in principals {
        assert!(p["checks"].as_u64().unwrap() > 0, "{p}");
        assert_eq!(p["leaks"], serde_json::json!([]), "{p}");
        assert_eq!(p["denied"], serde_json::json!([]), "{p}");
    }

    // Expectations the policy breaks: carl reads the public vision and not its restricted
    // section; `Halcyon` is only in that section, `marketplace` is in his view.
    let dir = tempfile::tempdir().unwrap();
    let wrong = dir.path().join("principals.yaml");
    std::fs::write(
        &wrong,
        "principals:\n  - principal: carl\n    client: claude-code\n    must_see: [\"vision#acquisition-targets\"]\n    must_not_see: [vision]\ncanaries:\n  - { word: Halcyon, section: \"vision#acquisition-targets\" }\n  - { word: marketplace, section: \"vision#mission\" }\n  - { word: Zyzzogeton, section: \"vision#mission\" }\n",
    )
    .unwrap();
    let (code, report) = bench(&wrong);
    assert_eq!(code, Some(1));
    let carl = &report["principals"][0];
    assert_eq!(carl["checks"], 2 + 4 + 1 + 1);
    assert_eq!(
        carl["leaks"],
        serde_json::json!(["must_not_see `vision` is readable"])
    );
    assert_eq!(
        carl["denied"],
        serde_json::json!([
            "must_see `vision#acquisition-targets` is not readable",
            "canary `Zyzzogeton` of `vision#mission`, which it reads, is not found"
        ])
    );
}
