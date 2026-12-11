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

/// Visible atoms whose text one shard reads in one step.
const SCAN_STEP: u32 = 1_024;
/// Visible atoms whose text one page reads at most, counted in the global order: a
/// page that reaches it ends with `next` there, so a needle that filters nothing never
/// reads the whole corpus in one call.
pub(crate) const PAGE_WORK: usize = 8_192;

/// One shard's stream of a literal page.
#[derive(Debug, Default)]
struct Stream {
    from: Option<(u32, u32)>,
    matches: std::collections::VecDeque<LiteralHit>,
    scanned: std::collections::VecDeque<(u32, String)>,
    /// Read through here; `None` before the first step.
    frontier: Option<(u32, u32)>,
    done: bool,
}

impl Stream {
    fn exhausted(&self) -> bool {
        self.matches.is_empty() && self.scanned.is_empty()
    }
}

/// How a page ended.
enum End {
    /// Every match was given.
    Whole,
    /// A match did not fit.
    Full,
    /// The page read [`PAGE_WORK`] atoms; it continues after this one.
    Work(String),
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
    let mut matches: Vec<LiteralMatch> = Vec::new();
    let mut used = 0u32;
    let mut work = 0usize;
    let mut end = End::Whole;
    'corpora: for c in 0..ctx.corpora.len() {
        if !ctx.visible(c) || resume.is_some_and(|(at, _, _)| c < at) || !ctx.in_namespaces(c, &req.filters) {
            continue;
        }
        let from = resume
            .filter(|(at, _, _)| *at == c)
            .map(|(_, ord, line)| (ord, line));
        let extra_id = if ctx.federated() {
            namespace_tokens(ctx.namespace(c))
        } else {
            0
        };
        let mut streams: Vec<Stream> = (0..ctx.shards(c))
            .map(|_| Stream {
                from,
                ..Stream::default()
            })
            .collect();
        let mut given: Vec<String> = Vec::new();
        let mut counted: Vec<Option<u32>> = vec![None; streams.len()];
        loop {
            // A step for every shard whose stream ran dry.
            let mut batch = ctx.batch();
            let mut calls = Vec::new();
            for (shard, stream) in streams.iter().enumerate() {
                if stream.done || !stream.exhausted() {
                    continue;
                }
                let request = LiteralOpRequest {
                    view: ctx.view_hex(c),
                    filters: Some(req.filters.clone()),
                    needle: needle.clone(),
                    ignore_case: req.ignore_case,
                    from: stream.frontier.or(stream.from),
                    budget: limit,
                    extra_id,
                    scan: SCAN_STEP,
                };
                calls.push((
                    shard,
                    batch.push(Target::Shard { corpus: c, shard }, op::LITERAL, &request)?,
                ));
            }
            let replies = ctx.run(batch)?;
            for (shard, call) in calls {
                let answer: LiteralOpResponse = replies.shard(call)?;
                let stream = &mut streams[shard];
                let before = stream.frontier.or(stream.from);
                if answer.frontier.is_some_and(|f| before.is_some_and(|b| f <= b)) {
                    return Err(Stop::Fail(EngineError::Invalid(
                        "a shard answer: a literal step went nowhere".into(),
                    )));
                }
                stream.matches.extend(answer.matches);
                stream.scanned.extend(answer.scanned);
                stream.done = answer.frontier.is_none();
                stream.frontier = answer.frontier;
            }
            // Everything up to the nearest frontier of a shard still reading is in order.
            let bound = streams
                .iter()
                .filter(|s| !s.done)
                .filter_map(|s| s.frontier)
                .min()
                .unwrap_or((u32::MAX, u32::MAX));
            loop {
                // The next event in the global order: a match, or an atom read whole.
                let mut next: Option<((u32, u32), usize, bool)> = None;
                for (shard, stream) in streams.iter().enumerate() {
                    if let Some(hit) = stream.matches.front() {
                        let key = (hit.ord, hit.line);
                        if next.is_none_or(|(k, _, _)| key < k) {
                            next = Some((key, shard, true));
                        }
                    }
                    if let Some((ord, _)) = stream.scanned.front() {
                        let key = (*ord, u32::MAX);
                        if next.is_none_or(|(k, _, _)| key < k) {
                            next = Some((key, shard, false));
                        }
                    }
                }
                let Some((key, shard, is_match)) = next else {
                    break;
                };
                if key > bound {
                    break;
                }
                if is_match {
                    let Some(hit) = streams[shard].matches.pop_front() else {
                        break;
                    };
                    if !matches.is_empty() && used.saturating_add(hit.cost) > limit {
                        end = End::Full;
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
                    // Only a page's first match may pass the budget alone: the page ends
                    // with it. Its shard stopped right after it, inside the atom, so
                    // waiting for the shard's next event would never end.
                    if used > limit {
                        end = End::Full;
                        ctx.audit_sections(c, given);
                        break 'corpora;
                    }
                } else {
                    let Some((ord, id)) = streams[shard].scanned.pop_front() else {
                        break;
                    };
                    // A shard that stopped inside an atom reads it again from there.
                    if counted[shard].is_some_and(|last| ord <= last) {
                        continue;
                    }
                    counted[shard] = Some(ord);
                    work += 1;
                    if work >= PAGE_WORK {
                        end = End::Work(ctx.qualify(c, &id));
                        ctx.audit_sections(c, given);
                        break 'corpora;
                    }
                }
            }
            if streams.iter().all(|s| s.done && s.exhausted()) {
                break;
            }
        }
        ctx.audit_sections(c, given);
    }
    let next = match &end {
        End::Whole => None,
        End::Full => matches.last().map(|last| SearchRequest {
            after: Some(format!("{}:{}", last.id, last.line)),
            ..req.clone()
        }),
        End::Work(id) => Some(SearchRequest {
            after: Some(format!("{id}:{}", u32::MAX)),
            ..req.clone()
        }),
    };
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
