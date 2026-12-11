//! `kiwi_trace`: a breadth-first walk of the typed graph from one atom, level by level,
//! two rounds a level (the level's atoms with their edges, then the edges' targets and
//! the edges into the level).

use super::*;
use crate::query::config::MAX_TRACE_NODES;

/// One atom of the walk's current level, with what its expansion needs.
struct LevelNode {
    ord: u32,
    hops: u8,
    /// The atoms whose edges it speaks for: a document root speaks for every visible
    /// section of its document.
    sources: Vec<u32>,
}

pub(crate) fn trace(ctx: &mut Ctx<'_, '_>, req: &TraceRequest) -> Flow<Answer> {
    let (relation, mentions) = match req.relation.as_deref().unwrap_or("typed") {
        "typed" | "" => (None, false),
        "any" => (None, true),
        name => match EdgeKind::parse(name) {
            Some(kind) => (Some(kind), true),
            None => return invalid(format!("unknown relation `{name}`")),
        },
    };
    let wants = |kind: u8| match (EdgeKind::from_u8(kind), relation) {
        (None, _) => false,
        (Some(kind), Some(r)) => r == kind,
        (Some(kind), None) => mentions || kind != EdgeKind::Mentions,
    };
    let direction = req.direction.unwrap_or_default();
    let (out, inward) = (
        matches!(direction, Direction::Out | Direction::Both),
        matches!(direction, Direction::In | Direction::Both),
    );
    let depth = req.depth.unwrap_or(3).clamp(1, 6);
    let missing = || Stop::Invalid(format!("no atom `{}`", req.id));
    let (c, start) = match ctx.locate(std::slice::from_ref(&req.id))?.pop() {
        Some(Located::Found {
            corpus,
            resolved: Resolved::Visible(holder),
            ..
        }) => (corpus, holder.ord),
        _ => return Err(missing()),
    };

    let mut nodes: Vec<TraceNode> = Vec::new();
    let mut edges: BTreeSet<TraceEdge> = BTreeSet::new();
    let mut visited: BTreeSet<u32> = BTreeSet::from([start]);
    let mut code_nodes: BTreeSet<String> = BTreeSet::new();
    let mut warnings = BTreeSet::new();
    let mut given = Vec::new();
    let mut root_id = String::new();
    let mut level: Vec<(u32, u8)> = vec![(start, 0)];
    while !level.is_empty() {
        // Round 1: the level's atoms, whole documents for roots.
        let mut ranges = Vec::new();
        for &(ord, _) in &level {
            if ctx.root_of(c, ord) == ord {
                ranges.extend(ctx.doc_range(c, ord));
            } else {
                ranges.push((ord, 1));
            }
        }
        let atoms = ctx.atoms(
            c,
            &ranges,
            Want {
                body: false,
                edges: out,
                docs: true,
            },
        )?;
        let mut plan: Vec<LevelNode> = Vec::with_capacity(level.len());
        for &(ord, hops) in &level {
            let sources = if ctx.root_of(c, ord) == ord {
                let (first, count) = ctx.doc_range(c, ord).unwrap_or((ord, 1));
                (first..first + count)
                    .filter(|o| atoms.get(*o).is_some_and(|a| a.visible))
                    .collect()
            } else {
                vec![ord]
            };
            plan.push(LevelNode { ord, hops, sources });
        }
        // Which nodes will expand: the walk's node cap counts the code nodes earlier
        // nodes of the level add, which round 1 already holds.
        let mut expands = Vec::with_capacity(plan.len());
        let mut count = nodes.len();
        let mut codes_seen = code_nodes.clone();
        for node in &plan {
            if atoms.fields(node.ord).is_none() {
                expands.push(false);
                continue;
            }
            count += 1;
            let expand = node.hops < depth && count < MAX_TRACE_NODES;
            expands.push(expand);
            if expand && out {
                for fields in node.sources.iter().filter_map(|s| atoms.fields(*s)) {
                    for edge in fields.edges.iter().flatten() {
                        if wants(edge.kind)
                            && edge.kind == EdgeKind::Code.as_u8()
                            && codes_seen.insert(format!("code:{}", edge.target))
                        {
                            count += 1;
                        }
                    }
                }
            }
        }
        // Round 2, for the nodes that expand: where their edges lead, and the edges in.
        let mut out_keys: BTreeSet<String> = BTreeSet::new();
        let mut in_keys: Vec<(u32, Vec<(String, u8)>)> = Vec::new();
        for (node, _) in plan.iter().zip(&expands).filter(|(_, e)| **e) {
            for &source in &node.sources {
                let Some(fields) = atoms.fields(source) else {
                    continue;
                };
                if out {
                    for edge in fields.edges.iter().flatten() {
                        if !edge.key.is_empty() {
                            out_keys.insert(edge.key.clone());
                        }
                    }
                }
                if inward {
                    let root = ctx.root_of(c, source);
                    let doc_key = (root == source).then(|| {
                        (
                            ctx.path_of(c, source),
                            atoms.doc(root).and_then(|d| d.doc_id.as_deref()),
                        )
                    });
                    in_keys.push((source, atom_keys(&fields.id, &fields.aliases, doc_key)));
                }
            }
        }
        let out_keys: Vec<String> = out_keys.into_iter().collect();
        let all_in: Vec<String> = in_keys
            .iter()
            .flat_map(|(_, keys)| keys.iter().map(|(k, _)| k.clone()))
            .collect();
        let mut batch = ctx.batch();
        let kinds = vec![key_kind::IDS; out_keys.len()];
        let lookups = ctx.add_lookup(&mut batch, c, out_keys.clone(), kinds, None, false)?;
        let incoming = ctx.add_incoming(&mut batch, c, all_in, None)?;
        let replies = ctx.run(batch)?;
        let (targets, _) = lookups.merge(&replies)?;
        let targets: BTreeMap<&str, &KeyHits> = out_keys.iter().map(String::as_str).zip(&targets).collect();
        let incoming = incoming.merge(&replies)?;
        let mut into: BTreeMap<u32, Vec<InEdge>> = BTreeMap::new();
        let mut at = 0usize;
        for (source, keys) in &in_keys {
            let lists = &incoming[at..at + keys.len()];
            at += keys.len();
            into.insert(*source, edges_into(keys, lists));
        }

        let mut next_level: Vec<(u32, u8)> = Vec::new();
        for node in plan {
            let Some(fields) = atoms.fields(node.ord) else {
                continue;
            };
            let root = ctx.root_of(c, node.ord);
            let doc = atoms.doc(root);
            if node.ord == start {
                root_id = fields.id.clone();
            }
            nodes.push(TraceNode {
                id: ctx.qualify(c, &fields.id),
                title: fields.l0.clone(),
                doc_type: doc.map(|d| d.meta.doc_type.clone()).unwrap_or_default(),
                status: doc.map(|d| d.meta.status.clone()).unwrap_or_default(),
                hops: node.hops,
            });
            given.push(fields.id.clone());
            if let Some(doc) = doc {
                ctx.note_warnings(c, &fields.id, doc, &mut warnings);
            }
            if node.hops >= depth || nodes.len() >= MAX_TRACE_NODES {
                continue;
            }
            let mut next: Vec<u32> = Vec::new();
            for &source in &node.sources {
                let Some(source_fields) = atoms.fields(source) else {
                    continue;
                };
                let source_id = ctx.qualify(c, &source_fields.id);
                if out {
                    for edge in source_fields.edges.iter().flatten() {
                        if !wants(edge.kind) {
                            continue;
                        }
                        let Some(rel) = edge_name(edge.kind) else {
                            continue;
                        };
                        if edge.kind == EdgeKind::Code.as_u8() {
                            let code_id = format!("code:{}", edge.target);
                            edges.insert(TraceEdge {
                                from: source_id.clone(),
                                rel: rel.to_owned(),
                                to: code_id.clone(),
                            });
                            if code_nodes.insert(code_id.clone()) {
                                nodes.push(TraceNode {
                                    id: code_id,
                                    title: edge.target.clone(),
                                    doc_type: "code".into(),
                                    status: String::new(),
                                    hops: node.hops + 1,
                                });
                            }
                            continue;
                        }
                        let Some(target) = targets
                            .get(edge.key.as_str())
                            .and_then(|hits| resolve_edge(hits, edge.mode))
                        else {
                            continue;
                        };
                        edges.insert(TraceEdge {
                            from: source_id.clone(),
                            rel: rel.to_owned(),
                            to: ctx.qualify(c, &target.id),
                        });
                        next.push(target.ord);
                    }
                }
                if inward {
                    for edge in into.get(&source).into_iter().flatten() {
                        if !wants(edge.kind) {
                            continue;
                        }
                        let Some(rel) = edge_name(edge.kind) else {
                            continue;
                        };
                        edges.insert(TraceEdge {
                            from: ctx.qualify(c, &edge.from_id),
                            rel: rel.to_owned(),
                            to: source_id.clone(),
                        });
                        next.push(edge.from);
                    }
                }
            }
            for ord in next {
                if visited.insert(ord) {
                    next_level.push((ord, node.hops + 1));
                }
            }
        }
        level = next_level;
    }
    let names: BTreeSet<&str> = nodes.iter().map(|n| n.id.as_str()).collect();
    let edges: Vec<TraceEdge> = edges
        .into_iter()
        .filter(|e| names.contains(e.from.as_str()) && names.contains(e.to.as_str()))
        .collect();
    ctx.audit_sections(c, given);
    let (snapshot, snapshots) = ctx.snapshots();
    let response = TraceResponse {
        snapshot,
        snapshots,
        root: ctx.qualify(c, &root_id),
        nodes,
        edges,
        warnings: warnings.into_iter().collect(),
    };
    ctx.finish(&response, None)
}
