//! A table of records keyed by string, looked up through an FST:
//!
//! ```text
//! fst length   u64
//! fst          an `fst::Map` from key to record index (keys in byte order)
//! records      a record table (`kiwi_core::codec::RecordTable`)
//! ```
//!
//! A lookup reads the FST and one record; the postings, keys and reverse-edge sections
//! are such tables.

use kiwi_core::codec::{Reader, RecordTable, RecordTableWriter, Writer};
use kiwi_core::{KiwiError, Result};

/// Builds a keyed table from records pushed in strictly increasing key order.
pub struct FstTableWriter {
    builder: fst::MapBuilder<Vec<u8>>,
    records: RecordTableWriter,
    count: u64,
}

impl std::fmt::Debug for FstTableWriter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FstTableWriter")
            .field("count", &self.count)
            .finish()
    }
}

impl Default for FstTableWriter {
    fn default() -> Self {
        Self::new()
    }
}

impl FstTableWriter {
    /// An empty table.
    pub fn new() -> Self {
        Self {
            builder: fst::MapBuilder::memory(),
            records: RecordTableWriter::new(),
            count: 0,
        }
    }

    /// Appends the record of `key`, which must sort after every key pushed before.
    pub fn push(&mut self, key: &str, record: &[u8]) -> Result<()> {
        self.builder
            .insert(key, self.count)
            .map_err(|e| KiwiError::InvalidInput(format!("key `{key}`: {e}")))?;
        self.records.push(record)?;
        self.count += 1;
        Ok(())
    }

    /// The table's bytes.
    pub fn finish(self) -> Result<Vec<u8>> {
        let fst = self
            .builder
            .into_inner()
            .map_err(|e| KiwiError::InvalidInput(format!("key dictionary: {e}")))?;
        let records = self.records.finish();
        let mut w = Writer::with_capacity(8 + fst.len() + records.len());
        w.u64(fst.len() as u64);
        w.raw(&fst);
        w.raw(&records);
        Ok(w.into_bytes())
    }
}

/// A keyed table read from its bytes.
pub struct FstTable<'a> {
    map: fst::Map<&'a [u8]>,
    records: RecordTable<'a>,
}

impl std::fmt::Debug for FstTable<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FstTable")
            .field("len", &self.records.len())
            .finish()
    }
}

impl<'a> FstTable<'a> {
    /// Parses a table.
    pub fn parse(bytes: &'a [u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let len = usize::try_from(r.u64()?).map_err(|_| KiwiError::Corrupt("an FST length".into()))?;
        let fst = r.take(len)?;
        let map = fst::Map::new(fst).map_err(|e| KiwiError::Corrupt(format!("an FST: {e}")))?;
        let records = RecordTable::parse(&bytes[8 + len..])?;
        if map.len() != records.len() {
            return Err(KiwiError::Corrupt("an FST and its records disagree".into()));
        }
        Ok(Self { map, records })
    }

    /// The number of keys.
    pub fn len(&self) -> usize {
        self.records.len()
    }

    /// Whether the table is empty.
    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// The record of `key`.
    pub fn get(&self, key: &str) -> Result<Option<&'a [u8]>> {
        match self.map.get(key) {
            Some(index) => self.records.get(index as usize).map(Some),
            None => Ok(None),
        }
    }

    /// Every `(key, record)` in key order.
    pub fn entries(&self) -> Result<Vec<(String, &'a [u8])>> {
        use fst::Streamer;
        let mut out = Vec::with_capacity(self.len());
        let mut stream = self.map.stream();
        while let Some((key, index)) = stream.next() {
            let key = String::from_utf8(key.to_vec())
                .map_err(|_| KiwiError::Corrupt("a key is not UTF-8".into()))?;
            out.push((key, self.records.get(index as usize)?));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn records_are_found_by_key() {
        let mut w = FstTableWriter::new();
        w.push("alpha", b"1").unwrap();
        w.push("beta", b"22").unwrap();
        assert!(w.push("aardvark", b"x").is_err(), "out of order");
        let mut w = FstTableWriter::new();
        w.push("alpha", b"1").unwrap();
        w.push("beta", b"22").unwrap();
        let bytes = w.finish().unwrap();
        let table = FstTable::parse(&bytes).unwrap();
        assert_eq!(table.get("beta").unwrap(), Some(&b"22"[..]));
        assert_eq!(table.get("gamma").unwrap(), None);
        assert_eq!(table.entries().unwrap().len(), 2);
        assert!(FstTable::parse(&bytes[..5]).is_err());
    }
}
