//! Where a corpus comes from: a Git commit (the source of truth) or a directory.
//!
//! A Git source reads blobs straight from the commit's tree, without a checkout, and
//! pins the snapshot to the commit hash and date. A directory source reads the working
//! files and pins the snapshot to a hash of their content, dated today. Either way a
//! file is named by its Git blob id, so a document has the same compile key whichever
//! way it is read, and compiles once.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use kiwi_core::date;
use kiwi_core::manifest::SourceKind;
use kiwi_engine::TreeEntry;
use kiwi_engine::governance::{is_document, is_governance};

/// A file of a snapshot: its blob id and its bytes.
#[derive(Debug, Clone)]
pub struct File {
    /// The blob id.
    pub blob: String,
    /// The bytes.
    pub bytes: Vec<u8>,
}

/// A corpus snapshot.
#[derive(Debug, Clone)]
pub struct Snapshot {
    /// Git or directory.
    pub kind: SourceKind,
    /// The commit hash, or `dir:<hash>`.
    pub commit: String,
    /// The snapshot date (`YYYY-MM-DD`): the commit date, or today for a directory.
    pub as_of: String,
    /// The documents and governance files, by path relative to the corpus root.
    pub files: BTreeMap<String, File>,
}

impl Snapshot {
    /// The tree the planner reads.
    pub fn tree(&self) -> Vec<TreeEntry> {
        self.files
            .iter()
            .map(|(path, file)| TreeEntry {
                path: path.clone(),
                blob: file.blob.clone(),
            })
            .collect()
    }
}

/// How to read the corpus.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceMode {
    /// Git when the corpus is inside a repository, else the directory.
    Auto,
    /// The directory, even inside a repository (uncommitted changes included).
    Worktree,
    /// A Git revision (`HEAD`, a branch, a commit).
    Git(String),
}

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

fn wanted(rel: &str) -> bool {
    is_document(rel) || is_governance(rel)
}

/// Today's date, from the system clock.
pub fn today() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    date::from_unix(seconds)
}

/// Reads a snapshot of the corpus at `root`.
pub fn read(root: &Path, mode: &SourceMode) -> Result<Snapshot> {
    match mode {
        SourceMode::Worktree => read_dir(root),
        SourceMode::Git(rev) => read_git(root, rev),
        SourceMode::Auto => match gix::discover(root) {
            Ok(_) => read_git(root, "HEAD"),
            Err(_) => read_dir(root),
        },
    }
}

/// Reads the working files under `root`.
pub fn read_dir(root: &Path) -> Result<Snapshot> {
    let mut files = BTreeMap::new();
    walk(root, root, &mut files)?;
    let mut hasher = blake3::Hasher::new();
    for (path, file) in &files {
        hasher.update(path.as_bytes());
        hasher.update(&(file.bytes.len() as u64).to_le_bytes());
        hasher.update(&file.bytes);
    }
    let hash = hasher.finalize().to_hex();
    Ok(Snapshot {
        kind: SourceKind::Directory,
        commit: format!("dir:{}", &hash[..16]),
        as_of: today(),
        files,
    })
}

fn walk(root: &Path, dir: &Path, files: &mut BTreeMap<String, File>) -> Result<()> {
    let entries = std::fs::read_dir(dir).with_context(|| dir.display().to_string())?;
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry in entries {
        paths.push(entry.with_context(|| dir.display().to_string())?.path());
    }
    paths.sort();
    for path in paths {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let meta = std::fs::symlink_metadata(&path).with_context(|| path.display().to_string())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if name == ".git" || name == "target" || name == "node_modules" {
                continue;
            }
            walk(root, &path, files)?;
            continue;
        }
        let rel = relative(root, &path)?;
        if !wanted(&rel) {
            continue;
        }
        if meta.len() > MAX_FILE_BYTES {
            bail!("{}: file larger than 8 MiB", path.display());
        }
        let bytes = std::fs::read(&path).with_context(|| path.display().to_string())?;
        let blob = gix::objs::compute_hash(gix::hash::Kind::Sha1, gix::objs::Kind::Blob, &bytes)
            .context("hashing a blob")?
            .to_string();
        files.insert(rel, File { blob, bytes });
    }
    Ok(())
}

fn relative(root: &Path, path: &Path) -> Result<String> {
    let rel = path
        .strip_prefix(root)
        .with_context(|| path.display().to_string())?;
    let parts: Vec<&str> = rel
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| anyhow!("{}: path is not valid UTF-8", path.display()))?;
    Ok(parts.join("/"))
}

/// Reads the corpus at `root` from Git revision `rev`, without a checkout.
pub fn read_git(root: &Path, rev: &str) -> Result<Snapshot> {
    let root = root.canonicalize().with_context(|| root.display().to_string())?;
    let repo = gix::discover(&root).context("git")?;
    let workdir = repo
        .workdir()
        .ok_or_else(|| anyhow!("bare repositories need a work tree path"))?
        .canonicalize()
        .context("git work tree")?;
    let prefix = relative(&workdir, &root)?;
    let commit = repo
        .rev_parse_single(rev)
        .with_context(|| format!("revision `{rev}`"))?
        .object()
        .context("git")?
        .peel_to_commit()
        .context("git")?;
    let seconds = commit.time().context("git")?.seconds;
    let commit_id = commit.id().to_string();
    let tree = commit.tree().context("git")?;
    let subtree = if prefix.is_empty() {
        tree
    } else {
        tree.lookup_entry_by_path(&prefix)
            .context("git")?
            .ok_or_else(|| anyhow!("`{prefix}` is not in commit {commit_id}"))?
            .object()
            .context("git")?
            .peel_to_tree()
            .context("git")?
    };
    let records = subtree.traverse().breadthfirst.files().context("git")?;
    let mut files = BTreeMap::new();
    for record in records {
        if !record.mode.is_blob() {
            continue;
        }
        let rel = record.filepath.to_string();
        if !wanted(&rel) {
            continue;
        }
        let object = repo.find_object(record.oid).context("git")?;
        if object.data.len() as u64 > MAX_FILE_BYTES {
            bail!("{rel}: file larger than 8 MiB");
        }
        files.insert(
            rel,
            File {
                blob: record.oid.to_string(),
                bytes: object.data.clone(),
            },
        );
    }
    Ok(Snapshot {
        kind: SourceKind::Git,
        commit: commit_id,
        as_of: date::from_unix(seconds),
        files,
    })
}
