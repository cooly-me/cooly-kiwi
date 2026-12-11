//! `kiwi_search` with `literal`: every line holding a string, in corpus order, a page at
//! a time.

use super::*;
use crate::query::common::namespace_tokens;
use crate::query::config::MAX_QUERY_CHARS;

/// Checks a `literal` search and returns its literal.
pub(crate) fn check_literal(req: &SearchRequest) -> Flow<&str> {
    let Some(literal) = req.literal.as_deref() else {
        return invalid("a literal search needs `literal`");
    };
    if !req.queries.is_empty() {
        return invalid("`literal` replaces `queries`: send one of them");
    }
    if req.limit.is_some() {
        return invalid(
            "a `literal` search gives every match, page by page: size a page with `budget`, not `limit`",
        );
    }
    if literal.trim().is_empty() {
        return invalid("`literal` is empty");
    }
    if literal.contains(['\n', '\r']) {
        return invalid("`literal` is found within one line: send it without line breaks");
    }
    if literal.chars().count() > MAX_QUERY_CHARS {
        return invalid(format!("`literal` is limited to {MAX_QUERY_CHARS} characters"));
    }
    Ok(literal)
}

/// The refusal of a cursor that names no match the caller could have been given: the
/// same whether its section does not exist or is hidden.
fn stale_cursor<T>() -> Flow<T> {
    invalid("`after` names no section of this search: copy it from `next`, or search again without it")
}

/// The section id and line of a cursor payload (`id:line`).
fn literal_cursor(after: &str) -> Flow<(&str, u32)> {
    match after
        .rsplit_once(':')
        .and_then(|(id, line)| Some((id, line.parse().ok()?)))
        .filter(|(id, _)| !id.is_empty())
    {
        Some(cursor) => Ok(cursor),
        None => stale_cursor(),
    }
}

pub(crate) fn literal(ctx: &mut Ctx<'_, '_>, req: &SearchRequest) -> Flow<Answer> {
    let needle = check_literal(req)?.to_owned();
    let limit = ctx.settings().read_budget(req.budget);
    // The cursor names a section as the caller was given it.
    let resume: Option<(usize, u32, u32)> = match req.after.as_deref() {
        None => None,
        Some(after) => {
            let (id, line) = literal_cursor(after)?;
            let id = id.to_owned();
            let local = if ctx.federated() {
                let Some((namespace, local)) = id.split_once(':') else {
                    return stale_cursor();
                };
                let Some(c) = ctx.namespace_index(namespace) else {
                    return stale_cursor();
                };
                format!("{}:{local}", ctx.namespace(c))
            } else {
                id.clone()
            };
            match ctx.locate(std::slice::from_ref(&local))?.pop() {
                Some(Located::Found {
                    corpus,
                    resolved: Resolved::Visible(holder),
                    ..
                }) => Some((corpus, holder.ord, line)),
                _ => return stale_cursor(),
            }
        }
    };
    let mut batch = Batch::default();
    let mut handles: Vec<(usize, Vec<usize>)> = Vec::new();
    for c in 0..ctx.corpora.len() {
        if !ctx.visible(c) || resume.is_some_and(|(at, _, _)| c < at) || !ctx.in_namespaces(c, &req.filters) {
            continue;
        }
        let from = resume
            .filter(|(at, _, _)| *at == c)
            .map(|(_, ord, line)| (ord, line));
        let request = LiteralOpRequest {
            view: ctx.view_hex(c),
            filters: Some(req.filters.clone()),
            needle: needle.clone(),
            ignore_case: req.ignore_case,
            from,
            budget: limit,
            extra_id: if ctx.federated() {
                namespace_tokens(ctx.namespace(c))
            } else {
                0
            },
        };
        let mut calls = Vec::new();
        for shard in 0..ctx.shards(c) {
            calls.push(batch.push(Target::Shard { corpus: c, shard }, op::LITERAL, &request)?);
        }
        handles.push((c, calls));
    }
    let replies = ctx.run(batch)?;
    let mut matches: Vec<LiteralMatch> = Vec::new();
    let mut used = 0u32;
    let mut full = false;
    'corpora: for (c, calls) in handles {
        let mut hits: Vec<LiteralHit> = Vec::new();
        for call in calls {
            let answer: LiteralOpResponse = replies.shard(call)?;
            hits.extend(answer.matches);
        }
        hits.sort_by_key(|h| (h.ord, h.line));
        let mut given: Vec<String> = Vec::new();
        for hit in hits {
            if !matches.is_empty() && used.saturating_add(hit.cost) > limit {
                full = true;
                ctx.audit_sections(c, given);
                break 'corpora;
            }
            used = used.saturating_add(hit.cost);
            if given.last() != Some(&hit.id) {
                given.push(hit.id.clone());
            }
            matches.push(LiteralMatch {
                id: ctx.qualify(c, &hit.id),
                line: hit.line,
                text: hit.text,
            });
        }
        ctx.audit_sections(c, given);
    }
    let next = matches.last().filter(|_| full).map(|last| SearchRequest {
        after: Some(format!("{}:{}", last.id, last.line)),
        ..req.clone()
    });
    let cursor = next.as_ref().and_then(|n| n.after.clone()).map(|payload| Cursor {
        pointer: "/next/after".into(),
        payload,
    });
    let (snapshot, snapshots) = ctx.snapshots();
    let response = LiteralResponse {
        snapshot,
        snapshots,
        matches,
        budget: BudgetUse { limit, used },
        next,
    };
    ctx.finish(&response, cursor)
}
