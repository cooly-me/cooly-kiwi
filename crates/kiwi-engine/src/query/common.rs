//! Pure helpers shared by the shard and the coordinator: scoring constants, budget
//! fitting, the per-query floor, literal matching.

/// BM25 `k1`.
pub const K1: f64 = 1.2;
/// The weight of each BM25F field: title, breadcrumb, abstract, body.
pub const FIELD_WEIGHTS: [f64; 4] = [3.0, 1.5, 0.25, 1.0];
/// The length normalisation of each field: titles and breadcrumbs are a few words, and
/// the body's 0.75 would rank a short title missing a word above a longer one with all.
pub const FIELD_B: [f64; 4] = [0.3, 0.3, 0.5, 0.75];

/// Tokens of an item's frame in an answer (its fields' names and punctuation).
pub const ITEM_OVERHEAD: u32 = 12;
/// Tokens of a summary's frame.
pub const SUMMARY_OVERHEAD: u32 = 4;
/// Tokens of a map node's frame.
pub const NODE_OVERHEAD: u32 = 6;
/// Tokens of a federated map's namespace node.
pub const NAMESPACE_NODE_TOKENS: u32 = 6;
/// The most characters of a match's line a `literal` search gives back.
pub const LITERAL_LINE_CHARS: usize = 240;
/// Characters of a long line kept before its match.
pub const LITERAL_LEAD_CHARS: usize = 80;

/// An atom id as the `kiwi://atom/{id}@{rev}` URI carries it: every byte but the
/// characters `encodeURIComponent` keeps (`A-Z a-z 0-9 - _ . ! ~ * ' ( )`) percent-encoded,
/// so `/`, `#`, `:` and `@` never read as parts of the URI.
pub fn encode_atom_id(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The atom id a `kiwi://atom/` URI carries: its percent-escapes decoded (an id written
/// without them reads as itself). `None` for a malformed escape or bytes that are not UTF-8.
pub fn decode_atom_id(encoded: &str) -> Option<String> {
    let bytes = encoded.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = encoded.get(i + 1..i + 3)?;
            if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The tokens a `namespace:` prefix adds to an id: the query module has no tokenizer,
/// so a prefix counts a token for every four bytes, at least one.
pub fn namespace_tokens(namespace: &str) -> u32 {
    u32::try_from((namespace.len() + 1).div_ceil(4))
        .unwrap_or(u32::MAX)
        .max(1)
}

/// The tokens of text that no tokenizer counted: one for every four characters.
pub fn text_tokens(text: &str) -> u32 {
    u32::try_from(text.chars().count().div_ceil(4)).unwrap_or(u32::MAX)
}

/// What fits in a token budget.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetFit {
    /// How many items, from the top, are listed.
    pub included: usize,
    /// For each listed item, whether its L1 fits too.
    pub summaries: Vec<bool>,
    /// Tokens used.
    pub used: u32,
}

/// Fits ranked items into a budget, breadth first: every item that fits gets its L0 in
/// rank order (stopping at the first that does not), then the best get their L1 while
/// the budget lasts. `costs` holds each item's L0 cost and L1 extra cost.
pub fn fit_budget(costs: &[(u32, Option<u32>)], budget: u32) -> BudgetFit {
    let mut used = 0u32;
    let mut included = 0usize;
    for (base, _) in costs {
        if used.saturating_add(*base) > budget {
            break;
        }
        used += base;
        included += 1;
    }
    let mut summaries = Vec::with_capacity(included);
    for (_, extra) in costs.iter().take(included) {
        let fits = extra.is_some_and(|extra| used.saturating_add(extra) <= budget);
        if let (true, Some(extra)) = (fits, extra) {
            used += extra;
        }
        summaries.push(fits);
    }
    BudgetFit {
        included,
        summaries,
        used,
    }
}

/// A set of the queries of one search: bit `i` is query `i` of the request.
pub type QueryMask = u32;

/// The mask of query `index` alone.
pub fn query_bit(index: usize) -> QueryMask {
    1 << index
}

/// Keeps every item that is one of its query's own best (a non-empty mask) among the
/// first `limit` of `items` (ranked best first), as far as `limit` allows: each one found
/// below the cut takes the place of the lowest kept item that is no query's own best,
/// which moves to just below the cut. The order is otherwise kept.
pub fn cover_queries<T>(items: &mut Vec<T>, limit: usize, queries: impl Fn(&T) -> QueryMask) {
    if limit == 0 {
        return;
    }
    let mut next = limit;
    while next < items.len() {
        if queries(&items[next]) == 0 {
            next += 1;
            continue;
        }
        let Some(spare) = (0..limit).rev().find(|&slot| queries(&items[slot]) == 0) else {
            return;
        };
        let promoted = items.remove(next);
        let demoted = items.remove(spare);
        items.insert(limit - 1, promoted);
        items.insert(limit, demoted);
        next += 1;
    }
}

/// Whether `anchor` names a part a long section with anchor `head` was split into
/// (`head~2`, `head~3`…).
pub fn is_part(head: &str, anchor: &str) -> bool {
    anchor
        .strip_prefix(head)
        .and_then(|rest| rest.strip_prefix('~'))
        .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

/// Where `needle` starts in `line`, in characters; `lower` is the needle in lower case
/// when the match ignores case.
pub fn literal_at(line: &str, needle: &str, lower: Option<&str>) -> Option<usize> {
    let Some(lower) = lower else {
        return line.find(needle).map(|at| line[..at].chars().count());
    };
    // Lower case can change a character's length: keep, for each byte of the lowered
    // line, the character of `line` it came from.
    let mut lowered = String::with_capacity(line.len());
    let mut origin = Vec::with_capacity(line.len());
    for (index, c) in line.chars().enumerate() {
        for l in c.to_lowercase() {
            let start = lowered.len();
            lowered.push(l);
            origin.resize(origin.len() + lowered.len() - start, index);
        }
    }
    lowered.find(lower).and_then(|at| origin.get(at).copied())
}

/// `line` whole, or cut around the character `at` with an ellipsis where it was cut.
pub fn literal_excerpt(line: &str, at: usize) -> String {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= LITERAL_LINE_CHARS {
        return line.to_owned();
    }
    let start = at
        .saturating_sub(LITERAL_LEAD_CHARS)
        .min(chars.len() - LITERAL_LINE_CHARS);
    let end = start + LITERAL_LINE_CHARS;
    let mut text = String::new();
    if start > 0 {
        text.push('…');
    }
    text.extend(&chars[start..end]);
    if end < chars.len() {
        text.push('…');
    }
    text
}

/// A score rounded to four decimals, as answers carry it.
pub fn round_score(score: f64) -> f64 {
    (score * 10_000.0).round() / 10_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(items: &[(&'static str, QueryMask)], limit: usize) -> Vec<&'static str> {
        items.iter().take(limit).map(|(name, _)| *name).collect()
    }

    #[test]
    fn each_query_keeps_its_own_best_above_the_cut() {
        let mut items = vec![("a", 0b01), ("b", 0), ("c", 0b01), ("d", 0), ("e", 0b10)];
        cover_queries(&mut items, 3, |item| item.1);
        assert_eq!(names(&items, 5), ["a", "c", "e", "b", "d"]);
        let mut items = vec![("a", 0), ("b", 0), ("c", 0), ("d", 0b01), ("e", 0b10)];
        cover_queries(&mut items, 3, |item| item.1);
        assert_eq!(names(&items, 5), ["a", "d", "e", "b", "c"]);
        let order = vec![("a", 0b01), ("b", 0b10), ("c", 0), ("d", 0)];
        let mut items = order.clone();
        cover_queries(&mut items, 2, |item| item.1);
        assert_eq!(items, order);
        let mut items = vec![("a", 0b001), ("b", 0b010), ("c", 0b100)];
        cover_queries(&mut items, 1, |item| item.1);
        assert_eq!(names(&items, 1), ["a"]);
    }

    #[test]
    fn split_parts_continue_their_section() {
        assert!(is_part("pricing", "pricing~2"));
        assert!(is_part("", "~3"));
        assert!(!is_part("pricing", "pricing"));
        assert!(!is_part("pricing", "pricing~"));
        assert!(!is_part("pricing", "pricing~2a"));
        assert!(!is_part("pricing", "pricing-tiers"));
    }

    #[test]
    fn a_literal_is_found_where_it_starts_in_any_case() {
        assert_eq!(literal_at("Đặt lịch với Người địa phương", "người", None), None);
        assert_eq!(
            literal_at("Đặt lịch với Người địa phương", "người", Some("người")),
            Some(13)
        );
        assert_eq!(literal_at("đặt LỊCH", "Lịch", Some("lịch")), Some(4));
        assert_eq!(literal_at("İstanbul KIWI", "kiwi", Some("kiwi")), Some(9));
        assert_eq!(literal_at("kiwi_read takes ids", "ids", None), Some(16));
    }

    #[test]
    fn a_long_line_is_cut_around_its_match() {
        let line = format!("{}needle{}", "a".repeat(300), "b".repeat(300));
        let text = literal_excerpt(&line, 300);
        assert!(text.starts_with('…') && text.ends_with('…'), "{text}");
        assert!(text.contains("needle"));
        assert_eq!(text.chars().count(), LITERAL_LINE_CHARS + 2);
        assert_eq!(literal_excerpt("short line", 0), "short line");
        let end = format!("{}needle", "a".repeat(400));
        assert!(literal_excerpt(&end, 400).ends_with("needle"));
    }

    #[test]
    fn budgets_fit_breadth_first() {
        let fit = fit_budget(&[(10, Some(5)), (10, Some(5)), (10, None), (40, None)], 32);
        assert_eq!(fit.included, 3);
        assert_eq!(fit.summaries, vec![false, false, false]);
        let fit = fit_budget(&[(10, Some(5)), (10, Some(5))], 26);
        assert_eq!((fit.included, fit.used), (2, 25));
        assert_eq!(fit.summaries, vec![true, false]);
        assert_eq!(namespace_tokens("acme"), 2);
    }

    #[test]
    fn atom_ids_are_percent_encoded_in_uris() {
        let id = "acme:guide/thanh toán#a(b)~@1";
        let encoded = encode_atom_id(id);
        assert_eq!(encoded, "acme%3Aguide%2Fthanh%20to%C3%A1n%23a(b)~%401");
        assert_eq!(decode_atom_id(&encoded).as_deref(), Some(id));
        // An id written without escapes reads as itself; a broken escape is no id.
        assert_eq!(decode_atom_id("guide/a#b").as_deref(), Some("guide/a#b"));
        assert_eq!(decode_atom_id("a%2"), None);
        assert_eq!(decode_atom_id("a%zz"), None);
        assert_eq!(decode_atom_id("a%+1"), None);
        assert_eq!(decode_atom_id("%C3"), None);
    }
}
