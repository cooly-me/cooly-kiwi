//! Identifiers: content addresses and permission-class ids.
//!
//! A permission class is identified by the hash of its access chain, never by its rank
//! among the corpus's classes, so a new chain renumbers nothing and a class keeps its id
//! across snapshots and segments.

use std::fmt;

use crate::codec::{Reader, Writer};
use crate::error::{KiwiError, Result};
use crate::model::AccessDecl;

/// The content address of a blob (a segment, a manifest, a compiled document): the
/// BLAKE3 hash of its bytes.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ContentId(pub [u8; 32]);

impl ContentId {
    /// The address of `bytes`.
    pub fn of(bytes: &[u8]) -> Self {
        Self(*blake3::hash(bytes).as_bytes())
    }

    /// Lower-case hexadecimal, 64 characters.
    pub fn to_hex(&self) -> String {
        hex(&self.0)
    }

    /// Parses 64 hexadecimal characters.
    pub fn from_hex(text: &str) -> Result<Self> {
        Ok(Self(unhex(text)?))
    }
}

impl fmt::Display for ContentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for ContentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ContentId({})", self.to_hex())
    }
}

/// A permission class: the first 16 bytes of the BLAKE3 hash of its access chain.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ClassId(pub [u8; 16]);

impl ClassId {
    /// The class of an access chain. Each declaration is hashed with its label and its
    /// sorted groups, length-prefixed, so no two chains share an encoding.
    pub fn of_chain(chain: &[AccessDecl]) -> Self {
        let mut w = Writer::new();
        w.str("kiwi-class-1");
        encode_chain(&mut w, chain);
        let hash = blake3::hash(&w.into_bytes());
        let mut id = [0u8; 16];
        id.copy_from_slice(&hash.as_bytes()[..16]);
        Self(id)
    }

    /// Lower-case hexadecimal, 32 characters.
    pub fn to_hex(&self) -> String {
        hex(&self.0)
    }

    /// Parses 32 hexadecimal characters.
    pub fn from_hex(text: &str) -> Result<Self> {
        Ok(Self(unhex(text)?))
    }
}

impl fmt::Display for ClassId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for ClassId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ClassId({})", self.to_hex())
    }
}

/// Writes an access chain: the count, then each label and its groups.
pub fn encode_chain(w: &mut Writer, chain: &[AccessDecl]) {
    w.varint(chain.len() as u64);
    for decl in chain {
        w.str(&decl.label);
        w.strs(&decl.groups);
    }
}

/// Reads an access chain written by [`encode_chain`].
pub fn decode_chain(r: &mut Reader<'_>) -> Result<Vec<AccessDecl>> {
    let count = r.count()?;
    let mut chain = Vec::with_capacity(count);
    for _ in 0..count {
        let label = r.string()?;
        let groups = r.strings()?;
        chain.push(AccessDecl { label, groups });
    }
    Ok(chain)
}

/// Lower-case hexadecimal of bytes.
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 15) as usize] as char);
    }
    out
}

/// Parses hexadecimal into a fixed-size array.
pub fn unhex<const N: usize>(text: &str) -> Result<[u8; N]> {
    let bytes = text.as_bytes();
    if bytes.len() != N * 2 {
        return Err(KiwiError::InvalidInput(format!(
            "`{text}` is not {} hexadecimal characters",
            N * 2
        )));
    }
    let digit = |c: u8| -> Result<u8> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err(KiwiError::InvalidInput(format!("`{text}` is not hexadecimal"))),
        }
    };
    let mut out = [0u8; N];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = digit(bytes[2 * i])? << 4 | digit(bytes[2 * i + 1])?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn class_ids_depend_on_the_whole_chain_only() {
        let internal = AccessDecl::new("internal", Vec::new());
        let finance = AccessDecl::new("confidential", ["finance".to_owned()]);
        let a = ClassId::of_chain(&[internal.clone(), finance.clone()]);
        assert_eq!(a, ClassId::of_chain(&[internal.clone(), finance.clone()]));
        assert_ne!(a, ClassId::of_chain(&[finance, internal.clone()]));
        assert_ne!(a, ClassId::of_chain(&[internal]));
        assert_eq!(ClassId::from_hex(&a.to_hex()).unwrap(), a);
        // A label that contains what would be a separator is still its own chain.
        let joined = ClassId::of_chain(&[AccessDecl::new("a", ["b".to_owned()])]);
        let split = ClassId::of_chain(&[AccessDecl::new("a\u{1}b", Vec::new())]);
        assert_ne!(joined, split);
    }

    #[test]
    fn content_ids_round_trip() {
        let id = ContentId::of(b"kiwi");
        assert_eq!(ContentId::from_hex(&id.to_hex()).unwrap(), id);
        assert!(ContentId::from_hex("zz").is_err());
    }
}
