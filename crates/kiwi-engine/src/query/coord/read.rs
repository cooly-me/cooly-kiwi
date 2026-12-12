//! `kiwi_read`: atoms at a level, each read whole at L2 (its subsections follow it),
//! within one budget, with typed links and optional context. Four rounds: the ids, the
//! documents they are in, the text and edges of what fits, and where the edges lead.

use std::collections::HashMap;

use super::*;
use crate::query::common::{encode_atom_id, is_part};
use crate::query::config::MAX_READ_IDS;

/// The visible atoms of one read id's text, in document order, and the hidden sections
/// left out.
fn span(doc: &[&AtomInfo], uid: u32, level: Level) -> (Vec<u32>, u32) {
    let mut atoms = vec![uid];
    if level != Level::L2 {
        return (atoms, 0);
    }
    let Some(head) = doc.iter().find(|a| a.ord == uid) else {
        return (atoms, 0);
    };
    let mut inside: BTreeSet<u32> = BTreeSet::from([uid]);
    let mut withheld: BTreeSet<u32> = BTreeSet::new();
    let mut hidden = 0u32;
    for atom in doc.iter().filter(|a| a.ord > uid) {
        let Some(parent) = atom.parent else {
            continue;
        };
        let continues_head = Some(parent) == head.parent && is_part(&head.anchor, &atom.anchor);
        if withheld.contains(&parent) {
            withheld.insert(atom.ord);
        } else if inside.contains(&parent) || continues_head {
            if atom.visible {
                inside.insert(atom.ord);
                atoms.push(atom.ord);
            } else {
                withheld.insert(atom.ord);
                hidden += 1;
            }
        }
    }
    (atoms, hidden)
}

fn level_tokens(fields: &AtomFields, level: Level) -> u32 {
    match level {
        Level::L0 => fields.tokens.l0,
        Level::L1 => fields.tokens.l1,
        Level::L2 => fields.tokens.l2,
    }
}

/// What reading one id gave.
struct Given {
    corpus: usize,
    uid: u32,
    included: Vec<u32>,
}

/// Where the budget ran out.
struct Cut {
    after: Option<String>,
    left_out: Vec<String>,
    sections: u32,
    tokens: u32,
}

pub(crate) fn read(ctx: &mut Ctx<'_, '_>, req: &ReadRequest) -> Flow<Answer> {
    if req.ids.is_empty() {
        return invalid("ids must not be empty");
    }
    if req.ids.len() > MAX_READ_IDS {
        return invalid(format!("at most {MAX_READ_IDS} ids per read"));
    }
    let level = req.level.unwrap_or(Level::L2);
    let context = req.context.unwrap_or_default();
    let limit = ctx.settings().read_budget(req.budget);
    let located = ctx.locate(&req.ids)?;
    // The section the first id's text continues after.
    let after: Option<(String, Option<u32>)> = match (&req.after, located.first()) {
        (Some(after), Some(Located::Found { corpus, .. })) => {
            let c = *corpus;
            let local = ctx.unqualify(c, after).to_owned();
            let resolved = ctx.locate(&[ctx.qualify(c, &local)])?.pop();
            let ord = match resolved {
                Some(Located::Found {
                    resolved: Resolved::Visible(holder),
                    corpus,
                    ..
                }) if corpus == c => Some(holder.ord),
                _ => None,
            };
            Some((local, ord))
        }
        (Some(after), _) => Some((after.clone(), None)),
        (None, _) => None,
    };
    // The documents of every id the caller can see.
    let mut docs: BTreeMap<usize, BTreeSet<(u32, u32)>> = BTreeMap::new();
    for found in &located {
        if let Located::Found {
            corpus,
            resolved: Resolved::Visible(holder),
            ..
        } = found
            && let Some(range) = ctx.doc_range(*corpus, holder.ord)
        {
            docs.entry(*corpus).or_default().insert(range);
        }
    }
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    for (c, ranges) in &docs {
        let ranges: Vec<(u32, u32)> = ranges.iter().copied().collect();
        handles.push((
            *c,
            ctx.add_atoms(
                &mut batch,
                *c,
                &ranges,
                Want {
                    body: false,
                    edges: false,
                    docs: true,
                },
            )?,
        ));
    }
    let replies = ctx.run(batch)?;
    let mut atoms: Vec<Atoms> = (0..ctx.corpora.len()).map(|_| Atoms::default()).collect();
    for (c, handle) in handles {
        atoms[c].extend(handle.merge(&replies)?);
    }
    let docs_of = Rc::clone(&ctx.docs);
    let doc_atoms = |c: usize, ord: u32| -> Vec<&AtomInfo> {
        match docs_of[c].range(ord) {
            Some((start, end)) => (start..end).filter_map(|o| atoms[c].get(o)).collect(),
            None => Vec::new(),
        }
    };

    let mut used = 0u32;
    let mut started = false;
    let mut seen: Vec<BTreeSet<u32>> = vec![BTreeSet::new(); ctx.corpora.len()];
    let mut given: Vec<Given> = Vec::new();
    let mut not_found = Vec::new();
    let mut hidden_items = Vec::new();
    let mut redacted: Option<u32> = None;
    let mut warnings = BTreeSet::new();
    let mut more: Option<ReadMore> = None;
    for (index, (asked, found)) in req.ids.iter().zip(&located).enumerate() {
        let (c, holder) = match found {
            Located::Missing
            | Located::Found {
                resolved: Resolved::Missing,
                ..
            } => {
                not_found.push(asked.clone());
                continue;
            }
            Located::Found {
                corpus,
                resolved: Resolved::Hidden(owner),
                ..
            } => {
                ctx.audit[*corpus].blocked += 1;
                if ctx.corpus(*corpus).config.stub() {
                    hidden_items.push(HiddenItem {
                        id: asked.clone(),
                        owner: owner.clone(),
                        note: "hidden by policy; ask the owner for access".into(),
                    });
                    *redacted.get_or_insert(0) += 1;
                } else {
                    not_found.push(asked.clone());
                }
                continue;
            }
            Located::Found {
                corpus,
                resolved: Resolved::Visible(holder),
                ..
            } => (*corpus, holder),
        };
        let uid = holder.ord;
        let resume = if index == 0 { after.as_ref() } else { None };
        if resume.is_none() && seen[c].contains(&uid) {
            continue;
        }
        let doc = doc_atoms(c, uid);
        let (text_span, hidden) = span(&doc, uid, level);
        if ctx.corpus(c).config.stub() {
            *redacted.get_or_insert(0) += hidden;
        }
        let start = match resume {
            None => 0,
            Some((_, ord)) => match ord.and_then(|o| text_span.iter().position(|&a| a == o)) {
                Some(position) => position + 1,
                None => {
                    return invalid(format!(
                        "`after` names no section of `{asked}`: copy `ids` and `after` from `more.next`"
                    ));
                }
            },
        };
        let mut included = Vec::new();
        let mut cut: Option<Cut> = None;
        for (offset, &atom) in text_span[start..].iter().enumerate() {
            if seen[c].contains(&atom) {
                continue;
            }
            let Some(fields) = atoms[c].fields(atom) else {
                continue;
            };
            let cost = level_tokens(fields, level);
            if started && used.saturating_add(cost) > limit {
                let rest: Vec<u32> = text_span[start + offset..]
                    .iter()
                    .copied()
                    .filter(|a| !seen[c].contains(a))
                    .collect();
                let members: BTreeSet<u32> = rest.iter().copied().collect();
                let mut this = Cut {
                    after: match included.last() {
                        Some(&last) => atoms[c].fields(last).map(|f| f.id.clone()),
                        None => resume.map(|(after, _)| after.clone()),
                    },
                    left_out: Vec::new(),
                    sections: 0,
                    tokens: 0,
                };
                for &uid in &rest {
                    let Some(info) = atoms[c].get(uid) else {
                        continue;
                    };
                    this.sections += 1;
                    if let Some(f) = &info.fields {
                        this.tokens += level_tokens(f, level);
                        if !info.parent.is_some_and(|p| members.contains(&p)) {
                            this.left_out.push(ctx.qualify(c, &f.id));
                        }
                    }
                }
                this.after = this.after.map(|id| ctx.qualify(c, &id));
                cut = Some(this);
                break;
            }
            used = used.saturating_add(cost);
            started = true;
            seen[c].insert(atom);
            included.push(atom);
        }
        if !included.is_empty() {
            given.push(Given {
                corpus: c,
                uid,
                included,
            });
        }
        if let Some(cut) = cut {
            let mut rest = ReadMore {
                sections: cut.sections,
                tokens: cut.tokens,
                left_out: cut.left_out,
                next: ReadRequest {
                    ids: req.ids[index..].to_vec(),
                    level: req.level,
                    context: req.context,
                    budget: req.budget,
                    after: cut.after,
                },
            };
            for (later, found) in req.ids.iter().zip(&located).skip(index + 1) {
                let (sections, tokens) = match found {
                    Located::Found {
                        corpus,
                        resolved: Resolved::Visible(h),
                        ..
                    } => {
                        let doc = doc_atoms(*corpus, h.ord);
                        let (later_span, _) = span(&doc, h.ord, level);
                        later_span
                            .into_iter()
                            .filter(|a| !seen[*corpus].contains(a))
                            .filter_map(|a| atoms[*corpus].fields(a))
                            .fold((0, 0), |(s, t), f| (s + 1, t + level_tokens(f, level)))
                    }
                    _ => (0, 0),
                };
                if sections > 0 {
                    rest.sections += sections;
                    rest.tokens += tokens;
                    rest.left_out.push(later.clone());
                }
            }
            more = Some(rest);
            break;
        }
    }

    // The text and edges of what fits.
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    let mut wanted: BTreeMap<usize, Vec<(u32, u32)>> = BTreeMap::new();
    for g in &given {
        wanted
            .entry(g.corpus)
            .or_default()
            .extend(g.included.iter().map(|&o| (o, 1)));
    }
    for (c, ranges) in &wanted {
        handles.push((
            *c,
            ctx.add_atoms(
                &mut batch,
                *c,
                ranges,
                Want {
                    body: level == Level::L2,
                    edges: true,
                    docs: false,
                },
            )?,
        ));
    }
    let replies = ctx.run(batch)?;
    let mut texts: Vec<Atoms> = (0..ctx.corpora.len()).map(|_| Atoms::default()).collect();
    for (c, handle) in handles {
        texts[c].extend(handle.merge(&replies)?);
    }

    // Where the edges lead, and the edges in.
    let mut out_keys: Vec<BTreeSet<String>> = vec![BTreeSet::new(); ctx.corpora.len()];
    let mut in_keys: Vec<Vec<KeyedAtom>> = vec![Vec::new(); ctx.corpora.len()];
    for g in &given {
        for &section in &g.included {
            let Some(fields) = texts[g.corpus].fields(section) else {
                continue;
            };
            for edge in fields.edges.iter().flatten() {
                if !edge.key.is_empty() {
                    out_keys[g.corpus].insert(edge.key.clone());
                }
            }
            let root = ctx.root_of(g.corpus, section);
            let doc_key = (root == section).then(|| {
                (
                    ctx.path_of(g.corpus, section),
                    atoms[g.corpus].doc(root).and_then(|d| d.doc_id.as_deref()),
                )
            });
            in_keys[g.corpus].push((section, atom_keys(&fields.id, &fields.aliases, doc_key)));
        }
    }
    let mut batch = ctx.batch();
    let mut handles = Vec::new();
    for c in 0..ctx.corpora.len() {
        if in_keys[c].is_empty() {
            continue;
        }
        let keys: Vec<String> = out_keys[c].iter().cloned().collect();
        let all_in: Vec<String> = in_keys[c]
            .iter()
            .flat_map(|(_, keys)| keys.iter().map(|(k, _)| k.clone()))
            .collect();
        let kinds = vec![key_kind::IDS; keys.len()];
        let lookup = ctx.add_lookup(&mut batch, c, keys.clone(), kinds, None, false)?;
        let incoming = ctx.add_incoming(&mut batch, c, all_in, None)?;
        handles.push((c, keys, lookup, incoming));
    }
    let replies = ctx.run(batch)?;
    let mut targets: Vec<HashMap<String, KeyHits>> = vec![HashMap::new(); ctx.corpora.len()];
    let mut into: Vec<HashMap<u32, Vec<InEdge>>> = vec![HashMap::new(); ctx.corpora.len()];
    for (c, keys, lookup, incoming) in handles {
        let (hits, _) = lookup.merge(&replies)?;
        targets[c] = keys.into_iter().zip(hits).collect();
        let lists = incoming.merge(&replies)?;
        let mut at = 0usize;
        for (section, keys) in &in_keys[c] {
            into[c].insert(*section, edges_into(keys, &lists[at..at + keys.len()]));
            at += keys.len();
        }
    }

    let mut items = Vec::with_capacity(given.len());
    for g in &given {
        let c = g.corpus;
        let Some(head) = atoms[c].get(g.uid) else {
            continue;
        };
        let Some(head_fields) = &head.fields else {
            continue;
        };
        let root = ctx.root_of(c, g.uid);
        let doc = atoms[c].doc(root);
        let mut parts = Vec::with_capacity(g.included.len());
        let mut tokens = 0u32;
        let mut links: BTreeSet<Link> = BTreeSet::new();
        let ids: Vec<String> = g
            .included
            .iter()
            .filter_map(|&s| atoms[c].fields(s).map(|f| f.id.clone()))
            .collect();
        for &section in &g.included {
            let (Some(meta), Some(text)) = (atoms[c].fields(section), texts[c].fields(section)) else {
                continue;
            };
            parts.push(match level {
                Level::L0 => meta.l0.clone(),
                Level::L1 => meta.l1.clone(),
                Level::L2 => text.body.clone().unwrap_or_default(),
            });
            tokens += level_tokens(meta, level);
            for edge in text.edges.iter().flatten() {
                let Some(rel) = edge_name(edge.kind) else {
                    continue;
                };
                if edge.kind == EdgeKind::Code.as_u8() {
                    links.insert(Link {
                        rel: rel.to_owned(),
                        id: format!("code:{}", edge.target),
                    });
                } else if let Some(target) = targets[c]
                    .get(&edge.key)
                    .and_then(|hits| resolve_edge(hits, edge.mode))
                {
                    links.insert(Link {
                        rel: rel.to_owned(),
                        id: target.id.clone(),
                    });
                }
            }
            for edge in into[c].get(&section).into_iter().flatten() {
                if let Some(rel) = edge_name(edge.kind) {
                    links.insert(Link {
                        rel: format!("~{rel}"),
                        id: edge.from_id.clone(),
                    });
                }
            }
        }
        // Links between the sections of this one text say nothing the text does not.
        links.retain(|link| !ids.contains(&link.id));
        let sections = if g.included == [g.uid] {
            Vec::new()
        } else {
            ids.iter().map(|id| ctx.qualify(c, id)).collect()
        };
        let mut context_items = Vec::new();
        let doc_list = doc_atoms(c, g.uid);
        let children_of = |parent: u32| -> Vec<u32> {
            doc_list
                .iter()
                .filter(|a| a.parent == Some(parent))
                .map(|a| a.ord)
                .collect()
        };
        let mut push = |relation: &str, other: u32| {
            if let Some(f) = atoms[c].fields(other) {
                context_items.push(ContextItem {
                    relation: relation.to_owned(),
                    id: ctx.qualify(c, &f.id),
                    title: f.l0.clone(),
                });
            }
        };
        match context {
            ReadContext::None => {}
            ReadContext::Parent => {
                if let Some(parent) = head.parent {
                    push("parent", parent);
                }
            }
            ReadContext::Siblings => {
                if let Some(parent) = head.parent {
                    for sibling in children_of(parent) {
                        if sibling != g.uid {
                            push("sibling", sibling);
                        }
                    }
                }
            }
            ReadContext::Children => {
                for child in children_of(g.uid) {
                    push("child", child);
                }
            }
        }
        if let Some(doc) = doc {
            ctx.note_warnings(c, &head_fields.id, doc, &mut warnings);
        }
        let id = ctx.qualify(c, &head_fields.id);
        items.push(ReadItem {
            cite: format!(
                "kiwi://atom/{}@{}",
                encode_atom_id(&id),
                ctx.corpus(c).snapshot.manifest.commit
            ),
            id,
            title: head_fields.l0.clone(),
            level,
            text: parts.join("\n\n"),
            tokens,
            doc_type: doc.map(|d| d.meta.doc_type.clone()).unwrap_or_default(),
            status: doc.map(|d| d.meta.status.clone()).unwrap_or_default(),
            owner: doc.and_then(|d| d.meta.owner.clone()),
            review_by: doc.and_then(|d| d.meta.review_by.clone()),
            links: links
                .into_iter()
                .map(|link| Link {
                    id: ctx.qualify(c, &link.id),
                    rel: link.rel,
                })
                .collect(),
            context: context_items,
            sections,
        });
        ctx.audit_sections(c, ids);
    }
    let cursor = more
        .as_ref()
        .and_then(|m| m.next.after.clone())
        .map(|payload| Cursor {
            pointer: "/more/next/after".into(),
            payload,
        });
    let settings = ctx.settings();
    let (snapshot, snapshots) = ctx.snapshots();
    let response = ReadResponse {
        snapshot,
        snapshots,
        atoms: items,
        not_found,
        hidden: hidden_items,
        warnings: warnings.into_iter().collect(),
        redacted: if ctx.federated() {
            redacted
        } else {
            settings.stub().then(|| redacted.unwrap_or(0))
        },
        budget: BudgetUse { limit, used },
        more,
    };
    ctx.finish(&response, cursor)
}
