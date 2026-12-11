//! `kiwi`: the native authoring CLI. Builds, lints and checks a corpus from a directory
//! or a Git commit into a local blob directory, runs the policy's unit tests, answers
//! tool calls on the built snapshot, and runs Kiwi-Bench.

mod bench;
mod query;
mod source;
mod store;

use std::path::PathBuf;

use anyhow::{Result, bail};
use clap::{Args, Parser, Subcommand};
use kiwi_core::manifest::{Manifest, MergePolicy};
use kiwi_core::model::{Finding, Severity};
use kiwi_engine::governance::{EmbedderSpec, Governance, POLICY_TESTS, is_governance};
use kiwi_engine::{Built, Commit, CompileCache, EngineError, KeyConflict, build_embedded};
use kiwi_policy::policytest;
use serde::Serialize;

use crate::source::{Snapshot, SourceMode};
use crate::store::{ReadOnlyCache, Store};

#[global_allocator]
static ALLOCATOR: bench::CountingAlloc = bench::CountingAlloc;

#[derive(Parser)]
#[command(
    name = "kiwi",
    version,
    about = "Kiwi: build, lint and check a governed knowledge corpus"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Args, Clone, Debug)]
struct SourceArgs {
    /// The corpus directory (Markdown in a Git repository, or a plain directory).
    #[arg(default_value = ".")]
    corpus: PathBuf,
    /// Read the working files instead of the committed tree.
    #[arg(long, conflicts_with = "rev")]
    worktree: bool,
    /// Read this Git revision (default HEAD when the corpus is in a repository).
    #[arg(long)]
    rev: Option<String>,
    /// The local blob directory (default <corpus>/.kiwi/build).
    #[arg(long)]
    store: Option<PathBuf>,
    /// The snapshot date `YYYY-MM-DD` review deadlines are checked against (default
    /// the commit's date, or today for a directory).
    #[arg(long)]
    as_of: Option<String>,
    /// Print JSON.
    #[arg(long)]
    json: bool,
    /// Embed passages with this embedder (`hash`: the deterministic stand-in that needs
    /// no model), governed by the policy as the local plugin `plugin:hash`.
    #[arg(long, value_parser = ["hash"])]
    embedder: Option<String>,
}

impl SourceArgs {
    fn mode(&self) -> SourceMode {
        match (&self.rev, self.worktree) {
            (Some(rev), _) => SourceMode::Git(rev.clone()),
            (None, true) => SourceMode::Worktree,
            (None, false) => SourceMode::Auto,
        }
    }

    fn store(&self) -> Store {
        Store::new(
            self.store
                .clone()
                .unwrap_or_else(|| self.corpus.join(".kiwi/build")),
        )
    }

    fn snapshot(&self) -> Result<Snapshot> {
        let mut snapshot = source::read(&self.corpus, &self.mode())?;
        if let Some(as_of) = &self.as_of {
            if !kiwi_core::date::is_date(as_of) {
                bail!("--as-of `{as_of}` is not YYYY-MM-DD");
            }
            snapshot.as_of = as_of.clone();
        }
        Ok(snapshot)
    }
}

#[derive(Subcommand)]
enum Command {
    /// Build the snapshot incrementally into the store, which then serves it.
    Build(SourceArgs),
    /// Print the snapshot's lint findings (exit code 1 on errors).
    Lint(SourceArgs),
    /// Check a snapshot as a pull-request check does: it compiles, its ids are unique,
    /// it has no lint errors and the policy passes its tests (exit code 1 otherwise).
    Check(SourceArgs),
    /// Policy commands.
    Policy {
        #[command(subcommand)]
        command: PolicyCommand,
    },
    /// Answer a tool call on the store's snapshot as a principal would get it.
    Query(query::QueryArgs),
    /// Kiwi-Bench: search quality on a corpus and its questions, latency and shard
    /// memory at synthetic scale points, checked against a baseline.
    Bench(bench::BenchArgs),
}

#[derive(Subcommand)]
enum PolicyCommand {
    /// Run `.kiwi/policy.tests.yaml` against `.kiwi/policy.cedar` and `principals.yaml`.
    Test(SourceArgs),
}

fn main() {
    let cli = Cli::parse();
    let outcome = match cli.command {
        Command::Build(args) => cmd_build(&args),
        Command::Lint(args) => cmd_lint(&args),
        Command::Check(args) => cmd_check(&args),
        Command::Policy {
            command: PolicyCommand::Test(args),
        } => cmd_policy_test(&args),
        Command::Query(args) => query::run(&args),
        Command::Bench(args) => bench::run(&args),
    };
    match outcome {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("kiwi: {error:#}");
            std::process::exit(2);
        }
    }
}

/// Builds `snapshot` on top of the store's served snapshot, without writing it.
fn build_snapshot(
    snapshot: &Snapshot,
    store: &Store,
    cache: &dyn CompileCache,
    embedder: Option<&str>,
) -> Result<Built> {
    let previous: Option<Manifest> = store.head()?;
    let blocks = store.blocks(previous.as_ref())?;
    let fetch = |path: &str| -> kiwi_engine::Result<Vec<u8>> {
        snapshot
            .files
            .get(path)
            .map(|f| f.bytes.clone())
            .ok_or_else(|| EngineError::Invalid(format!("{path} is not in the snapshot")))
    };
    let commit = Commit {
        source: snapshot.kind,
        commit: snapshot.commit.clone(),
        as_of: snapshot.as_of.clone(),
        tree: snapshot.tree(),
        fetch: &fetch,
        records: None,
        embedder: embedder_spec(embedder),
    };
    Ok(build_embedded(
        previous.as_ref(),
        &blocks,
        cache,
        commit,
        &hash_embed_all,
        MergePolicy::default(),
    )?)
}

/// The embedder a `--embedder` names.
pub(crate) fn embedder_spec(name: Option<&str>) -> Option<EmbedderSpec> {
    name.map(|name| EmbedderSpec {
        name: name.to_owned(),
        model: kiwi_engine::query::embed::HASH_MODEL.to_owned(),
        dims: kiwi_index::DIMS as u32,
        network: false,
    })
}

/// The hash embedder over many texts.
pub(crate) fn hash_embed_all(texts: &[String]) -> Vec<Vec<f32>> {
    texts
        .iter()
        .map(|t| kiwi_engine::query::embed::hash_embed(t))
        .collect()
}

#[derive(Serialize)]
struct BuildOutput {
    commit: String,
    manifest: String,
    docs: usize,
    atoms: u64,
    classes: usize,
    segments: usize,
    compiled: usize,
    cached: usize,
    reused: usize,
    full: bool,
    merged: bool,
    errors: usize,
    warnings: usize,
    lint_added: usize,
    lint_removed: usize,
}

fn counts(findings: &[Finding]) -> (usize, usize) {
    let errors = findings.iter().filter(|f| f.severity == Severity::Error).count();
    (errors, findings.len() - errors)
}

fn cmd_build(args: &SourceArgs) -> Result<i32> {
    let snapshot = args.snapshot()?;
    let store = args.store();
    let _lock = store.lock()?;
    let built = build_snapshot(&snapshot, &store, &store.cache(), args.embedder.as_deref())?;
    let id = store.publish(&built.segments, &built.manifest, &built.manifest_bytes)?;
    let (errors, warnings) = counts(&built.manifest.lint);
    let out = BuildOutput {
        commit: built.manifest.commit.clone(),
        manifest: id.to_hex(),
        docs: built.manifest.docs.len(),
        atoms: built.manifest.atoms(),
        classes: built.manifest.classes.len(),
        segments: built.manifest.segments.len(),
        compiled: built.counts.compiled,
        cached: built.counts.cached,
        reused: built.counts.reused,
        full: built.counts.full,
        merged: built.counts.merged,
        errors,
        warnings,
        lint_added: built.assembled.lint.added.len(),
        lint_removed: built.assembled.lint.removed.len(),
    };
    if args.json {
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        println!(
            "built {} ({} documents, {} atoms, {} classes) into {} segment(s): {} compiled, {} cached, {} unchanged{}; lint: {} error(s), {} warning(s); manifest {}",
            out.commit,
            out.docs,
            out.atoms,
            out.classes,
            out.segments,
            out.compiled,
            out.cached,
            out.reused,
            if out.merged { ", deltas merged" } else { "" },
            out.errors,
            out.warnings,
            &out.manifest[..16],
        );
    }
    Ok(0)
}

fn print_findings(findings: &[Finding], json: bool) -> Result<()> {
    if json {
        #[derive(Serialize)]
        struct Out<'a> {
            severity: Severity,
            rule: &'a str,
            id: &'a str,
            message: &'a str,
        }
        let out: Vec<Out<'_>> = findings
            .iter()
            .map(|f| Out {
                severity: f.severity,
                rule: &f.rule,
                id: &f.id,
                message: &f.message,
            })
            .collect();
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        for f in findings {
            let severity = match f.severity {
                Severity::Error => "error",
                Severity::Warning => "warning",
            };
            println!("{severity} [{}] {}: {}", f.rule, f.id, f.message);
        }
    }
    Ok(())
}

fn cmd_lint(args: &SourceArgs) -> Result<i32> {
    let snapshot = args.snapshot()?;
    let store = args.store();
    let built = build_snapshot(
        &snapshot,
        &store,
        &ReadOnlyCache(store.cache()),
        args.embedder.as_deref(),
    )?;
    print_findings(&built.manifest.lint, args.json)?;
    let (errors, warnings) = counts(&built.manifest.lint);
    if !args.json {
        eprintln!("{errors} error(s), {warnings} warning(s)");
    }
    Ok(i32::from(errors > 0))
}

fn governance(snapshot: &Snapshot) -> Result<Governance> {
    let files = snapshot
        .files
        .iter()
        .filter(|(path, _)| is_governance(path))
        .map(|(path, file)| (path.clone(), file.bytes.clone()))
        .collect();
    Ok(Governance::parse(files)?)
}

/// Runs the policy tests: `(passed, failed)`, printing each failure unless `quiet`.
fn policy_tests(governance: &Governance, quiet: bool) -> Result<Option<(usize, usize)>> {
    let Some(tests) = &governance.tests else {
        return Ok(None);
    };
    let Some(gate) = &governance.gate else {
        bail!("{POLICY_TESTS} has tests but there is no policy");
    };
    let results = policytest::run(gate, tests)?;
    let mut failed = 0;
    for result in &results {
        if !result.passed {
            failed += 1;
            if !quiet {
                println!(
                    "FAIL {}: expected {}, got {}",
                    result.name, result.expected, result.actual
                );
            }
        }
    }
    Ok(Some((results.len() - failed, failed)))
}

fn cmd_policy_test(args: &SourceArgs) -> Result<i32> {
    let snapshot = args.snapshot()?;
    let governance = governance(&snapshot)?;
    match policy_tests(&governance, false)? {
        None => {
            println!("no {POLICY_TESTS}");
            Ok(0)
        }
        Some((passed, failed)) => {
            println!("{passed} passed, {failed} failed");
            Ok(i32::from(failed > 0))
        }
    }
}

#[derive(Serialize)]
struct CheckOutput {
    ok: bool,
    commit: String,
    build_error: Option<String>,
    key_conflicts: Vec<KeyConflict>,
    lint_errors: usize,
    lint_warnings: usize,
    policy_passed: Option<usize>,
    policy_failed: Option<usize>,
}

fn cmd_check(args: &SourceArgs) -> Result<i32> {
    let snapshot = args.snapshot()?;
    let store = args.store();
    let mut out = CheckOutput {
        ok: true,
        commit: snapshot.commit.clone(),
        build_error: None,
        key_conflicts: Vec::new(),
        lint_errors: 0,
        lint_warnings: 0,
        policy_passed: None,
        policy_failed: None,
    };
    match build_snapshot(
        &snapshot,
        &store,
        &ReadOnlyCache(store.cache()),
        args.embedder.as_deref(),
    ) {
        Ok(built) => {
            let (errors, warnings) = counts(&built.manifest.lint);
            out.lint_errors = errors;
            out.lint_warnings = warnings;
            if !args.json {
                let errors: Vec<Finding> = built
                    .manifest
                    .lint
                    .iter()
                    .filter(|f| f.severity == Severity::Error)
                    .cloned()
                    .collect();
                print_findings(&errors, false)?;
            }
        }
        Err(error) => match error.downcast::<EngineError>() {
            Ok(EngineError::KeyConflicts(conflicts)) => out.key_conflicts = conflicts,
            Ok(other) => out.build_error = Some(other.to_string()),
            Err(other) => out.build_error = Some(format!("{other:#}")),
        },
    }
    match governance(&snapshot).and_then(|g| policy_tests(&g, args.json)) {
        Ok(Some((passed, failed))) => {
            out.policy_passed = Some(passed);
            out.policy_failed = Some(failed);
        }
        Ok(None) => {}
        Err(error) => {
            out.build_error.get_or_insert(format!("{error:#}"));
        }
    }
    out.ok = out.build_error.is_none()
        && out.key_conflicts.is_empty()
        && out.lint_errors == 0
        && out.policy_failed.unwrap_or(0) == 0;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        if let Some(error) = &out.build_error {
            println!("build: {error}");
        }
        for conflict in &out.key_conflicts {
            println!("duplicate id: {conflict}");
        }
        println!(
            "{}: {} lint error(s), {} warning(s){}",
            if out.ok { "ok" } else { "failed" },
            out.lint_errors,
            out.lint_warnings,
            match (out.policy_passed, out.policy_failed) {
                (Some(p), Some(f)) => format!("; policy tests: {p} passed, {f} failed"),
                _ => String::new(),
            }
        );
    }
    Ok(i32::from(!out.ok))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_line_is_well_formed() {
        use clap::CommandFactory;
        Cli::command().debug_assert();
    }
}
