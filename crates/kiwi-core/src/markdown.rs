//! The Markdown dialect Kiwi reads, and the plain text of an atom's body.
//!
//! An atom's plain text (what the body field is analysed from, and what an embedder
//! receives) is a function of its stored L2 body alone, so an index can be derived
//! again from a segment without the source document.

use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};

/// The Markdown extensions Kiwi parses with.
pub fn options() -> Options {
    Options::ENABLE_HEADING_ATTRIBUTES
        | Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
}

/// The plain text of an L2 body: its text and code, without the section headings that
/// start it and the sections merged into it (headings inside quotes or lists are text).
/// Blocks end with a line break, soft and hard breaks become spaces.
pub fn plain_text(body: &str) -> String {
    let mut out = String::new();
    let mut nested = 0usize;
    let mut in_heading = false;
    for event in Parser::new_ext(body, options()) {
        match event {
            Event::Start(Tag::BlockQuote(_) | Tag::Item | Tag::FootnoteDefinition(_)) => nested += 1,
            Event::End(TagEnd::BlockQuote(_) | TagEnd::Item | TagEnd::FootnoteDefinition) => {
                nested = nested.saturating_sub(1);
                out.push('\n');
            }
            Event::Start(Tag::Heading { .. }) if nested == 0 => in_heading = true,
            Event::End(TagEnd::Heading(_)) if in_heading => in_heading = false,
            Event::Text(text) | Event::Code(text) if !in_heading => out.push_str(&text),
            Event::SoftBreak | Event::HardBreak if !in_heading => out.push(' '),
            Event::End(TagEnd::Paragraph | TagEnd::TableCell | TagEnd::CodeBlock | TagEnd::Heading(_)) => {
                out.push('\n')
            }
            _ => {}
        }
    }
    out.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn section_headings_are_not_text_but_quoted_ones_are() {
        let body = "## Pricing\n\nOne `two`\nthree.\n\n### Merged\n\nFour.\n\n> ## Quoted\n";
        assert_eq!(plain_text(body), "One two three.\nFour.\nQuoted");
        assert_eq!(plain_text(""), "");
    }
}
