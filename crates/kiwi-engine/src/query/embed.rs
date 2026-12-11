//! A deterministic stand-in for an embedding model: feature hashing of words and word
//! pairs into [`DIMS`] dimensions. It needs no model and is not semantic; tests and
//! Kiwi-Bench use it so that dense retrieval runs the same everywhere.

use kiwi_core::text;
use kiwi_index::vectors::DIMS;

/// The hash embedder's model name.
pub const HASH_MODEL: &str = "hash-v1";

/// The vector of `text`.
pub fn hash_embed(text_in: &str) -> Vec<f32> {
    let folded = text::fold(text_in);
    let words: Vec<String> = text::words(&folded)
        .into_iter()
        .map(|w| w.trim_end_matches('s').to_owned())
        .filter(|w| w.len() > 2)
        .collect();
    let mut vector = vec![0.0f32; DIMS];
    let mut add = |feature: &str, weight: f32| {
        let hash = blake3::hash(feature.as_bytes());
        let bytes = hash.as_bytes();
        let bucket = usize::from(u16::from_le_bytes([bytes[0], bytes[1]])) % DIMS;
        let sign = if bytes[2] & 1 == 0 { 1.0 } else { -1.0 };
        vector[bucket] += sign * weight;
    };
    for word in &words {
        add(word, 1.0);
    }
    for pair in words.windows(2) {
        add(&format!("{} {}", pair[0], pair[1]), 0.5);
    }
    vector
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_text_gives_the_same_vector() {
        assert_eq!(hash_embed("Idempotency keys"), hash_embed("idempotency KEYS"));
        assert_ne!(hash_embed("ledger"), hash_embed("payout"));
        assert_eq!(hash_embed("a").len(), DIMS);
    }
}
