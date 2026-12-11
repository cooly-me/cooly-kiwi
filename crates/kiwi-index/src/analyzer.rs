//! The text analyzer shared by indexing and querying.
//!
//! A token is a run of alphanumeric characters (any script, combining marks included).
//! Tokens of 40 bytes or more are dropped, the rest are lowercased (and composed, NFC).
//! Each token gives:
//!
//! - its **main term**: an ASCII token stemmed with the Snowball English stemmer
//!   (`payments` → `payment`); any other token as written, lowercased, so Vietnamese
//!   `toán` and `toàn` stay two words;
//! - its **folded term**, `~` and the token folded to ASCII and stemmed (`~toan`), when
//!   folding changes it: one field holds both, and a query matches the folded term at a
//!   lower weight, so `thanh toan` typed without diacritics still finds `thanh toán`;
//! - in a Vietnamese atom (one whose text holds a letter only Vietnamese writes, such
//!   as `ư`, `đ` or `ế`), the **syllable bigram** of each token with the one before it,
//!   folded (`thanh toan`): Vietnamese words are mostly two syllables, and a bigram
//!   scores the word, not two unrelated syllables.
//!
//! A field's length counts main terms only. A query gives every token's main term, its
//! folded term, the folded form as a main term (an ASCII document has only main terms)
//! and the bigram of each pair of consecutive tokens, each with its weight
//! ([`QueryTerm`]); an English query's bigrams and folded terms find nothing in English
//! atoms, so English ranking is the stemmed unigrams alone.

use std::borrow::Cow;

use frostem::{Algorithm, Stemmer};
use unicode_normalization::UnicodeNormalization;

use crate::fold_table::FOLD;

/// The analyzer's revision, part of the compile revision: a change of analysis changes
/// every compile key, so every document is analysed again.
pub const ANALYZER_REVISION: &str = "analyzer-2";

/// The first character of a folded term. Tokens are alphanumeric, so no main term
/// starts with it; a bigram holds a space, which no unigram does.
pub const FOLDED_PREFIX: char = '~';

/// The weight of a query's main terms.
pub const MAIN_WEIGHT: f64 = 1.0;
/// The weight of a query's folded terms (and of the folded form looked up as a main
/// term): a match that ignores diacritics counts less than one that keeps them.
pub const FOLDED_WEIGHT: f64 = 0.5;
/// The weight of a query's syllable bigrams.
pub const BIGRAM_WEIGHT: f64 = 0.5;

/// Tokens of this many bytes or more are dropped (hashes, base64, long URLs).
const MAX_TOKEN_BYTES: usize = 40;

/// The most tokens of one query that are looked up; the rest are ignored.
pub const MAX_QUERY_TOKENS: usize = 32;

/// One term of a query and its weight.
#[derive(Debug, Clone, PartialEq)]
pub struct QueryTerm {
    /// The term as indexed.
    pub term: String,
    /// Its weight in the score.
    pub weight: f64,
}

/// The analysed forms of one token.
struct Forms {
    /// The main term.
    main: String,
    /// The token folded to ASCII and stemmed.
    folded: String,
}

/// A reusable analyzer (it owns the stemmer and scratch buffers).
pub struct Analyzer {
    stemmer: Stemmer,
    lower: String,
    folded: String,
}

impl std::fmt::Debug for Analyzer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Analyzer")
    }
}

impl Default for Analyzer {
    fn default() -> Self {
        Self::new()
    }
}

fn is_combining_mark(ch: char) -> bool {
    matches!(ch as u32, 0x0300..=0x036F | 0x1AB0..=0x1AFF | 0x1DC0..=0x1DFF | 0x20D0..=0x20FF | 0xFE20..=0xFE2F)
}

/// Whether `text` holds a letter only Vietnamese writes: `ă`, `đ`, `ơ`, `ư`, a vowel of
/// the Latin Extended Additional block (`ạ`, `ế`, `ữ`…), or the hook above or dot below
/// as a combining mark.
pub fn is_vietnamese(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch,
            'ă' | 'Ă' | 'đ' | 'Đ' | 'ơ' | 'Ơ' | 'ư' | 'Ư' | '\u{1EA0}'..='\u{1EF9}' | '\u{0309}' | '\u{0323}'
        )
    })
}

/// Calls `token` with every token of `text`, in order.
fn tokens(text: &str, mut token: impl FnMut(&str)) {
    let mut start: Option<usize> = None;
    for (offset, ch) in text.char_indices() {
        let inside = ch.is_alphanumeric() || (start.is_some() && is_combining_mark(ch));
        if inside {
            if start.is_none() {
                start = Some(offset);
            }
        } else if let Some(begin) = start.take() {
            token(&text[begin..offset]);
        }
    }
    if let Some(begin) = start {
        token(&text[begin..]);
    }
}

impl Analyzer {
    /// A new analyzer.
    pub fn new() -> Self {
        Self {
            stemmer: Stemmer::new(Algorithm::English),
            lower: String::new(),
            folded: String::new(),
        }
    }

    fn stem(&self, word: &str) -> String {
        match self.stemmer.stem(word) {
            Cow::Borrowed(term) => term.to_owned(),
            Cow::Owned(term) => term,
        }
    }

    /// The forms of a raw token, or `None` for a token too long to index.
    fn forms(&mut self, raw: &str) -> Option<Forms> {
        if raw.len() >= MAX_TOKEN_BYTES {
            return None;
        }
        self.lower.clear();
        if raw.is_ascii() {
            self.lower.push_str(raw);
            self.lower.make_ascii_lowercase();
            let main = self.stem(&self.lower);
            return Some(Forms {
                folded: main.clone(),
                main,
            });
        }
        for ch in raw.nfc() {
            self.lower.extend(ch.to_lowercase());
        }
        self.folded.clear();
        for ch in self.lower.chars() {
            if is_combining_mark(ch) {
                continue;
            }
            match FOLD.binary_search_by_key(&ch, |(from, _)| *from) {
                Ok(index) => self.folded.push_str(FOLD[index].1),
                Err(_) => self.folded.push(ch),
            }
        }
        // Some lowercase letters fold to capitals (small capitals such as `ᴀ`, and
        // `ǥ`), so the folded form is lowercased again.
        self.folded.make_ascii_lowercase();
        let folded = self.stem(&self.folded);
        Some(Forms {
            main: self.lower.clone(),
            folded,
        })
    }

    /// Calls `emit(term, counted)` with every index term of one field's `text`, in
    /// order (repeated terms repeat). `counted` is true for main terms, the ones a
    /// field's length counts; folded terms follow their main term, and with `bigrams`
    /// (a Vietnamese atom) each token after the first is followed by its bigram.
    pub fn index_terms(&mut self, text: &str, bigrams: bool, mut emit: impl FnMut(&str, bool)) {
        let mut previous: Option<String> = None;
        tokens(text, |raw| {
            let Some(forms) = self.forms(raw) else {
                previous = None;
                return;
            };
            emit(&forms.main, true);
            if forms.folded != forms.main {
                emit(&format!("{FOLDED_PREFIX}{}", forms.folded), false);
            }
            if bigrams {
                if let Some(before) = &previous {
                    emit(&format!("{before} {}", forms.folded), false);
                }
                previous = Some(forms.folded);
            }
        });
    }

    /// The terms of a query, each once with its highest weight, in order of first
    /// appearance: for each of its first [`MAX_QUERY_TOKENS`] tokens the main term, the
    /// folded term and the folded form as a main term, and the bigram of each pair of
    /// consecutive tokens.
    pub fn query_terms(&mut self, text: &str) -> Vec<QueryTerm> {
        let mut forms: Vec<Option<Forms>> = Vec::new();
        tokens(text, |raw| {
            if forms.len() < MAX_QUERY_TOKENS {
                forms.push(self.forms(raw));
            }
        });
        let mut out: Vec<QueryTerm> = Vec::new();
        let mut add = |term: String, weight: f64| match out.iter_mut().find(|t| t.term == term) {
            Some(existing) => existing.weight = existing.weight.max(weight),
            None => out.push(QueryTerm { term, weight }),
        };
        let mut previous: Option<&str> = None;
        for token in &forms {
            let Some(token) = token else {
                previous = None;
                continue;
            };
            add(token.main.clone(), MAIN_WEIGHT);
            add(format!("{FOLDED_PREFIX}{}", token.folded), FOLDED_WEIGHT);
            if token.folded != token.main {
                add(token.folded.clone(), FOLDED_WEIGHT);
            }
            if let Some(before) = previous {
                add(format!("{before} {}", token.folded), BIGRAM_WEIGHT);
            }
            previous = Some(&token.folded);
        }
        out
    }

    /// Every main term of `text`, in order.
    pub fn collect(&mut self, text: &str) -> Vec<String> {
        let mut out = Vec::new();
        self.index_terms(text, false, |term, counted| {
            if counted {
                out.push(term.to_owned());
            }
        });
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(analyzer: &mut Analyzer, text: &str, bigrams: bool) -> Vec<String> {
        let mut out = Vec::new();
        analyzer.index_terms(text, bigrams, |term, _| out.push(term.to_owned()));
        out
    }

    #[test]
    fn ascii_tokens_are_stemmed_and_others_keep_their_diacritics() {
        let mut analyzer = Analyzer::new();
        assert_eq!(
            analyzer.collect("Thanh toán trả góp, ĐƯỜNG payments!"),
            vec!["thanh", "toán", "trả", "góp", "đường", "payment"]
        );
        assert_eq!(
            analyzer.collect("Idempotency-Keys ADR-005"),
            vec!["idempot", "key", "adr", "005"]
        );
        assert_eq!(analyzer.collect("決済 платеж"), vec!["決済", "платеж"]);
        let long = "a".repeat(40);
        assert_eq!(
            analyzer.collect(&format!("short {long} end")),
            vec!["short", "end"]
        );
    }

    #[test]
    fn folded_terms_follow_their_main_term() {
        let mut analyzer = Analyzer::new();
        assert_eq!(
            index(&mut analyzer, "toán payments Straße", false),
            vec!["toán", "~toan", "payment", "straße", "~strass"]
        );
        assert_eq!(
            index(&mut analyzer, "ǥrid", false),
            vec!["ǥrid", "~grid"],
            "a letter folding to a capital is lowercased again"
        );
    }

    #[test]
    fn decomposed_text_reads_like_composed_text() {
        let mut analyzer = Analyzer::new();
        let composed = "Thanh toán đơn hàng";
        let decomposed: String = composed.nfd().collect();
        assert_ne!(composed, decomposed);
        assert_eq!(analyzer.collect(&decomposed), analyzer.collect(composed));
    }

    #[test]
    fn vietnamese_atoms_index_syllable_bigrams() {
        let mut analyzer = Analyzer::new();
        assert!(is_vietnamese("Hoàn tiền cho khách hàng"));
        assert!(!is_vietnamese("Café au lait, naïve"));
        assert_eq!(
            index(&mut analyzer, "kinh doanh toán", true),
            vec!["kinh", "doanh", "kinh doanh", "toán", "~toan", "doanh toan"]
        );
    }

    #[test]
    fn a_query_looks_up_every_form_with_its_weight() {
        let mut analyzer = Analyzer::new();
        let terms = analyzer.query_terms("thanh toán");
        let names: Vec<(&str, f64)> = terms.iter().map(|t| (t.term.as_str(), t.weight)).collect();
        assert_eq!(
            names,
            vec![
                ("thanh", MAIN_WEIGHT),
                ("~thanh", FOLDED_WEIGHT),
                ("toán", MAIN_WEIGHT),
                ("~toan", FOLDED_WEIGHT),
                ("toan", FOLDED_WEIGHT),
                ("thanh toan", BIGRAM_WEIGHT),
            ]
        );
        // A repeated term keeps its highest weight.
        let terms = analyzer.query_terms("toan toán");
        assert_eq!(terms[0].term, "toan");
        assert_eq!(terms[0].weight, MAIN_WEIGHT);
    }

    #[test]
    fn the_table_is_sorted() {
        assert!(FOLD.windows(2).all(|pair| pair[0].0 < pair[1].0));
    }
}
