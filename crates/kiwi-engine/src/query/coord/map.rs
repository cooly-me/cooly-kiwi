//! `kiwi_map`: the L0/L1 tree of a scope, breadth first within the budget.

use std::collections::HashMap;

use super::*;
use crate::query::common::NAMESPACE_NODE_TOKENS;

/// One corpus's part of a map.
struct CorpusMap {
    label: String,
    nodes: Vec<MapNode>,
    omitted: u32,
    used: u32,
    hidden: u32,
}

/// The visible nodes of a scope in breadth-first order: the roots by ordinal, then each
/// level by its parents' order, siblings by ordinal.
fn breadth_first(nodes: Vec<MapCandidate>) -> Vec<MapCandidate> {
    let mut by_level: BTreeMap<u8, Vec<MapCandidate>> = BTreeMap::new();
    for node in nodes {
        by_level.entry(node.rel).or_default().push(node);
    }
    let mut position: HashMap<u32, usize> = HashMap::new();
    let mut out = Vec::new();
    for (_, mut level) in by_level {
        level.sort_by_key(|n| {
            (
                n.parent.and_then(|p| position.get(&p).copied()).unwrap_or(0),
                n.ord,
            )
        });
        for node in level {
            position.insert(node.ord, out.len());
            out.push(node);
        }
    }
    out
}

fn map_corpus(ctx: &mut Ctx<'_, '_>, c: usize, scope: &str, depth: u8, budget: u32) -> Flow<CorpusMap> {
    let (map_scope, label) = if scope.is_empty() {
        (MapScope::All, String::new())
    } else {
        let located = ctx.locate(&[ctx.qualify(c, scope)])?.pop();
        match located {
            Some(Located::Found {
                corpus,
                resolved: Resolved::Visible(holder),
                ..
            }) if corpus == c => (MapScope::Atom(holder.ord), holder.id),
            _ => {
                let prefix = scope.trim_start_matches("./").trim_start_matches('/').to_owned();
                (MapScope::Prefix(prefix.clone()), prefix)
            }
        }
    };
    let request = MapOpRequest {
        view: ctx.view_hex(c),
        scope: map_scope,
        depth,
    };
    let mut batch = Batch::default();
    let calls: Vec<usize> = (0..ctx.shards(c))
        .map(|shard| batch.push(Target::Shard { corpus: c, shard }, op::MAP, &request))
        .collect::<Flow<_>>()?;
    let replies = ctx.run(batch)?;
    let (mut total, mut hidden, mut candidates) = (0u32, 0u32, Vec::new());
    for call in calls {
        let answer: MapOpResponse = replies.shard(call)?;
        total += answer.total;
        hidden += answer.hidden;
        candidates.extend(answer.nodes);
    }
    let order = breadth_first(candidates);
    let index: HashMap<u32, usize> = order.iter().enumerate().map(|(i, n)| (n.ord, i)).collect();
    let mut included = vec![false; order.len()];
    let mut used = 0u32;
    for (i, node) in order.iter().enumerate() {
        if node
            .parent
            .is_some_and(|p| !index.get(&p).is_some_and(|&at| included[at]))
        {
            continue;
        }
        if used.saturating_add(node.cost) <= budget {
            used += node.cost;
            included[i] = true;
        }
    }
    let mut summary = vec![false; order.len()];
    for (i, node) in order.iter().enumerate() {
        if let (true, Some(extra)) = (included[i], node.summary)
            && used.saturating_add(extra) <= budget
        {
            used += extra;
            summary[i] = true;
        }
    }
    let count = included.iter().filter(|i| **i).count() as u32;
    let ranges: Vec<(u32, u32)> = order
        .iter()
        .zip(&included)
        .filter(|(_, inc)| **inc)
        .map(|(n, _)| (n.ord, 1))
        .collect();
    let atoms = ctx.atoms(
        c,
        &ranges,
        Want {
            body: false,
            edges: false,
            docs: true,
        },
    )?;
    let mut warnings = BTreeSet::new();
    let mut built: Vec<Option<MapNode>> = Vec::with_capacity(order.len());
    let mut given = Vec::new();
    for (i, node) in order.iter().enumerate() {
        let fields = if included[i] { atoms.fields(node.ord) } else { None };
        let Some(fields) = fields else {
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
    for i in (0..order.len()).rev() {
        let Some(parent) = order[i].parent.and_then(|p| index.get(&p).copied()) else {
            continue;
        };
        if let Some(node) = built[i].take()
            && let Some(Some(parent_node)) = built.get_mut(parent)
        {
            parent_node.children.insert(0, node);
        }
    }
    let nodes: Vec<MapNode> = order
        .iter()
        .enumerate()
        .filter(|(_, n)| n.parent.is_none())
        .filter_map(|(i, _)| built[i].take())
        .collect();
    ctx.audit_sections(c, given);
    ctx.audit[c].blocked += hidden;
    ctx.warnings.extend(warnings);
    Ok(CorpusMap {
        label,
        nodes,
        omitted: total.saturating_sub(count),
        used,
        hidden,
    })
}

pub(crate) fn map(ctx: &mut Ctx<'_, '_>, req: &MapRequest) -> Flow<Answer> {
    let settings = ctx.settings();
    let budget = settings.map_budget(req.budget);
    let depth = req.depth.unwrap_or(2).clamp(1, 8);
    let scope = req.scope.as_deref().map(str::trim).unwrap_or("").to_owned();
    if !ctx.federated() {
        let part = map_corpus(ctx, 0, &scope, depth, budget)?;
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
    let targets: Vec<(usize, String)> = match &named {
        Some(target) => vec![target.clone()],
        None => (0..ctx.corpora.len())
            .filter(|&c| ctx.visible(c))
            .map(|c| (c, scope.clone()))
            .collect(),
    };
    let share = if named.is_some() {
        budget
    } else {
        (budget / targets.len().max(1) as u32).saturating_sub(NAMESPACE_NODE_TOKENS)
    };
    let mut nodes = Vec::new();
    let (mut omitted, mut used) = (0u32, 0u32);
    let mut redacted: Option<u32> = None;
    for (c, local) in &targets {
        let part = map_corpus(ctx, *c, local, depth, share)?;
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
