//! `kiwi_map`: the L0/L1 tree of a scope, breadth first within the budget.
//!
//! The tree is walked level by level. Each shard answers a level in chunks, in
//! breadth-first order (by parent, then ordinal); the coordinator merges the chunks in
//! that order and keeps each node that fits, and asks the next level only for the
//! children of the nodes kept. A shard's answer is never more than a chunk, and the walk
//! stops once nothing more can fit, or once [`MAP_MISSES`] nodes in a row did not.
//! Federated maps run every corpus's rounds together.

use std::collections::{HashMap, VecDeque};

use super::*;
use crate::query::common::{NAMESPACE_NODE_TOKENS, NODE_OVERHEAD};

/// Nodes in one chunk of a shard's answer.
const MAP_CHUNK: u32 = 512;
/// Nodes in a row that may not fit before the walk stops: past them, what is left of
/// the budget is too small for the nodes that come, and reading on would only skip.
const MAP_MISSES: u32 = 64;

/// One shard's stream of a level.
#[derive(Debug, Default)]
struct Stream {
    buffer: VecDeque<MapCandidate>,
    after: Option<(u32, u32)>,
    done: bool,
}

/// One corpus's walk.
struct Walk {
    c: usize,
    label: String,
    scope: MapScope,
    budget: u32,
    total: u32,
    hidden: u32,
    counted: bool,
    level: u8,
    parents: Vec<u32>,
    streams: Vec<Stream>,
    /// The nodes kept, in breadth-first order.
    kept: Vec<MapCandidate>,
    /// The nodes kept at the current level.
    level_kept: Vec<u32>,
    used: u32,
    /// Nodes in a row that did not fit.
    misses: u32,
    finished: bool,
}

impl Walk {
    fn key(node: &MapCandidate) -> (u32, u32) {
        (node.at, node.ord)
    }

    /// Takes the buffered nodes that are in order, keeping those that fit.
    fn consume(&mut self) {
        let bound = self
            .streams
            .iter()
            .filter(|s| !s.done)
            .filter_map(|s| s.after)
            .min()
            .unwrap_or((u32::MAX, u32::MAX));
        loop {
            let next = self
                .streams
                .iter()
                .enumerate()
                .filter_map(|(i, s)| s.buffer.front().map(|n| (Self::key(n), i)))
                .min();
            let Some((key, shard)) = next else {
                break;
            };
            if key > bound {
                break;
            }
            let Some(node) = self.streams[shard].buffer.pop_front() else {
                break;
            };
            if self.used.saturating_add(node.cost) <= self.budget {
                self.used += node.cost;
                self.level_kept.push(node.ord);
                self.kept.push(node);
                self.misses = 0;
            } else {
                self.misses += 1;
            }
            if self.budget.saturating_sub(self.used) < NODE_OVERHEAD || self.misses >= MAP_MISSES {
                // Nothing more can fit.
                self.finished = true;
                return;
            }
        }
    }

    /// Whether the current level is read whole.
    fn level_done(&self) -> bool {
        self.streams.iter().all(|s| s.done && s.buffer.is_empty())
    }
}

/// One corpus's part of a map.
struct CorpusMap {
    label: String,
    nodes: Vec<MapNode>,
    omitted: u32,
    used: u32,
    hidden: u32,
}

/// The map scope `scope` names in corpus `c`, from its resolution.
fn scope_of(scope: &str, located: Option<&Located>, c: usize) -> (MapScope, String) {
    if scope.is_empty() {
        return (MapScope::All, String::new());
    }
    if let Some(Located::Found {
        corpus,
        resolved: Resolved::Visible(holder),
        ..
    }) = located
        && *corpus == c
    {
        return (MapScope::Atom(holder.ord), holder.id.clone());
    }
    let prefix = scope.trim_start_matches("./").trim_start_matches('/').to_owned();
    (MapScope::Prefix(prefix.clone()), prefix)
}

/// Maps every `(corpus, scope, budget)` of `targets` together.
fn map_corpora(ctx: &mut Ctx<'_, '_>, targets: &[(usize, String, u32)], depth: u8) -> Flow<Vec<CorpusMap>> {
    let asked: Vec<String> = targets
        .iter()
        .filter(|(_, scope, _)| !scope.is_empty())
        .map(|(c, scope, _)| ctx.qualify(*c, scope))
        .collect();
    let mut located: HashMap<String, Located> = HashMap::new();
    if !asked.is_empty() {
        for (id, found) in asked.iter().zip(ctx.locate(&asked)?) {
            located.insert(id.clone(), found);
        }
    }
    let mut walks: Vec<Walk> = targets
        .iter()
        .map(|(c, scope, budget)| {
            let (map_scope, label) = scope_of(scope, located.get(&ctx.qualify(*c, scope)), *c);
            Walk {
                c: *c,
                label,
                scope: map_scope,
                budget: *budget,
                total: 0,
                hidden: 0,
                counted: false,
                level: 0,
                parents: Vec::new(),
                streams: (0..ctx.shards(*c)).map(|_| Stream::default()).collect(),
                kept: Vec::new(),
                level_kept: Vec::new(),
                used: 0,
                misses: 0,
                finished: false,
            }
        })
        .collect();
    while walks.iter().any(|w| !w.finished) {
        let mut batch = ctx.batch();
        let mut calls = Vec::new();
        for (w, walk) in walks.iter().enumerate() {
            if walk.finished {
                continue;
            }
            for (shard, stream) in walk.streams.iter().enumerate() {
                if stream.done || !stream.buffer.is_empty() {
                    continue;
                }
                let request = MapOpRequest {
                    view: ctx.view_hex(walk.c),
                    scope: walk.scope.clone(),
                    depth,
                    level: walk.level,
                    parents: walk.parents.clone(),
                    after: stream.after,
                    limit: MAP_CHUNK,
                    count: !walk.counted,
                };
                calls.push((
                    w,
                    shard,
                    batch.push(
                        Target::Shard {
                            corpus: walk.c,
                            shard,
                        },
                        op::MAP,
                        &request,
                    )?,
                ));
            }
        }
        let replies = ctx.run(batch)?;
        for (w, shard, call) in calls {
            let answer: MapOpResponse = replies.shard(call)?;
            let walk = &mut walks[w];
            if !walk.counted {
                walk.total += answer.total;
                walk.hidden += answer.hidden;
            }
            let stream = &mut walk.streams[shard];
            if answer.more.is_some_and(|m| stream.after.is_some_and(|a| m <= a))
                || (answer.more.is_some() && answer.nodes.is_empty())
            {
                return Err(Stop::Fail(EngineError::Invalid(
                    "a shard answer: a map step went nowhere".into(),
                )));
            }
            stream.buffer.extend(answer.nodes);
            stream.after = answer.more;
            stream.done = answer.more.is_none();
        }
        for walk in &mut walks {
            if walk.finished {
                continue;
            }
            // Every shard counted the scope with its first answer.
            walk.counted = true;
            walk.consume();
            if walk.finished || !walk.level_done() {
                continue;
            }
            if walk.level + 1 >= depth || walk.level_kept.is_empty() {
                walk.finished = true;
                continue;
            }
            walk.level += 1;
            walk.parents = std::mem::take(&mut walk.level_kept);
            walk.streams = (0..walk.streams.len()).map(|_| Stream::default()).collect();
        }
    }
    // The summaries that still fit, then the kept nodes' text.
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    for walk in &walks {
        let ranges: Vec<(u32, u32)> = walk.kept.iter().map(|n| (n.ord, 1)).collect();
        handles.push(ctx.add_atoms(
            &mut batch,
            walk.c,
            &ranges,
            Want {
                body: false,
                edges: false,
                docs: true,
            },
        )?);
    }
    let replies = ctx.run(batch)?;
    let mut out = Vec::with_capacity(walks.len());
    for (walk, handle) in walks.into_iter().zip(handles) {
        let atoms = handle.merge(&replies)?;
        let c = walk.c;
        let mut used = walk.used;
        let mut summary = vec![false; walk.kept.len()];
        for (i, node) in walk.kept.iter().enumerate() {
            if let Some(extra) = node.summary
                && used.saturating_add(extra) <= walk.budget
            {
                used += extra;
                summary[i] = true;
            }
        }
        let index: HashMap<u32, usize> = walk.kept.iter().enumerate().map(|(i, n)| (n.ord, i)).collect();
        let mut warnings = BTreeSet::new();
        let mut built: Vec<Option<MapNode>> = Vec::with_capacity(walk.kept.len());
        let mut given = Vec::new();
        for (i, node) in walk.kept.iter().enumerate() {
            let Some(fields) = atoms.fields(node.ord) else {
                built.push(None);
                continue;
            };
            let root = ctx.root_of(c, node.ord);
            let is_root = root == node.ord;
            let doc = atoms.doc(root);
            if (node.rel == 0 || is_root)
                && let Some(doc) = doc
            {
                ctx.note_warnings(c, &fields.id, doc, &mut warnings);
            }
            given.push(fields.id.clone());
            built.push(Some(MapNode {
                id: ctx.qualify(c, &fields.id),
                title: if is_root {
                    fields.l0.clone()
                } else {
                    fields.title.clone()
                },
                doc: if is_root {
                    doc.map(|d| format!("{} · {}", d.meta.doc_type, d.meta.status))
                } else {
                    None
                },
                summary: summary[i].then(|| fields.l1.clone()),
                children: Vec::new(),
            }));
        }
        // Children join their parents deepest first, so every subtree is whole.
        for i in (0..walk.kept.len()).rev() {
            let Some(parent) = walk.kept[i].parent.and_then(|p| index.get(&p).copied()) else {
                continue;
            };
            if let Some(node) = built[i].take()
                && let Some(Some(parent_node)) = built.get_mut(parent)
            {
                parent_node.children.insert(0, node);
            }
        }
        let nodes: Vec<MapNode> = walk
            .kept
            .iter()
            .enumerate()
            .filter(|(_, n)| n.parent.is_none())
            .filter_map(|(i, _)| built[i].take())
            .collect();
        ctx.audit_sections(c, given);
        ctx.audit[c].blocked += walk.hidden;
        ctx.warnings.extend(warnings);
        out.push(CorpusMap {
            label: walk.label,
            nodes,
            omitted: walk.total.saturating_sub(walk.kept.len() as u32),
            used,
            hidden: walk.hidden,
        });
    }
    Ok(out)
}

pub(crate) fn map(ctx: &mut Ctx<'_, '_>, req: &MapRequest) -> Flow<Answer> {
    let settings = ctx.settings();
    let budget = settings.map_budget(req.budget);
    let depth = req.depth.unwrap_or(2).clamp(1, 8);
    let scope = req.scope.as_deref().map(str::trim).unwrap_or("").to_owned();
    if !ctx.federated() {
        let part = map_corpora(ctx, &[(0, scope, budget)], depth)?
            .pop()
            .ok_or(Stop::Fail(EngineError::Invalid("a map lost its corpus".into())))?;
        let (snapshot, snapshots) = ctx.snapshots();
        let response = MapResponse {
            snapshot,
            snapshots,
            scope: part.label,
            nodes: part.nodes,
            omitted: part.omitted,
            budget: BudgetUse {
                limit: budget,
                used: part.used,
            },
            warnings: std::mem::take(&mut ctx.warnings).into_iter().collect(),
            redacted: settings.stub().then_some(part.hidden),
        };
        return ctx.finish(&response, None);
    }
    // `ns:rest` (or `ns:` / `ns`) maps one corpus; anything else maps every corpus the
    // caller can read, each with an equal share of the budget.
    let named = match scope.split_once(':') {
        Some((namespace, rest)) => ctx.namespace_index(namespace).map(|c| (c, rest.to_owned())),
        None => ctx.namespace_index(&scope).map(|c| (c, String::new())),
    };
    let share = if named.is_some() {
        budget
    } else {
        let visible = (0..ctx.corpora.len()).filter(|&c| ctx.visible(c)).count();
        (budget / visible.max(1) as u32).saturating_sub(NAMESPACE_NODE_TOKENS)
    };
    let targets: Vec<(usize, String, u32)> = match &named {
        Some((c, rest)) => vec![(*c, rest.clone(), share)],
        None => (0..ctx.corpora.len())
            .filter(|&c| ctx.visible(c))
            .map(|c| (c, scope.clone(), share))
            .collect(),
    };
    let parts = map_corpora(ctx, &targets, depth)?;
    let mut nodes = Vec::new();
    let (mut omitted, mut used) = (0u32, 0u32);
    let mut redacted: Option<u32> = None;
    for ((c, _, _), part) in targets.iter().zip(parts) {
        omitted += part.omitted;
        used += part.used;
        if ctx.corpus(*c).config.stub() {
            *redacted.get_or_insert(0) += part.hidden;
        }
        if named.is_some() {
            nodes = part.nodes;
        } else if !part.nodes.is_empty() {
            used += NAMESPACE_NODE_TOKENS;
            nodes.push(MapNode {
                id: format!("{}:", ctx.namespace(*c)),
                title: ctx.namespace(*c).to_owned(),
                doc: Some("namespace".into()),
                summary: None,
                children: part.nodes,
            });
        }
    }
    let (snapshot, snapshots) = ctx.snapshots();
    let response = MapResponse {
        snapshot,
        snapshots,
        scope,
        nodes,
        omitted,
        budget: BudgetUse { limit: budget, used },
        warnings: std::mem::take(&mut ctx.warnings).into_iter().collect(),
        redacted,
    };
    ctx.finish(&response, None)
}
