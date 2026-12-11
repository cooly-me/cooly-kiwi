//! The sectioned container both manifests and segments are written in.
//!
//! ```text
//! magic          8 bytes   "KIWISEG\0" or "KIWIMAN\0"
//! revision       u32       the format revision
//! sections       u32       number of sections
//! table          sections × (kind u32, offset u64, length u64), sorted by kind
//! section bytes  in table order
//! ```
//!
//! Every section has its absolute offset in the header, so a reader fetches the first
//! 16 bytes, then the table, then only the sections (or the ranges of a section) it
//! needs. The bytes are canonical: the same sections give the same container.

use crate::codec::{Reader, Writer};
use crate::error::{KiwiError, Result};

/// Bytes of the fixed header before the section table.
pub const FIXED_HEADER: u64 = 16;
/// Bytes of one section table entry.
pub const ENTRY: u64 = 20;

/// The magic of a segment.
pub const SEGMENT_MAGIC: [u8; 8] = *b"KIWISEG\0";
/// The magic of a manifest.
pub const MANIFEST_MAGIC: [u8; 8] = *b"KIWIMAN\0";

/// Builds a container from sections.
#[derive(Debug)]
pub struct ContainerWriter {
    magic: [u8; 8],
    revision: u32,
    sections: Vec<(u32, Vec<u8>)>,
}

impl ContainerWriter {
    /// A container of `magic` at `revision`.
    pub fn new(magic: [u8; 8], revision: u32) -> Self {
        Self {
            magic,
            revision,
            sections: Vec::new(),
        }
    }

    /// Adds a section; a kind may appear once.
    pub fn section(&mut self, kind: u32, bytes: Vec<u8>) -> Result<()> {
        if self.sections.iter().any(|(k, _)| *k == kind) {
            return Err(KiwiError::InvalidInput(format!("section {kind} added twice")));
        }
        self.sections.push((kind, bytes));
        Ok(())
    }

    /// The container bytes.
    pub fn finish(mut self) -> Vec<u8> {
        self.sections.sort_by_key(|(kind, _)| *kind);
        let header = FIXED_HEADER + ENTRY * self.sections.len() as u64;
        let total: usize = self.sections.iter().map(|(_, b)| b.len()).sum();
        let mut w = Writer::with_capacity(header as usize + total);
        w.raw(&self.magic);
        w.u32(self.revision);
        w.u32(self.sections.len() as u32);
        let mut offset = header;
        for (kind, bytes) in &self.sections {
            w.u32(*kind);
            w.u64(offset);
            w.u64(bytes.len() as u64);
            offset += bytes.len() as u64;
        }
        for (_, bytes) in &self.sections {
            w.raw(bytes);
        }
        w.into_bytes()
    }
}

/// Where one section lies in its container.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SectionRange {
    /// Absolute offset of the section's first byte.
    pub offset: u64,
    /// Its length in bytes.
    pub len: u64,
}

/// A parsed container header: the revision and the section table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerHeader {
    /// The format revision.
    pub revision: u32,
    /// `(kind, range)` sorted by kind.
    pub sections: Vec<(u32, SectionRange)>,
}

impl ContainerHeader {
    /// Reads the number of sections from the first [`FIXED_HEADER`] bytes, checking the
    /// magic; the caller then reads [`ContainerHeader::table_len`] more bytes.
    pub fn section_count(prefix: &[u8], magic: [u8; 8]) -> Result<(u32, u32)> {
        let mut r = Reader::new(prefix);
        let found: [u8; 8] = r.array()?;
        if found != magic {
            return Err(KiwiError::Format(format!(
                "expected {}, found {}",
                String::from_utf8_lossy(&magic).trim_end_matches('\0'),
                String::from_utf8_lossy(&found).trim_end_matches('\0')
            )));
        }
        let revision = r.u32()?;
        let count = r.u32()?;
        Ok((revision, count))
    }

    /// The bytes of a section table of `count` entries.
    pub fn table_len(count: u32) -> u64 {
        ENTRY * u64::from(count)
    }

    /// Parses the header from the container's leading bytes (at least the fixed header
    /// and the table); `total` is the container's length, against which ranges are checked.
    pub fn parse(head: &[u8], magic: [u8; 8], total: u64) -> Result<Self> {
        let (revision, count) = Self::section_count(head, magic)?;
        let table = head
            .get(FIXED_HEADER as usize..(FIXED_HEADER + Self::table_len(count)) as usize)
            .ok_or_else(|| KiwiError::Corrupt("the section table is truncated".into()))?;
        let mut r = Reader::new(table);
        let mut sections = Vec::with_capacity(count as usize);
        let mut expected = FIXED_HEADER + Self::table_len(count);
        for _ in 0..count {
            let kind = r.u32()?;
            let offset = r.u64()?;
            let len = r.u64()?;
            if offset != expected || offset.checked_add(len).is_none_or(|end| end > total) {
                return Err(KiwiError::Corrupt(format!("section {kind} is out of place")));
            }
            if sections
                .last()
                .is_some_and(|(k, _): &(u32, SectionRange)| *k >= kind)
            {
                return Err(KiwiError::Corrupt("sections are not sorted by kind".into()));
            }
            expected = offset + len;
            sections.push((kind, SectionRange { offset, len }));
        }
        if expected != total {
            return Err(KiwiError::Corrupt("the container has trailing bytes".into()));
        }
        Ok(Self { revision, sections })
    }

    /// The range of section `kind`, if present.
    pub fn get(&self, kind: u32) -> Option<SectionRange> {
        self.sections
            .binary_search_by_key(&kind, |(k, _)| *k)
            .ok()
            .map(|i| self.sections[i].1)
    }

    /// The range of section `kind`, or an error naming it.
    pub fn require(&self, kind: u32) -> Result<SectionRange> {
        self.get(kind)
            .ok_or_else(|| KiwiError::Corrupt(format!("section {kind} is missing")))
    }
}

/// A whole container held in memory, for callers that have its bytes.
#[derive(Debug, Clone)]
pub struct Container<'a> {
    bytes: &'a [u8],
    header: ContainerHeader,
}

impl<'a> Container<'a> {
    /// Parses a container.
    pub fn parse(bytes: &'a [u8], magic: [u8; 8]) -> Result<Self> {
        let header = ContainerHeader::parse(bytes, magic, bytes.len() as u64)?;
        Ok(Self { bytes, header })
    }

    /// The header.
    pub fn header(&self) -> &ContainerHeader {
        &self.header
    }

    /// The bytes of section `kind`.
    pub fn section(&self, kind: u32) -> Result<&'a [u8]> {
        let range = self.header.require(kind)?;
        Ok(&self.bytes[range.offset as usize..(range.offset + range.len) as usize])
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn sections_are_found_by_kind_and_range() {
        let mut w = ContainerWriter::new(SEGMENT_MAGIC, 3);
        w.section(9, b"nine".to_vec()).unwrap();
        w.section(2, b"two".to_vec()).unwrap();
        assert!(w.section(2, Vec::new()).is_err());
        let bytes = w.finish();
        let c = Container::parse(&bytes, SEGMENT_MAGIC).unwrap();
        assert_eq!(c.header().revision, 3);
        assert_eq!(c.section(2).unwrap(), b"two");
        assert_eq!(c.section(9).unwrap(), b"nine");
        assert!(c.section(4).is_err());
        assert!(Container::parse(&bytes, MANIFEST_MAGIC).is_err());
        assert!(Container::parse(&bytes[..bytes.len() - 1], SEGMENT_MAGIC).is_err());
        // The header alone tells where each section is.
        let (_, count) = ContainerHeader::section_count(&bytes[..16], SEGMENT_MAGIC).unwrap();
        let head = &bytes[..(FIXED_HEADER + ContainerHeader::table_len(count)) as usize];
        let header = ContainerHeader::parse(head, SEGMENT_MAGIC, bytes.len() as u64).unwrap();
        assert_eq!(&header, c.header());
    }
}
