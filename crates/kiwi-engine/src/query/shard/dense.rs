//! The dense tier on a shard: an exact scan of the allowed codes by Hamming distance
//! (phase 1) and int8 rescoring of the global candidates it holds (phase 2). Codes and
//! rescored values are read straight from the host, past the block cache.

use std::collections::{BTreeSet, BinaryHeap};

use kiwi_core::segment::section;
use kiwi_core::{ClassId, KiwiError, Result};
use kiwi_index::vectors::{CODE_BYTES, DIMS};

use super::{Access, DENSE_CANDIDATES, Filter, Held, ShardEngine, u32_le};

/// A class's entries in a vectors section: `(class index, first entry, entries)`.
type VectorClass = (u32, u32, u32);
/// A dense candidate: `(Hamming distance, ordinal)`.
type Near = (u32, u32);

/// Vector entries read per range during a scan.
const SCAN_CHUNK: u32 = 4_096;

/// A query embedding cut to [`DIMS`], normalised, with its sign bits.
pub struct QueryVector {
    values: [f32; DIMS],
    code: [u8; CODE_BYTES],
}

impl QueryVector {
    /// Prepares an embedding; one that is not finite is refused.
    pub fn new(vector: &[f32]) -> Result<Self> {
        if vector.iter().any(|v| !v.is_finite()) {
            return Err(KiwiError::InvalidInput("a query vector is not finite".into()));
        }
        let mut values = [0f32; DIMS];
        for (slot, v) in values.iter_mut().zip(vector) {
            *slot = *v;
        }
        let norm = values.iter().map(|v| v * v).sum::<f32>().sqrt();
        if norm > 0.0 {
            for v in &mut values {
                *v /= norm;
            }
        }
        let mut code = [0u8; CODE_BYTES];
        for (i, v) in values.iter().enumerate() {
            if *v > 0.0 {
                code[i / 8] |= 1 << (i % 8);
            }
        }
        Ok(Self { values, code })
    }

    /// The Hamming distance of a stored code.
    pub fn distance(&self, code: &[u8]) -> u32 {
        self.code
            .iter()
            .zip(code)
            .map(|(a, b)| (a ^ b).count_ones())
            .sum()
    }

    /// The int8 dot product with a stored vector, summed in dimension order.
    pub fn dot(&self, values: &[i8; DIMS], scale: f32) -> f64 {
        let sum: f64 = self
            .values
            .iter()
            .zip(values)
            .map(|(q, v)| f64::from(*q) * f64::from(*v))
            .sum();
        sum * f64::from(scale)
    }
}

impl ShardEngine {
    /// The vector classes a request may scan, as class indexes of each held segment.
    pub(super) fn vector_access(&self, access: &Access, classes: &[String]) -> Result<Access> {
        let allowed: BTreeSet<ClassId> = classes
            .iter()
            .map(|c| ClassId::from_hex(c))
            .collect::<Result<_>>()?;
        Ok(Access {
            allowed: self
                .segments
                .iter()
                .map(|(index, held)| {
                    (
                        *index,
                        held.classes
                            .iter()
                            .enumerate()
                            .map(|(i, c)| allowed.contains(c) && access.allows(*index, i as u32))
                            .collect(),
                    )
                })
                .collect(),
        })
    }

    /// The vector section's class table of a held segment and its number of entries.
    fn vector_table(&self, held: &Held) -> Result<(Vec<VectorClass>, u32)> {
        let kind = section::VECTORS;
        let head = held.reader.range(kind, 0, 8)?;
        if u32_le(&head, 0)? as usize != DIMS {
            return Err(KiwiError::Corrupt("vectors of another dimension".into()));
        }
        let classes = u32_le(&head, 4)?;
        let table = held.reader.range(kind, 8, 12 * u64::from(classes) + 4)?;
        let mut out = Vec::with_capacity(classes as usize);
        for i in 0..classes as usize {
            out.push((
                u32_le(&table, i * 12)?,
                u32_le(&table, i * 12 + 4)?,
                u32_le(&table, i * 12 + 8)?,
            ));
        }
        let total = u32_le(&table, classes as usize * 12)?;
        Ok((out, total))
    }

    /// Calls `each(segment, local, ordinal, code)` for every live vector of the allowed
    /// classes that passes the filters, reading codes only when `codes`.
    fn each_vector(
        &self,
        access: &Access,
        filter: &Filter<'_>,
        codes: bool,
        mut each: impl FnMut(u32, &[u8]),
    ) -> Result<()> {
        for (&segment, held) in &self.segments {
            let (table, total) = self.vector_table(held)?;
            let atoms_base = 12 + 12 * table.len() as u64;
            let codes_base = atoms_base + 4 * u64::from(total);
            let section_base = held.reader.header().require(section::VECTORS)?.offset;
            for (class, first, count) in table {
                if !access.allows(segment, class) {
                    continue;
                }
                let mut at = first;
                while at < first + count {
                    let n = SCAN_CHUNK.min(first + count - at);
                    let atoms = held.reader.range(
                        section::VECTORS,
                        atoms_base + 4 * u64::from(at),
                        4 * u64::from(n),
                    )?;
                    let chunk = if codes {
                        self.blocks.read_direct(
                            &held.id,
                            section_base + codes_base + CODE_BYTES as u64 * u64::from(at),
                            CODE_BYTES as u64 * u64::from(n),
                        )?
                    } else {
                        Vec::new()
                    };
                    for i in 0..n as usize {
                        let local = u32_le(&atoms, i * 4)?;
                        let Some((ord, doc)) = self.ord_of(segment, local)? else {
                            continue;
                        };
                        if !filter.is_open() && !self.passes(filter, doc)? {
                            continue;
                        }
                        let code = chunk
                            .get(i * CODE_BYTES..(i + 1) * CODE_BYTES)
                            .unwrap_or_default();
                        each(ord, code);
                    }
                    at += n;
                }
            }
        }
        Ok(())
    }

    /// Phase 1 of the dense tier: the nearest stored codes of each query by Hamming
    /// distance, ties by ordinal; or nothing when the shard holds more live vectors in
    /// the view (passing the filters) than one exact scan may read.
    pub(super) fn scan(
        &self,
        vectors: &[QueryVector],
        access: &Access,
        filter: &Filter<'_>,
    ) -> Result<(Vec<Vec<Near>>, bool)> {
        let mut live = 0usize;
        self.each_vector(access, filter, false, |_, _| live += 1)?;
        // The count reads atom lists only; the codes are read when they fit.
        if live > self.dense_cap {
            return Ok((vec![Vec::new(); vectors.len()], true));
        }
        let mut heaps: Vec<BinaryHeap<Near>> = vec![BinaryHeap::new(); vectors.len()];
        self.each_vector(access, filter, true, |ord, code| {
            for (query, heap) in vectors.iter().zip(heaps.iter_mut()) {
                let entry = (query.distance(code), ord);
                if heap.len() < DENSE_CANDIDATES {
                    heap.push(entry);
                } else if heap.peek().is_some_and(|worst| entry < *worst) {
                    heap.pop();
                    heap.push(entry);
                }
            }
        })?;
        Ok((
            heaps.into_iter().map(BinaryHeap::into_sorted_vec).collect(),
            false,
        ))
    }

    /// The int8 score of the stored vector of `local` (of class index `class`) against
    /// `query`: the entry is found by binary search over the class's atoms (cached), its
    /// values read straight from the host.
    pub(super) fn rescore(
        &self,
        segment: u32,
        local: u32,
        class: u32,
        query: &QueryVector,
    ) -> Result<Option<f64>> {
        let held = self.held(segment)?;
        let (table, total) = self.vector_table(held)?;
        let Some(&(_, first, count)) = table.iter().find(|(c, _, _)| *c == class) else {
            return Ok(None);
        };
        let atoms_base = 12 + 12 * table.len() as u64;
        let (mut lo, mut hi) = (first, first + count);
        let mut entry = None;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let atom = u32_le(
                &held
                    .reader
                    .range(section::VECTORS, atoms_base + 4 * u64::from(mid), 4)?,
                0,
            )?;
            match atom.cmp(&local) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    entry = Some(u64::from(mid));
                    break;
                }
            }
        }
        let Some(i) = entry else {
            return Ok(None);
        };
        let total = u64::from(total);
        let section_base = held.reader.header().require(section::VECTORS)?.offset;
        let values_base = atoms_base + 4 * total + CODE_BYTES as u64 * total;
        let scales_base = values_base + DIMS as u64 * total;
        let values = self.blocks.read_direct(
            &held.id,
            section_base + values_base + DIMS as u64 * i,
            DIMS as u64,
        )?;
        let scale = held.reader.range(section::VECTORS, scales_base + 4 * i, 4)?;
        let mut stored = [0i8; DIMS];
        for (slot, byte) in stored.iter_mut().zip(&values) {
            *slot = *byte as i8;
        }
        Ok(Some(query.dot(&stored, f32::from_bits(u32_le(&scale, 0)?))))
    }
}
