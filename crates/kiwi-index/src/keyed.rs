//! A table of records keyed by string, readable by range: a lookup reads a few small
//! ranges, never the whole table.
//!
//! ```text
//! entries      u32
//! blocks       u32
//! index bytes  u64
//! index        record table: the first key of each block
//! blocks       record table: each block, up to 64 entries of (key string, record bytes)
//! ```
//!
//! Keys are in byte order. A lookup binary-searches the index one key at a time (two
//! small reads each), then reads the one block that may hold the key. The postings,
//! keys and reverse-edge sections are such tables.

use std::borrow::Cow;

use kiwi_core::codec::{Reader, RecordTable, RecordTableWriter, Writer};
use kiwi_core::{KiwiError, Result};

/// Entries per block.
pub const BLOCK_ENTRIES: usize = 64;

const HEADER: u64 = 16;

/// Builds a keyed table from records pushed in strictly increasing key order.
#[derive(Debug, Default)]
pub struct KeyedTableWriter {
    entries: u32,
    index: RecordTableWriter,
    blocks: RecordTableWriter,
    block: Writer,
    in_block: usize,
    last: Option<String>,
}

impl KeyedTableWriter {
    /// An empty table.
    pub fn new() -> Self {
        Self {
            index: RecordTableWriter::new(),
            blocks: RecordTableWriter::new(),
            ..Self::default()
        }
    }

    /// Appends the record of `key`, which must sort after every key pushed before.
    pub fn push(&mut self, key: &str, record: &[u8]) -> Result<()> {
        if self.last.as_deref().is_some_and(|last| last >= key) {
            return Err(KiwiError::InvalidInput(format!("key `{key}` is out of order")));
        }
        if self.in_block == 0 {
            self.index.push(key.as_bytes())?;
        }
        self.block.str(key);
        self.block.bytes(record);
        self.in_block += 1;
        self.entries = self
            .entries
            .checked_add(1)
            .ok_or_else(|| KiwiError::InvalidInput("a keyed table exceeds 4 billion entries".into()))?;
        if self.in_block == BLOCK_ENTRIES {
            self.flush()?;
        }
        self.last = Some(key.to_owned());
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        if self.in_block > 0 {
            let block = std::mem::take(&mut self.block).into_bytes();
            self.blocks.push(&block)?;
            self.in_block = 0;
        }
        Ok(())
    }

    /// The table's bytes.
    pub fn finish(mut self) -> Result<Vec<u8>> {
        self.flush()?;
        let index = std::mem::take(&mut self.index).finish();
        let blocks = std::mem::take(&mut self.blocks).finish();
        let block_count = RecordTable::parse(&blocks)?.len() as u32;
        let mut w = Writer::with_capacity(HEADER as usize + index.len() + blocks.len());
        w.u32(self.entries);
        w.u32(block_count);
        w.u64(index.len() as u64);
        w.raw(&index);
        w.raw(&blocks);
        Ok(w.into_bytes())
    }
}

fn u32_at(bytes: &[u8], at: usize) -> Result<u32> {
    let slot = bytes
        .get(
            at..at
                .checked_add(4)
                .ok_or_else(|| KiwiError::Corrupt("an offset".into()))?,
        )
        .ok_or_else(|| KiwiError::Corrupt("a u32 is out of range".into()))?;
    let mut out = [0u8; 4];
    out.copy_from_slice(slot);
    Ok(u32::from_le_bytes(out))
}

/// Reads record `index` of the record table at `base` (of `count` records) by range.
pub fn record_by_range<'s>(
    read: &dyn Fn(u64, u64) -> Result<Cow<'s, [u8]>>,
    base: u64,
    count: u32,
    index: u32,
) -> Result<Cow<'s, [u8]>> {
    if index >= count {
        return Err(KiwiError::Corrupt(format!("record {index} of {count}")));
    }
    let offsets = read(base + 4 + 4 * u64::from(index), 8)?;
    let (start, end) = (u64::from(u32_at(&offsets, 0)?), u64::from(u32_at(&offsets, 4)?));
    if end < start {
        return Err(KiwiError::Corrupt("record offsets are out of order".into()));
    }
    read(base + 4 + 4 * (u64::from(count) + 1) + start, end - start)
}

/// Scans one block's entries for `key`.
fn scan_block(block: &[u8], key: &str) -> Result<Option<Vec<u8>>> {
    let mut r = Reader::new(block);
    while !r.is_done() {
        let found = r.str()?;
        let record = r.bytes()?;
        if found == key {
            return Ok(Some(record.to_vec()));
        }
        if found > key {
            break;
        }
    }
    Ok(None)
}

/// Looks `key` up in the keyed table of `len` bytes that `read` reads by range.
pub fn lookup<'s>(
    read: &dyn Fn(u64, u64) -> Result<Cow<'s, [u8]>>,
    len: u64,
    key: &str,
) -> Result<Option<Vec<u8>>> {
    if len < HEADER {
        return Err(KiwiError::Corrupt("a keyed table is truncated".into()));
    }
    let header = read(0, HEADER)?;
    let mut r = Reader::new(&header);
    let (_, blocks, index_bytes) = (r.u32()?, r.u32()?, r.u64()?);
    if blocks == 0 {
        return Ok(None);
    }
    let blocks_base = HEADER
        .checked_add(index_bytes)
        .filter(|end| *end <= len)
        .ok_or_else(|| KiwiError::Corrupt("a keyed table's index is out of range".into()))?;
    let index_count = u32_at(&read(HEADER, 4)?, 0)?;
    let block_count = u32_at(&read(blocks_base, 4)?, 0)?;
    if index_count != blocks || block_count != blocks {
        return Err(KiwiError::Corrupt(
            "a keyed table's index and blocks disagree".into(),
        ));
    }
    // The last block whose first key is at most `key`.
    let (mut lo, mut hi) = (0u32, blocks);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let first = record_by_range(read, HEADER, blocks, mid)?;
        if first.as_ref() <= key.as_bytes() {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if lo == 0 {
        return Ok(None);
    }
    let block = record_by_range(read, blocks_base, blocks, lo - 1)?;
    scan_block(&block, key)
}

/// A keyed table read from its whole bytes.
#[derive(Debug, Clone, Copy)]
pub struct KeyedTable<'a> {
    entries: u32,
    blocks: RecordTable<'a>,
    bytes: &'a [u8],
}

impl<'a> KeyedTable<'a> {
    /// Parses a table.
    pub fn parse(bytes: &'a [u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let (entries, count, index_bytes) = (r.u32()?, r.u32()?, r.u64()?);
        let start = usize::try_from(HEADER + index_bytes)
            .ok()
            .filter(|s| *s <= bytes.len())
            .ok_or_else(|| KiwiError::Corrupt("a keyed table's index is out of range".into()))?;
        let index = RecordTable::parse(&bytes[HEADER as usize..start])?;
        let blocks = RecordTable::parse(&bytes[start..])?;
        if index.len() != count as usize || blocks.len() != count as usize {
            return Err(KiwiError::Corrupt(
                "a keyed table's index and blocks disagree".into(),
            ));
        }
        Ok(Self {
            entries,
            blocks,
            bytes,
        })
    }

    /// The number of keys.
    pub fn len(&self) -> usize {
        self.entries as usize
    }

    /// Whether the table is empty.
    pub fn is_empty(&self) -> bool {
        self.entries == 0
    }

    /// The record of `key`.
    pub fn get(&self, key: &str) -> Result<Option<Vec<u8>>> {
        let bytes = self.bytes;
        let read = |offset: u64, len: u64| -> Result<Cow<'a, [u8]>> {
            let start = usize::try_from(offset).map_err(|_| KiwiError::Corrupt("an offset".into()))?;
            let end = usize::try_from(offset.saturating_add(len))
                .map_err(|_| KiwiError::Corrupt("a length".into()))?;
            bytes
                .get(start..end)
                .map(Cow::Borrowed)
                .ok_or_else(|| KiwiError::Corrupt("a keyed read is out of range".into()))
        };
        lookup(&read, bytes.len() as u64, key)
    }

    /// Every `(key, record)` in key order.
    pub fn entries(&self) -> Result<Vec<(String, &'a [u8])>> {
        let mut out = Vec::with_capacity((self.entries as usize).min(self.bytes.len()));
        let mut last: Option<&str> = None;
        for index in 0..self.blocks.len() {
            let mut r = Reader::new(self.blocks.get(index)?);
            while !r.is_done() {
                let key = r.str()?;
                if last.is_some_and(|l| l >= key) {
                    return Err(KiwiError::Corrupt("a keyed table is out of order".into()));
                }
                last = Some(key);
                out.push((key.to_owned(), r.bytes()?));
            }
        }
        if out.len() != self.entries as usize {
            return Err(KiwiError::Corrupt(
                "a keyed table has the wrong number of entries".into(),
            ));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn records_are_found_by_key_across_blocks() {
        let mut w = KeyedTableWriter::new();
        let keys: Vec<String> = (0..300).map(|i| format!("key-{i:04}")).collect();
        for key in &keys {
            w.push(key, key.as_bytes()).unwrap();
        }
        assert!(w.push("aaa", b"x").is_err(), "out of order");
        let bytes = w.finish().unwrap();
        let table = KeyedTable::parse(&bytes).unwrap();
        assert_eq!(table.len(), 300);
        for key in [&keys[0], &keys[63], &keys[64], &keys[299]] {
            assert_eq!(table.get(key).unwrap().as_deref(), Some(key.as_bytes()));
        }
        for missing in ["a", "key-0000a", "key-9999", "zzz"] {
            assert_eq!(table.get(missing).unwrap(), None);
        }
        assert_eq!(table.entries().unwrap().len(), 300);
        let empty = KeyedTableWriter::new().finish().unwrap();
        assert_eq!(KeyedTable::parse(&empty).unwrap().get("x").unwrap(), None);
        assert!(KeyedTable::parse(&bytes[..10]).is_err());
    }
}
