//! A shard's bounded memory: a block cache in front of the host's [`BlockSource`] and
//! bounded caches of decoded rows.
//!
//! Segment reads are served from 64 KiB blocks kept in a cache of at most
//! [`BLOCK_CACHE_BYTES`]; a read of [`BYPASS_BYTES`] or more (a scan of codes, a long
//! postings list) goes straight to the host and is not kept. Decoded document and atom
//! rows are kept up to [`ROW_CACHE_BYTES`], estimated by their text. With the working
//! memory of one query, a shard stays within [`SHARD_MEMORY_BUDGET`].

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

use kiwi_core::segment::{AtomRow, DocRow};
use kiwi_core::{ContentId, KiwiError, Result};
use kiwi_index::RangeSource;

use crate::io::BlockSource;

/// The memory a shard may hold: its caches and one query's working set.
pub const SHARD_MEMORY_BUDGET: usize = 24 * 1024 * 1024;
/// The size of a cached block.
pub const BLOCK_BYTES: u64 = 64 * 1024;
/// The most bytes of blocks a shard keeps.
pub const BLOCK_CACHE_BYTES: usize = 12 * 1024 * 1024;
/// Reads at least this long bypass the cache.
pub const BYPASS_BYTES: u64 = 256 * 1024;
/// The most bytes of decoded rows a shard keeps.
pub const ROW_CACHE_BYTES: usize = 4 * 1024 * 1024;

/// The block cache: blocks by `(segment, block index)`, evicted in insertion order
/// once full.
pub struct CachedBlocks {
    inner: Box<dyn BlockSource>,
    /// A segment held in memory (a memtable's), served before `inner`.
    memory: RefCell<Option<(ContentId, Rc<Vec<u8>>)>>,
    blocks: RefCell<BlockMap>,
    reads: std::cell::Cell<u64>,
    requested: std::cell::Cell<u64>,
}

#[derive(Default)]
struct BlockMap {
    map: HashMap<(ContentId, u64), Rc<Vec<u8>>>,
    order: std::collections::VecDeque<(ContentId, u64)>,
    bytes: usize,
}

impl std::fmt::Debug for CachedBlocks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedBlocks")
            .field("bytes", &self.blocks.borrow().bytes)
            .finish()
    }
}

impl CachedBlocks {
    /// A cache in front of `inner`.
    pub fn new(inner: Box<dyn BlockSource>) -> Self {
        Self {
            inner,
            memory: RefCell::default(),
            blocks: RefCell::default(),
            reads: std::cell::Cell::new(0),
            requested: std::cell::Cell::new(0),
        }
    }

    /// Bytes read from the host so far.
    pub fn bytes_read(&self) -> u64 {
        self.reads.get()
    }

    /// Bytes the engine asked for so far, whether the cache or the host served them:
    /// what reading costs, apart from block rounding and the cache.
    pub fn bytes_requested(&self) -> u64 {
        self.requested.get()
    }

    /// Bytes of blocks held now.
    pub fn held(&self) -> usize {
        self.blocks.borrow().bytes
    }

    /// Serves segment `id` from `bytes` in memory from now on, in place of the one held
    /// before.
    pub fn set_memory(&self, id: ContentId, bytes: Rc<Vec<u8>>) {
        *self.memory.borrow_mut() = Some((id, bytes));
    }

    fn fetch(&self, segment: &ContentId, offset: u64, len: u64) -> Result<Vec<u8>> {
        if let Some((id, bytes)) = self.memory.borrow().as_ref()
            && id == segment
        {
            let start = usize::try_from(offset).map_err(|_| KiwiError::Corrupt("an offset".into()))?;
            let end = start
                .checked_add(usize::try_from(len).map_err(|_| KiwiError::Corrupt("a length".into()))?)
                .ok_or_else(|| KiwiError::Corrupt("a range".into()))?;
            return bytes
                .get(start..end)
                .map(<[u8]>::to_vec)
                .ok_or_else(|| KiwiError::Corrupt("a read past the memtable's end".into()));
        }
        let bytes = self.inner.read(segment, offset, len)?;
        if bytes.len() as u64 != len {
            return Err(KiwiError::Corrupt(format!(
                "the block source returned {} bytes for {len}",
                bytes.len()
            )));
        }
        self.reads.set(self.reads.get() + len);
        Ok(bytes.into_owned())
    }

    /// `len` bytes at `offset` read straight from the host, not kept: for scattered
    /// reads that would each pull a whole block into the cache.
    pub fn read_direct(&self, segment: &ContentId, offset: u64, len: u64) -> Result<Vec<u8>> {
        self.requested.set(self.requested.get() + len);
        self.fetch(segment, offset, len)
    }

    /// Block `index` (of [`BLOCK_BYTES`]) of segment `segment` of `size` bytes.
    pub fn block(&self, segment: &ContentId, size: u64, index: u64) -> Result<Rc<Vec<u8>>> {
        if let Some(block) = self.blocks.borrow().map.get(&(*segment, index)) {
            return Ok(Rc::clone(block));
        }
        let start = index * BLOCK_BYTES;
        let len = BLOCK_BYTES.min(size.saturating_sub(start));
        let block = Rc::new(self.fetch(segment, start, len)?);
        let mut cache = self.blocks.borrow_mut();
        while cache.bytes + block.len() > BLOCK_CACHE_BYTES {
            let Some(oldest) = cache.order.pop_front() else {
                break;
            };
            if let Some(evicted) = cache.map.remove(&oldest) {
                cache.bytes -= evicted.len();
            }
        }
        cache.bytes += block.len();
        cache.order.push_back((*segment, index));
        cache.map.insert((*segment, index), Rc::clone(&block));
        Ok(block)
    }

    /// `len` bytes at `offset` of segment `segment` of `size` bytes.
    pub fn read(&self, segment: &ContentId, size: u64, offset: u64, len: u64) -> Result<Vec<u8>> {
        let end = offset
            .checked_add(len)
            .filter(|end| *end <= size)
            .ok_or_else(|| KiwiError::Corrupt(format!("range {offset}+{len} is past the segment's end")))?;
        self.requested.set(self.requested.get() + len);
        if len >= BYPASS_BYTES {
            return self.fetch(segment, offset, len);
        }
        let mut out = Vec::with_capacity(len as usize);
        let mut at = offset;
        while at < end {
            let index = at / BLOCK_BYTES;
            let block = self.block(segment, size, index)?;
            let start = (at - index * BLOCK_BYTES) as usize;
            let stop = ((end - index * BLOCK_BYTES).min(block.len() as u64)) as usize;
            let part = block
                .get(start..stop)
                .ok_or_else(|| KiwiError::Corrupt("a block is shorter than its range".into()))?;
            out.extend_from_slice(part);
            at += part.len() as u64;
            if part.is_empty() {
                return Err(KiwiError::Corrupt("a block is empty".into()));
            }
        }
        Ok(out)
    }
}

/// One segment of a [`CachedBlocks`], as a [`RangeSource`].
#[derive(Clone)]
pub struct CachedSegment {
    blocks: Rc<CachedBlocks>,
    id: ContentId,
    size: u64,
}

impl CachedSegment {
    /// Segment `id` of `size` bytes.
    pub fn new(blocks: Rc<CachedBlocks>, id: ContentId, size: u64) -> Self {
        Self { blocks, id, size }
    }
}

impl std::fmt::Debug for CachedSegment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedSegment").field("id", &self.id).finish()
    }
}

impl RangeSource<'static> for CachedSegment {
    fn read(&self, offset: u64, len: u64) -> Result<Cow<'static, [u8]>> {
        Ok(Cow::Owned(self.blocks.read(&self.id, self.size, offset, len)?))
    }
}

/// Decoded rows by `(segment, index)`, dropped together once their estimated size
/// passes [`ROW_CACHE_BYTES`].
#[derive(Debug, Default)]
pub struct RowCache {
    docs: BTreeMap<(u32, u32), Rc<DocRow>>,
    atoms: HashMap<(u32, u32), Rc<AtomRow>>,
    bytes: usize,
}

impl RowCache {
    fn make_room(&mut self, more: usize) {
        if self.bytes + more > ROW_CACHE_BYTES {
            self.docs.clear();
            self.atoms.clear();
            self.bytes = 0;
        }
    }

    /// Drops every row of `segment` (its bytes changed).
    pub fn forget_segment(&mut self, segment: u32) {
        self.docs.retain(|key, _| key.0 != segment);
        self.atoms.retain(|key, _| key.0 != segment);
    }

    /// A cached document row.
    pub fn doc(&self, key: (u32, u32)) -> Option<Rc<DocRow>> {
        self.docs.get(&key).cloned()
    }

    /// Keeps a document row.
    pub fn put_doc(&mut self, key: (u32, u32), row: Rc<DocRow>) {
        let size = 96
            + row.path.len()
            + row.title.len()
            + row.blob.len()
            + row.compile_key.len()
            + row.meta.tags.iter().map(String::len).sum::<usize>()
            + row.meta.summary.as_ref().map_or(0, String::len);
        self.make_room(size);
        self.bytes += size;
        self.docs.insert(key, row);
    }

    /// A cached atom row.
    pub fn atom(&self, key: (u32, u32)) -> Option<Rc<AtomRow>> {
        self.atoms.get(&key).cloned()
    }

    /// Keeps an atom row.
    pub fn put_atom(&mut self, key: (u32, u32), row: Rc<AtomRow>) {
        let size = 96
            + row.id.len()
            + row.anchor.len()
            + row.title.len()
            + row.l0.len()
            + row.l1.len()
            + row.aliases.iter().map(String::len).sum::<usize>();
        self.make_room(size);
        self.bytes += size;
        self.atoms.insert(key, row);
    }
}
