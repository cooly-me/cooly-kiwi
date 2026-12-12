//! Dense vectors: binary codes for the scan and int8 values for rescoring, laid out by
//! class so a query scans only the classes its view allows.
//!
//! Vectors come from the host (its `Embedder` port), keyed by the hash of each atom's
//! passage; the engine cuts each to [`DIMS`] dimensions (Matryoshka), normalises it and
//! stores it twice: [`DIMS`] sign bits, and [`DIMS`] int8 values with one scale.
//!
//! ```text
//! dims       u32
//! classes    u32
//! per class  (class index u32, first entry u32, entries u32)   sorted by class index
//! entries    u32
//! atoms      entries × u32 (local atom ids, by class then id)
//! codes      entries × DIMS/8 bytes
//! values     entries × DIMS bytes (int8)
//! scales     entries × f32
//! ```

use kiwi_core::codec::{Reader, Writer};
use kiwi_core::{KiwiError, Result};

/// Dimensions kept per vector.
pub const DIMS: usize = 256;
/// Bytes of one binary code.
pub const CODE_BYTES: usize = DIMS / 8;

/// One stored vector.
#[derive(Debug, Clone, PartialEq)]
pub struct Quantized {
    /// The sign bits.
    pub code: [u8; CODE_BYTES],
    /// Symmetric int8 values.
    pub values: [i8; DIMS],
    /// The scale: value × scale ≈ the normalised component.
    pub scale: f32,
}

impl Quantized {
    /// Cuts a vector to [`DIMS`], normalises it to unit length and quantises it. A
    /// vector that is not finite is refused.
    pub fn from_f32(vector: &[f32]) -> Result<Self> {
        if vector.iter().any(|v| !v.is_finite()) {
            return Err(KiwiError::InvalidInput(
                "a vector has a component that is not finite".into(),
            ));
        }
        let mut cut = [0f32; DIMS];
        for (slot, v) in cut.iter_mut().zip(vector) {
            *slot = *v;
        }
        let norm = cut.iter().map(|v| v * v).sum::<f32>().sqrt();
        if norm > 0.0 {
            for v in &mut cut {
                *v /= norm;
            }
        }
        let mut code = [0u8; CODE_BYTES];
        for (i, v) in cut.iter().enumerate() {
            if *v > 0.0 {
                code[i / 8] |= 1 << (i % 8);
            }
        }
        let max = cut.iter().fold(0f32, |m, v| m.max(v.abs()));
        let scale = if max > 0.0 { max / 127.0 } else { 1.0 };
        let mut values = [0i8; DIMS];
        for (slot, v) in values.iter_mut().zip(cut) {
            *slot = (v / scale).round().clamp(-127.0, 127.0) as i8;
        }
        Ok(Self { code, values, scale })
    }
}

/// Encodes the vectors section from `(class index, local atom id, vector)` sorted by
/// class index then atom id.
pub fn encode(entries: &[(u32, u32, &Quantized)]) -> Vec<u8> {
    let mut classes: Vec<(u32, u32, u32)> = Vec::new();
    for (index, (class, _, _)) in entries.iter().enumerate() {
        match classes.last_mut() {
            Some((last, _, count)) if last == class => *count += 1,
            _ => classes.push((*class, index as u32, 1)),
        }
    }
    let mut w = Writer::with_capacity(16 + entries.len() * (4 + CODE_BYTES + DIMS + 4));
    w.u32(DIMS as u32);
    w.u32(classes.len() as u32);
    for (class, first, count) in &classes {
        w.u32(*class);
        w.u32(*first);
        w.u32(*count);
    }
    w.u32(entries.len() as u32);
    for (_, atom, _) in entries {
        w.u32(*atom);
    }
    for (_, _, vector) in entries {
        w.raw(&vector.code);
    }
    for (_, _, vector) in entries {
        w.raw(&vector.values.map(|v| v as u8));
    }
    for (_, _, vector) in entries {
        w.f32(vector.scale);
    }
    w.into_bytes()
}

/// Decodes the vectors section into `(class index, local atom id, vector)`.
pub fn decode(bytes: &[u8]) -> Result<Vec<(u32, u32, Quantized)>> {
    let mut r = Reader::new(bytes);
    if r.u32()? as usize != DIMS {
        return Err(KiwiError::Corrupt("vectors of another dimension".into()));
    }
    let class_count = r.u32()? as usize;
    let mut classes = Vec::with_capacity(class_count.min(r.remaining()));
    for _ in 0..class_count {
        classes.push((r.u32()?, r.u32()? as usize, r.u32()? as usize));
    }
    let total = r.u32()? as usize;
    if total
        .checked_mul(4 + CODE_BYTES + DIMS + 4)
        .is_none_or(|n| n > r.remaining())
    {
        return Err(KiwiError::Corrupt("the vectors section is truncated".into()));
    }
    let mut atoms = Vec::with_capacity(total);
    for _ in 0..total {
        atoms.push(r.u32()?);
    }
    let codes = r.take(total * CODE_BYTES)?;
    let values = r.take(total * DIMS)?;
    let mut scales = Vec::with_capacity(total);
    for _ in 0..total {
        scales.push(r.f32()?);
    }
    r.finish("vectors")?;
    let mut out = Vec::with_capacity(total);
    let mut expected = 0usize;
    for (class, first, count) in classes {
        let end = first
            .checked_add(count)
            .filter(|end| *end <= total)
            .ok_or_else(|| KiwiError::Corrupt("vector classes are out of range".into()))?;
        if first != expected {
            return Err(KiwiError::Corrupt("vector classes are out of order".into()));
        }
        for index in first..end {
            let mut code = [0u8; CODE_BYTES];
            code.copy_from_slice(&codes[index * CODE_BYTES..(index + 1) * CODE_BYTES]);
            let mut vals = [0i8; DIMS];
            for (slot, byte) in vals.iter_mut().zip(&values[index * DIMS..(index + 1) * DIMS]) {
                *slot = *byte as i8;
            }
            let atom = *atoms
                .get(index)
                .ok_or_else(|| KiwiError::Corrupt("a vector entry is out of range".into()))?;
            out.push((
                class,
                atom,
                Quantized {
                    code,
                    values: vals,
                    scale: scales[index],
                },
            ));
        }
        expected = end;
    }
    if expected != total {
        return Err(KiwiError::Corrupt(
            "vector classes do not cover every entry".into(),
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn quantization_keeps_direction_and_round_trips() {
        let mut v = vec![0.0f32; 384];
        v[0] = 3.0;
        v[1] = -4.0;
        v[300] = 100.0;
        let q = Quantized::from_f32(&v).unwrap();
        assert_eq!(q.code[0] & 0b11, 0b01, "the sign bits");
        assert_eq!(q.values[1], -127);
        assert!((f32::from(q.values[0]) * q.scale - 0.6).abs() < 0.01);
        assert!(Quantized::from_f32(&[f32::NAN]).is_err());
        let other = Quantized::from_f32(&[1.0; 8]).unwrap();
        let entries = vec![(0, 2, &q), (0, 5, &other), (3, 1, &q)];
        let bytes = encode(&entries);
        let back = decode(&bytes).unwrap();
        assert_eq!(back.len(), 3);
        assert_eq!((back[2].0, back[2].1), (3, 1));
        assert_eq!(back[1].2, other);
        assert!(decode(&bytes[..bytes.len() - 2]).is_err());
    }
}
