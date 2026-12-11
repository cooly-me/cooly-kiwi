//! The local blob directory a native build writes to:
//!
//! ```text
//! <store>/segments/<id>    segment bytes, by content address
//! <store>/manifests/<id>   manifest bytes, by content address
//! <store>/cache/<key>      compiled documents, by compile key
//! <store>/HEAD             the id of the served manifest
//! <store>/lock             held while a build writes
//! ```
//!
//! Blobs are written through a temporary file and a rename, the manifest after its
//! segments and `HEAD` last, so a reader never sees a manifest whose segments are
//! missing. The store keeps the served snapshot: older manifests, the segments only
//! they use and cache entries the served snapshot does not use are removed after each
//! build.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use kiwi_core::ContentId;
use kiwi_core::manifest::Manifest;
use kiwi_engine::{CompileCache, MemoryBlocks};

/// A store directory.
#[derive(Debug, Clone)]
pub struct Store {
    dir: PathBuf,
}

/// The store's write lock, released when dropped.
#[derive(Debug)]
pub struct Lock {
    path: PathBuf,
}

impl Drop for Lock {
    fn drop(&mut self) {
        // Best effort: a lock file left behind is reported by the next build.
        let _ = std::fs::remove_file(&self.path);
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("a store path has a parent")?;
    std::fs::create_dir_all(dir).with_context(|| dir.display().to_string())?;
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, bytes).with_context(|| tmp.display().to_string())?;
    std::fs::rename(&tmp, path).with_context(|| path.display().to_string())?;
    Ok(())
}

impl Store {
    /// The store at `dir`.
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    /// Takes the write lock.
    pub fn lock(&self) -> Result<Lock> {
        std::fs::create_dir_all(&self.dir).with_context(|| self.dir.display().to_string())?;
        let path = self.dir.join("lock");
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(_) => Ok(Lock { path }),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => bail!(
                "{} is held by another build (remove it if no build is running)",
                path.display()
            ),
            Err(e) => Err(e).with_context(|| path.display().to_string()),
        }
    }

    /// The served manifest, if any.
    pub fn head(&self) -> Result<Option<Manifest>> {
        let head = self.dir.join("HEAD");
        let id = match std::fs::read_to_string(&head) {
            Ok(id) => id,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).with_context(|| head.display().to_string()),
        };
        let id = ContentId::from_hex(id.trim())?;
        let path = self.dir.join("manifests").join(id.to_hex());
        let bytes = std::fs::read(&path).with_context(|| path.display().to_string())?;
        if ContentId::of(&bytes) != id {
            bail!("{} does not match its name", path.display());
        }
        Ok(Some(Manifest::decode(&bytes)?))
    }

    /// The segments of `manifest`, read into memory and checked against their ids.
    pub fn blocks(&self, manifest: Option<&Manifest>) -> Result<MemoryBlocks> {
        let mut blocks = MemoryBlocks::new();
        for segment in manifest.map(|m| m.segments.as_slice()).unwrap_or_default() {
            let path = self.dir.join("segments").join(segment.id.to_hex());
            let bytes = std::fs::read(&path).with_context(|| path.display().to_string())?;
            if blocks.insert(bytes) != segment.id {
                bail!("{} does not match its name", path.display());
            }
        }
        Ok(blocks)
    }

    /// Writes segments, then the manifest, then moves `HEAD`, then removes what the new
    /// snapshot no longer uses.
    pub fn publish(
        &self,
        segments: &[(ContentId, Vec<u8>)],
        manifest: &Manifest,
        bytes: &[u8],
    ) -> Result<ContentId> {
        for (id, segment) in segments {
            write_atomic(&self.dir.join("segments").join(id.to_hex()), segment)?;
        }
        let id = ContentId::of(bytes);
        write_atomic(&self.dir.join("manifests").join(id.to_hex()), bytes)?;
        write_atomic(&self.dir.join("HEAD"), format!("{}\n", id.to_hex()).as_bytes())?;
        let segments: BTreeSet<String> = manifest.segments.iter().map(|s| s.id.to_hex()).collect();
        let keys: BTreeSet<String> = manifest.docs.iter().map(|d| d.compile_key.clone()).collect();
        let manifests = BTreeSet::from([id.to_hex()]);
        for (dir, keep) in [
            ("segments", &segments),
            ("manifests", &manifests),
            ("cache", &keys),
        ] {
            let Ok(entries) = std::fs::read_dir(self.dir.join(dir)) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !keep.contains(&name) {
                    // Best effort: an entry left behind only costs disk space.
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Ok(id)
    }

    /// The compile cache of the store.
    pub fn cache(&self) -> DirCache {
        DirCache {
            dir: self.dir.join("cache"),
        }
    }
}

/// The compile cache in `<store>/cache`.
#[derive(Debug, Clone)]
pub struct DirCache {
    dir: PathBuf,
}

impl CompileCache for DirCache {
    fn get(&self, key: &str) -> kiwi_core::Result<Option<Vec<u8>>> {
        if !key.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(None);
        }
        Ok(std::fs::read(self.dir.join(key)).ok())
    }

    fn put(&self, key: &str, bytes: &[u8]) -> kiwi_core::Result<()> {
        if key.chars().all(|c| c.is_ascii_hexdigit()) {
            // A cache entry that cannot be written costs only the next compile.
            let _ = write_atomic(&self.dir.join(key), bytes);
        }
        Ok(())
    }
}

/// A compile cache that stores nothing, for checks that must not write.
#[derive(Debug, Clone)]
pub struct ReadOnlyCache(pub DirCache);

impl CompileCache for ReadOnlyCache {
    fn get(&self, key: &str) -> kiwi_core::Result<Option<Vec<u8>>> {
        self.0.get(key)
    }

    fn put(&self, _: &str, _: &[u8]) -> kiwi_core::Result<()> {
        Ok(())
    }
}
