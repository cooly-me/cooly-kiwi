//! What the engine asks of its host: segment bytes by range, and a compile cache. Both
//! are synchronous; the host backs them with its storage (SQLite in a shard, a blob
//! store, a directory, memory).

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::BTreeMap;

use kiwi_core::{ContentId, KiwiError, Result};
use kiwi_index::RangeSource;

/// Reads ranges of stored segments.
pub trait BlockSource {
    /// `len` bytes at `offset` of segment `segment`.
    fn read(&self, segment: &ContentId, offset: u64, len: u64) -> Result<Cow<'_, [u8]>>;
}

impl<T: BlockSource + ?Sized> BlockSource for std::rc::Rc<T> {
    fn read(&self, segment: &ContentId, offset: u64, len: u64) -> Result<Cow<'_, [u8]>> {
        (**self).read(segment, offset, len)
    }
}

/// Segments held in memory, by id.
#[derive(Debug, Default, Clone)]
pub struct MemoryBlocks {
    segments: BTreeMap<ContentId, Vec<u8>>,
}

impl MemoryBlocks {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a segment under its content address.
    pub fn insert(&mut self, bytes: Vec<u8>) -> ContentId {
        let id = ContentId::of(&bytes);
        self.segments.insert(id, bytes);
        id
    }

    /// A segment's bytes.
    pub fn get(&self, id: &ContentId) -> Option<&[u8]> {
        self.segments.get(id).map(Vec::as_slice)
    }

    /// Removes every segment not in `keep`.
    pub fn retain(&mut self, keep: &[ContentId]) {
        self.segments.retain(|id, _| keep.contains(id));
    }

    /// The number of segments held.
    pub fn len(&self) -> usize {
        self.segments.len()
    }

    /// Whether no segment is held.
    pub fn is_empty(&self) -> bool {
        self.segments.is_empty()
    }
}

impl BlockSource for MemoryBlocks {
    fn read(&self, segment: &ContentId, offset: u64, len: u64) -> Result<Cow<'_, [u8]>> {
        let bytes = self
            .segments
            .get(segment)
            .ok_or_else(|| KiwiError::InvalidInput(format!("segment {segment} is not available")))?;
        bytes.as_slice().read(offset, len)
    }
}

/// One segment of a [`BlockSource`], as a [`RangeSource`].
#[derive(Clone, Copy)]
pub struct SegmentRange<'s> {
    blocks: &'s dyn BlockSource,
    id: ContentId,
}

impl<'s> SegmentRange<'s> {
    /// Segment `id` of `blocks`.
    pub fn new(blocks: &'s dyn BlockSource, id: ContentId) -> Self {
        Self { blocks, id }
    }
}

impl std::fmt::Debug for SegmentRange<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SegmentRange").field("id", &self.id).finish()
    }
}

impl<'s> RangeSource<'s> for SegmentRange<'s> {
    fn read(&self, offset: u64, len: u64) -> Result<Cow<'s, [u8]>> {
        self.blocks.read(&self.id, offset, len)
    }
}

/// The compile cache: compiled documents by compile key, shared by every build, check
/// and proposal of a deployment.
pub trait CompileCache {
    /// The compiled document stored under `key`.
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>>;
    /// Stores a compiled document under `key`. A cache that cannot store only costs
    /// the next compile of the same document.
    fn put(&self, key: &str, bytes: &[u8]) -> Result<()>;
}

/// A compile cache in memory.
#[derive(Debug, Default)]
pub struct MemoryCache {
    entries: RefCell<BTreeMap<String, Vec<u8>>>,
}

impl MemoryCache {
    /// An empty cache.
    pub fn new() -> Self {
        Self::default()
    }

    /// The number of entries.
    pub fn len(&self) -> usize {
        self.entries.borrow().len()
    }

    /// Whether the cache is empty.
    pub fn is_empty(&self) -> bool {
        self.entries.borrow().is_empty()
    }
}

impl CompileCache for MemoryCache {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.entries.borrow().get(key).cloned())
    }

    fn put(&self, key: &str, bytes: &[u8]) -> Result<()> {
        self.entries.borrow_mut().insert(key.to_owned(), bytes.to_vec());
        Ok(())
    }
}
