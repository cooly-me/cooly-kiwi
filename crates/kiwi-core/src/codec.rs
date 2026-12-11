//! The byte codec every Kiwi format is written in: little-endian integers, LEB128
//! varints and length-prefixed strings and byte strings.
//!
//! Encoding is canonical: one value has exactly one encoding, so equal values give
//! equal bytes and content addresses. Decoding checks every bound and never panics on
//! input; a truncated or malformed buffer is [`KiwiError::Corrupt`].

use crate::error::{KiwiError, Result};

/// Appends values to a byte buffer.
#[derive(Debug, Default, Clone)]
pub struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    /// An empty writer.
    pub fn new() -> Self {
        Self::default()
    }

    /// A writer with room for `capacity` bytes.
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            buf: Vec::with_capacity(capacity),
        }
    }

    /// The bytes written so far.
    pub fn len(&self) -> usize {
        self.buf.len()
    }

    /// Whether nothing was written.
    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    /// The written bytes.
    pub fn into_bytes(self) -> Vec<u8> {
        self.buf
    }

    /// One byte.
    pub fn u8(&mut self, value: u8) {
        self.buf.push(value);
    }

    /// A boolean as one byte (0 or 1).
    pub fn bool(&mut self, value: bool) {
        self.buf.push(u8::from(value));
    }

    /// A little-endian `u16`.
    pub fn u16(&mut self, value: u16) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    /// A little-endian `u32`.
    pub fn u32(&mut self, value: u32) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    /// A little-endian `u64`.
    pub fn u64(&mut self, value: u64) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    /// A little-endian `f32` (its IEEE 754 bits).
    pub fn f32(&mut self, value: f32) {
        self.buf.extend_from_slice(&value.to_bits().to_le_bytes());
    }

    /// An unsigned LEB128 varint.
    pub fn varint(&mut self, mut value: u64) {
        loop {
            let byte = (value & 0x7f) as u8;
            value >>= 7;
            if value == 0 {
                self.buf.push(byte);
                return;
            }
            self.buf.push(byte | 0x80);
        }
    }

    /// Raw bytes, without a length.
    pub fn raw(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// A byte string: its length as a varint, then the bytes.
    pub fn bytes(&mut self, bytes: &[u8]) {
        self.varint(bytes.len() as u64);
        self.buf.extend_from_slice(bytes);
    }

    /// A UTF-8 string, as [`Writer::bytes`].
    pub fn str(&mut self, value: &str) {
        self.bytes(value.as_bytes());
    }

    /// An optional string: a flag byte, then the string when present.
    pub fn opt_str(&mut self, value: Option<&str>) {
        match value {
            Some(value) => {
                self.u8(1);
                self.str(value);
            }
            None => self.u8(0),
        }
    }

    /// A list of strings: the count, then each string.
    pub fn strs<S: AsRef<str>>(&mut self, values: &[S]) {
        self.varint(values.len() as u64);
        for value in values {
            self.str(value.as_ref());
        }
    }

    /// Overwrites a `u32` written earlier at `offset` (for back-patched offsets).
    pub fn patch_u32(&mut self, offset: usize, value: u32) -> Result<()> {
        let slot = self
            .buf
            .get_mut(offset..offset + 4)
            .ok_or_else(|| KiwiError::InvalidInput(format!("patch at {offset} is out of range")))?;
        slot.copy_from_slice(&value.to_le_bytes());
        Ok(())
    }
}

/// Reads values back from a byte slice, checking every bound.
#[derive(Debug, Clone, Copy)]
pub struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

fn short(what: &str) -> KiwiError {
    KiwiError::Corrupt(format!("{what} runs past the end of its buffer"))
}

impl<'a> Reader<'a> {
    /// A reader at the start of `bytes`.
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    /// The bytes not read yet.
    pub fn remaining(&self) -> usize {
        self.bytes.len() - self.pos
    }

    /// Whether every byte was read.
    pub fn is_done(&self) -> bool {
        self.pos == self.bytes.len()
    }

    /// The read position.
    pub fn position(&self) -> usize {
        self.pos
    }

    /// Fails unless every byte was read: trailing bytes are corruption.
    pub fn finish(&self, what: &str) -> Result<()> {
        if self.is_done() {
            Ok(())
        } else {
            Err(KiwiError::Corrupt(format!(
                "{what} has {} trailing bytes",
                self.remaining()
            )))
        }
    }

    /// The next `len` bytes.
    pub fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let end = self.pos.checked_add(len).ok_or_else(|| short("a length"))?;
        let slice = self.bytes.get(self.pos..end).ok_or_else(|| short("a field"))?;
        self.pos = end;
        Ok(slice)
    }

    /// A fixed-size array.
    pub fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
        let mut out = [0u8; N];
        out.copy_from_slice(self.take(N)?);
        Ok(out)
    }

    /// One byte.
    pub fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }

    /// A boolean written by [`Writer::bool`]; any byte but 0 or 1 is corruption.
    pub fn bool(&mut self) -> Result<bool> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(KiwiError::Corrupt(format!("{other} is not a boolean"))),
        }
    }

    /// A little-endian `u16`.
    pub fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.array()?))
    }

    /// A little-endian `u32`.
    pub fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.array()?))
    }

    /// A little-endian `u64`.
    pub fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.array()?))
    }

    /// A little-endian `f32`.
    pub fn f32(&mut self) -> Result<f32> {
        Ok(f32::from_bits(self.u32()?))
    }

    /// An unsigned LEB128 varint of at most 64 bits.
    pub fn varint(&mut self) -> Result<u64> {
        let mut value = 0u64;
        for shift in (0..64).step_by(7) {
            let byte = self.u8()?;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(KiwiError::Corrupt("a varint is longer than 64 bits".into()))
    }

    /// A varint that must fit a `u32`.
    pub fn varint_u32(&mut self) -> Result<u32> {
        u32::try_from(self.varint()?).map_err(|_| KiwiError::Corrupt("a count exceeds u32".into()))
    }

    /// A varint used as a length or count: it must not exceed the bytes left, which keeps
    /// a corrupt count from reserving unbounded memory.
    pub fn count(&mut self) -> Result<usize> {
        let value = self.varint()?;
        let value = usize::try_from(value).map_err(|_| short("a length"))?;
        if value > self.remaining() {
            return Err(short("a length"));
        }
        Ok(value)
    }

    /// A byte string written by [`Writer::bytes`].
    pub fn bytes(&mut self) -> Result<&'a [u8]> {
        let len = self.count()?;
        self.take(len)
    }

    /// A string written by [`Writer::str`].
    pub fn str(&mut self) -> Result<&'a str> {
        std::str::from_utf8(self.bytes()?).map_err(|_| KiwiError::Corrupt("a string is not UTF-8".into()))
    }

    /// An owned string.
    pub fn string(&mut self) -> Result<String> {
        self.str().map(str::to_owned)
    }

    /// An optional string written by [`Writer::opt_str`].
    pub fn opt_string(&mut self) -> Result<Option<String>> {
        if self.bool()? {
            Ok(Some(self.string()?))
        } else {
            Ok(None)
        }
    }

    /// A list of strings written by [`Writer::strs`].
    pub fn strings(&mut self) -> Result<Vec<String>> {
        let count = self.count()?;
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.string()?);
        }
        Ok(out)
    }
}

/// A table of variable-length records readable one at a time by range:
/// `[count u32][offsets (count + 1) × u32][payload]`, offsets relative to the payload.
///
/// Record `i` lies at `payload[offsets[i]..offsets[i + 1]]`, so a reader fetches the two
/// offsets (8 bytes at `4 + 4i`) and then the record, without reading the rest.
#[derive(Debug)]
pub struct RecordTableWriter {
    offsets: Vec<u32>,
    payload: Vec<u8>,
}

impl Default for RecordTableWriter {
    fn default() -> Self {
        Self::new()
    }
}

impl RecordTableWriter {
    /// An empty table.
    pub fn new() -> Self {
        Self {
            offsets: vec![0],
            payload: Vec::new(),
        }
    }

    /// Appends one record.
    pub fn push(&mut self, record: &[u8]) -> Result<()> {
        self.payload.extend_from_slice(record);
        let end = u32::try_from(self.payload.len())
            .map_err(|_| KiwiError::InvalidInput("a record table exceeds 4 GiB".into()))?;
        self.offsets.push(end);
        Ok(())
    }

    /// The encoded table.
    pub fn finish(self) -> Vec<u8> {
        let count = self.offsets.len() - 1;
        let mut out = Vec::with_capacity(4 + 4 * self.offsets.len() + self.payload.len());
        out.extend_from_slice(&(count as u32).to_le_bytes());
        for offset in &self.offsets {
            out.extend_from_slice(&offset.to_le_bytes());
        }
        out.extend_from_slice(&self.payload);
        out
    }
}

/// A decoded view of a record table over its whole bytes.
#[derive(Debug, Clone, Copy)]
pub struct RecordTable<'a> {
    count: usize,
    offsets: &'a [u8],
    payload: &'a [u8],
}

impl<'a> RecordTable<'a> {
    /// Reads the table header; the records are sliced on demand.
    pub fn parse(bytes: &'a [u8]) -> Result<Self> {
        let mut reader = Reader::new(bytes);
        let count = reader.u32()? as usize;
        let offsets = reader.take(
            count
                .checked_add(1)
                .and_then(|n| n.checked_mul(4))
                .ok_or_else(|| short("a record table"))?,
        )?;
        let payload = &bytes[reader.position()..];
        let table = Self {
            count,
            offsets,
            payload,
        };
        if table.offset(count)? as usize != payload.len() {
            return Err(KiwiError::Corrupt(
                "a record table's payload has the wrong length".into(),
            ));
        }
        Ok(table)
    }

    /// The number of records.
    pub fn len(&self) -> usize {
        self.count
    }

    /// Whether the table is empty.
    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    fn offset(&self, index: usize) -> Result<u32> {
        let at = index * 4;
        let slot = self
            .offsets
            .get(at..at + 4)
            .ok_or_else(|| short("a record offset"))?;
        let mut bytes = [0u8; 4];
        bytes.copy_from_slice(slot);
        Ok(u32::from_le_bytes(bytes))
    }

    /// Record `index`.
    pub fn get(&self, index: usize) -> Result<&'a [u8]> {
        if index >= self.count {
            return Err(KiwiError::Corrupt(format!("record {index} of {}", self.count)));
        }
        let (start, end) = (self.offset(index)? as usize, self.offset(index + 1)? as usize);
        self.payload
            .get(start..end)
            .ok_or_else(|| KiwiError::Corrupt("a record's offsets are out of order".into()))
    }
}

/// The byte range of record `index` inside a record table that starts at `table_offset`
/// of its container: the offsets to read first (`(offset, 8)`), and from them the
/// record's absolute range. Lets a range reader fetch one record without the table.
pub fn record_offsets_range(table_offset: u64, index: u64) -> (u64, u64) {
    (table_offset + 4 + 4 * index, 8)
}

/// The absolute range of a record from the two offsets read at
/// [`record_offsets_range`], for a table of `count` records starting at `table_offset`.
pub fn record_range(table_offset: u64, count: u64, offsets: &[u8]) -> Result<(u64, u64)> {
    let mut reader = Reader::new(offsets);
    let (start, end) = (u64::from(reader.u32()?), u64::from(reader.u32()?));
    if end < start {
        return Err(KiwiError::Corrupt("a record's offsets are out of order".into()));
    }
    let payload = table_offset + 4 + 4 * (count + 1);
    Ok((payload + start, end - start))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_round_trip() {
        let mut w = Writer::new();
        w.u8(7);
        w.bool(true);
        w.u32(0xdead_beef);
        w.u64(u64::MAX);
        w.f32(1.5);
        for v in [0, 1, 127, 128, 300, u64::from(u32::MAX), u64::MAX] {
            w.varint(v);
        }
        w.str("héllo");
        w.opt_str(None);
        w.opt_str(Some("x"));
        w.strs(&["a", "bc"]);
        let bytes = w.into_bytes();
        let mut r = Reader::new(&bytes);
        assert_eq!(r.u8().unwrap(), 7);
        assert!(r.bool().unwrap());
        assert_eq!(r.u32().unwrap(), 0xdead_beef);
        assert_eq!(r.u64().unwrap(), u64::MAX);
        assert_eq!(r.f32().unwrap(), 1.5);
        for v in [0, 1, 127, 128, 300, u64::from(u32::MAX), u64::MAX] {
            assert_eq!(r.varint().unwrap(), v);
        }
        assert_eq!(r.str().unwrap(), "héllo");
        assert_eq!(r.opt_string().unwrap(), None);
        assert_eq!(r.opt_string().unwrap().as_deref(), Some("x"));
        assert_eq!(r.strings().unwrap(), vec!["a", "bc"]);
        r.finish("test").unwrap();
    }

    #[test]
    fn malformed_input_is_an_error_not_a_panic() {
        assert!(Reader::new(&[0x80, 0x80]).varint().is_err());
        assert!(Reader::new(&[0xff; 11]).varint().is_err());
        assert!(Reader::new(&[200, 1, 2]).bytes().is_err(), "length past the end");
        assert!(Reader::new(&[2]).bool().is_err());
        assert!(Reader::new(&[1, 0xff]).str().is_err(), "not UTF-8");
        assert!(RecordTable::parse(&[5, 0, 0, 0]).is_err());
    }

    #[test]
    fn record_tables_read_one_record_by_range() {
        let mut table = RecordTableWriter::new();
        for record in [&b"alpha"[..], b"", b"gamma!"] {
            table.push(record).unwrap();
        }
        let bytes = table.finish();
        let parsed = RecordTable::parse(&bytes).unwrap();
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed.get(2).unwrap(), b"gamma!");
        assert!(parsed.get(3).is_err());
        // The same record through two small range reads, as a block reader would do.
        let base = 100u64;
        let (at, len) = record_offsets_range(base, 2);
        let offsets = &bytes[(at - base) as usize..(at - base + len) as usize];
        let (start, len) = record_range(base, 3, offsets).unwrap();
        assert_eq!(
            &bytes[(start - base) as usize..(start - base + len) as usize],
            b"gamma!"
        );
    }
}
