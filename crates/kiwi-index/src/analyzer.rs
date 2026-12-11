//! The text analyzer shared by indexing and querying.
//!
//! A token is a run of alphanumeric characters (any script, combining marks included).
//! Tokens of 40 bytes or more are dropped, the rest are lowercased (and composed, NFC).
//! Each token gives:
//!
//! - its **main term**: the token folded to ASCII where a folding exists and stemmed
//!   with the Snowball English stemmer (`payments` → `payment`, `toán` → `toan`), so a
//!   query typed without diacritics finds the same words;
//! - when folding changed it, its **exact term**, `^` and the token as written,
//!   lowercased (`^toán`): Vietnamese `toán` and `toàn` fold alike, and a query that
//!   keeps its diacritics scores the exact word higher;
//! - in a Vietnamese atom (one whose text holds a letter only Vietnamese writes, such
//!   as `ư`, `đ` or `ế`), the **syllable bigram** of each token with the one before it,
//!   folded (`thanh toan`): Vietnamese words are mostly two syllables.
//!
//! A field's length counts main terms only. A query gives every token's main term, its
//! exact term when it has diacritics and the bigram of each pair of consecutive tokens,
//! each with its kind ([`QueryTerm`]); the query side weighs them: exact terms and
//! bigrams add to the main terms' score, so English, and Vietnamese typed without
//! diacritics, rank on the folded unigrams alone.

use std::borrow::Cow;

use frostem::{Algorithm, Stemmer};
use unicode_normalization::UnicodeNormalization;

use crate::fold_table::FOLD;

/// The analyzer's revision, part of the compile revision: a change of analysis changes
/// every compile key, so every document is analysed again.
pub const ANALYZER_REVISION: &str = "analyzer-2";

/// The first character of an exact term. Tokens are alphanumeric, so no main term
/// starts with it; a bigram holds a space, which no unigram does.
pub const EXACT_PREFIX: char = '^';

/// Tokens of this many bytes or more are dropped (hashes, base64, long URLs).
const MAX_TOKEN_BYTES: usize = 40;

/// The most tokens of one query that are looked up; the rest are ignored.
pub const MAX_QUERY_TOKENS: usize = 32;

/// What a query term is, which decides its weight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum TermKind {
    /// A main term: folded and stemmed.
    Main,
    /// A token as written, with its diacritics.
    Exact,
    /// A syllable bigram.
    Bigram,
}

/// One term of a query and what it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryTerm {
    /// The term as indexed.
    pub term: String,
    /// What it is.
    pub kind: TermKind,
}

/// The analysed forms of one token.
struct Forms {
    /// The main term: folded and stemmed.
    main: String,
    /// The token as written, lowercased, when folding changed it.
    exact: Option<String>,
    /// The token folded, unstemmed, for bigrams.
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
                main,
                exact: None,
                folded: self.lower.clone(),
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
        let main = self.stem(&self.folded);
        Some(Forms {
            main,
            exact: (self.lower != self.folded).then(|| self.lower.clone()),
            folded: self.folded.clone(),
        })
    }

    /// Calls `emit(term, counted)` with every index term of one field's `text`, in
    /// order (repeated terms repeat). `counted` is true for main terms, the ones a
    /// field's length counts; exact terms follow their main term, and with `bigrams` (a
    /// Vietnamese atom) each token after the first is followed by its bigram.
    pub fn index_terms(&mut self, text: &str, bigrams: bool, mut emit: impl FnMut(&str, bool)) {
        let mut previous: Option<String> = None;
        tokens(text, |raw| {
            let Some(forms) = self.forms(raw) else {
                previous = None;
                return;
            };
            emit(&forms.main, true);
            if let Some(exact) = &forms.exact {
                emit(&format!("{EXACT_PREFIX}{exact}"), false);
            }
            if bigrams {
                if let Some(before) = &previous {
                    emit(&format!("{before} {}", forms.folded), false);
                }
                previous = Some(forms.folded);
            }
        });
    }

    /// The terms of a query, each once, in order of first appearance: for each of its
    /// first [`MAX_QUERY_TOKENS`] tokens the main term and its exact term, and the
    /// bigram of each pair of consecutive tokens.
    pub fn query_terms(&mut self, text: &str) -> Vec<QueryTerm> {
        let mut forms: Vec<Option<Forms>> = Vec::new();
        tokens(text, |raw| {
            if forms.len() < MAX_QUERY_TOKENS {
                forms.push(self.forms(raw));
            }
        });
        let mut out: Vec<QueryTerm> = Vec::new();
        let mut add = |term: String, kind: TermKind| {
            if !out.iter().any(|t| t.term == term) {
                out.push(QueryTerm { term, kind });
            }
        };
        let mut previous: Option<&str> = None;
        for token in &forms {
            let Some(token) = token else {
                previous = None;
                continue;
            };
            add(token.main.clone(), TermKind::Main);
            if let Some(exact) = &token.exact {
                add(format!("{EXACT_PREFIX}{exact}"), TermKind::Exact);
            }
            if let Some(before) = previous {
                add(format!("{before} {}", token.folded), TermKind::Bigram);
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
    fn main_terms_fold_and_stem() {
        let mut analyzer = Analyzer::new();
        assert_eq!(
            analyzer.collect("Thanh toán trả góp, ĐƯỜNG payments!"),
            vec!["thanh", "toan", "tra", "gop", "duong", "payment"]
        );
        assert_eq!(
            analyzer.collect("Idempotency-Keys ADR-005"),
            vec!["idempot", "key", "adr", "005"]
        );
        assert_eq!(analyzer.collect("Straße Æsir"), vec!["strass", "aesir"]);
        assert_eq!(analyzer.collect("ǥrid ᴀlpha"), analyzer.collect("grid alpha"));
        assert_eq!(analyzer.collect("決済 платеж"), vec!["決済", "платеж"]);
        let long = "a".repeat(40);
        assert_eq!(
            analyzer.collect(&format!("short {long} end")),
            vec!["short", "end"]
        );
    }

    #[test]
    fn exact_terms_follow_their_main_term() {
        let mut analyzer = Analyzer::new();
        assert_eq!(
            index(&mut analyzer, "toán payments", false),
            vec!["toan", "^toán", "payment"]
        );
    }

    #[test]
    fn decomposed_text_reads_like_composed_text() {
        let mut analyzer = Analyzer::new();
        let composed = "Thanh toán đơn hàng";
        let decomposed: String = composed.nfd().collect();
        assert_ne!(composed, decomposed);
        assert_eq!(
            index(&mut analyzer, &decomposed, true),
            index(&mut analyzer, composed, true)
        );
    }

    #[test]
    fn vietnamese_atoms_index_syllable_bigrams() {
        let mut analyzer = Analyzer::new();
        assert!(is_vietnamese("Hoàn tiền cho khách hàng"));
        assert!(!is_vietnamese("Café au lait, naïve"));
        assert_eq!(
            index(&mut analyzer, "kinh doanh toán", true),
            vec!["kinh", "doanh", "kinh doanh", "toan", "^toán", "doanh toan"]
        );
    }

    #[test]
    fn a_query_looks_up_every_form_with_its_weight() {
        let mut analyzer = Analyzer::new();
        let terms = analyzer.query_terms("thanh toán");
        let names: Vec<(&str, TermKind)> = terms.iter().map(|t| (t.term.as_str(), t.kind)).collect();
        assert_eq!(
            names,
            vec![
                ("thanh", TermKind::Main),
                ("toan", TermKind::Main),
                ("^toán", TermKind::Exact),
                ("thanh toan", TermKind::Bigram),
            ]
        );
        // Typed without diacritics, the same main terms.
        let plain = analyzer.query_terms("thanh toan");
        assert_eq!(plain[0].term, "thanh");
        assert_eq!(plain[1].term, "toan");
        assert_eq!(plain.len(), 3);
    }

    #[test]
    fn the_table_is_sorted() {
        assert!(FOLD.windows(2).all(|pair| pair[0].0 < pair[1].0));
    }
}
