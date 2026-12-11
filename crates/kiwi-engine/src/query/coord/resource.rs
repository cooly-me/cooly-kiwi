//! The atom resource `kiwi://atom/{id}@{rev}`: one atom's own text at a pinned snapshot
//! of the served lineage, for citations that do not move.
//!
//! The id must name an atom of the current snapshot in the caller's view; the pinned
//! snapshot gives that atom's text only when the caller may read the chain it had
//! then (judged by the current policy: the host passes the pinned snapshot's view under
//! the current governance), and none of its paragraphs is held now only by atoms hidden
//! from the caller. A section narrowed or deleted since is not reopened by an old
//! citation, and text moved under a narrower declaration is not read through its old
//! place. Paragraphs are compared by the hashes segments store for each atom.

use kiwi_index::paragraph_hashes;

use crate::query::common::decode_atom_id;

use super::*;

/// Whether `rev` names a snapshot: a commit, or `dir:` and a hash, given in full or by
/// at least seven hexadecimal digits.
fn snapshot_ref(rev: &str) -> bool {
    let hash = rev.strip_prefix("dir:").unwrap_or(rev);
    hash.len() >= 7 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The id and the snapshot a resource URI names. The id is percent-encoded in the URI, as
/// a read's `cite` writes it; an id written without escapes reads as itself.
pub fn resource_target(uri: &str) -> std::result::Result<(String, &str), String> {
    let rest = uri
        .strip_prefix("kiwi://atom/")
        .ok_or_else(|| format!("unknown resource `{uri}`"))?;
    let (id, rev) = rest
        .rsplit_once('@')
        .filter(|(id, rev)| !id.is_empty() && !rev.is_empty())
        .ok_or_else(|| "expected kiwi://atom/{id}@{rev}".to_owned())?;
    let id = decode_atom_id(id).ok_or_else(|| format!("`{id}` is not a percent-encoded id"))?;
    Ok((id, rev))
}

pub(crate) fn resource(
    ctx: &mut Ctx<'_, '_>,
    req: &ResourceRequest,
    pinned: Option<&Pinned<'_>>,
) -> Flow<Answer> {
    let (id, rev) = resource_target(&req.uri).map_err(Stop::Invalid)?;
    let missing = || Stop::Invalid(format!("no atom `{id}` at {rev}"));
    let (c, canonical) = match ctx.locate(std::slice::from_ref(&id))?.pop() {
        Some(Located::Found {
            corpus,
            resolved: Resolved::Visible(holder),
            ..
        }) => (corpus, holder.id),
        _ => return Err(missing()),
    };
    let unavailable = || Stop::Invalid(format!("snapshot `{rev}` is not available"));
    if !snapshot_ref(rev) {
        return Err(unavailable());
    }
    let current = ctx.corpus(c);
    let use_current = current.snapshot.manifest.commit.starts_with(rev);
    let text = if use_current {
        let located = ctx.locate(&[ctx.qualify(c, &canonical)])?.pop();
        let Some(Located::Found {
            resolved: Resolved::Visible(holder),
            ..
        }) = located
        else {
            return Err(missing());
        };
        let atoms = ctx.atoms(
            c,
            &[(holder.ord, 1)],
            Want {
                body: true,
                edges: false,
                docs: false,
            },
        )?;
        atoms
            .fields(holder.ord)
            .and_then(|f| f.body.clone())
            .ok_or_else(missing)?
    } else {
        let Some(pinned) = pinned.filter(|p| p.corpus == c && p.snapshot.manifest.commit.starts_with(rev))
        else {
            return Err(unavailable());
        };
        pinned_text(ctx, pinned, &canonical)?.ok_or_else(missing)?
    };
    // No paragraph of it may be held now only by atoms hidden from the caller.
    let hashes: Vec<String> = paragraph_hashes(&text)
        .iter()
        .map(|h| kiwi_core::ids::hex(h))
        .collect();
    if !hashes.is_empty() {
        let request = ParagraphsRequest {
            view: ctx.view_hex(c),
            hashes: hashes.clone(),
        };
        let mut batch = ctx.batch();
        let calls: Vec<usize> = (0..ctx.shards(c))
            .map(|shard| batch.push(Target::Shard { corpus: c, shard }, op::PARAGRAPHS, &request))
            .collect::<Flow<_>>()?;
        let replies = ctx.run(batch)?;
        let mut held = vec![(false, false); hashes.len()];
        for call in calls {
            let answer: ParagraphsResponse = replies.shard(call)?;
            for (slot, (visible, hidden)) in held.iter_mut().zip(answer.held) {
                slot.0 |= visible;
                slot.1 |= hidden;
            }
        }
        if held.iter().any(|(visible, hidden)| *hidden && !*visible) {
            return Err(missing());
        }
    }
    ctx.audit_sections(c, [canonical]);
    let response = ResourceResponse {
        uri: req.uri.clone(),
        text,
    };
    ctx.finish(&response, None)
}

/// The text of the atom `canonical` at a pinned snapshot, in the caller's view of it.
fn pinned_text(ctx: &mut Ctx<'_, '_>, pinned: &Pinned<'_>, canonical: &str) -> Flow<Option<String>> {
    ctx.set_pinned(pinned.snapshot.id.to_hex());
    let view = pinned.view.to_hex();
    let request = LookupRequest {
        view: view.clone(),
        filters: None,
        keys: vec![text::key(canonical)],
        kinds: vec![key_kind::IDS],
        stub: false,
        probe: false,
    };
    let mut batch = ctx.batch();
    let calls: Vec<usize> = (0..pinned.layout.shards.len())
        .map(|shard| batch.push(Target::Pinned { shard }, op::LOOKUP, &request))
        .collect::<Flow<_>>()?;
    let replies = ctx.run(batch)?;
    let handle = LookupHandle { calls, keys: 1 };
    let (hits, _) = handle.merge(&replies)?;
    let Some(holder) = hits
        .first()
        .and_then(|h| h.holders.iter().find(|h| h.kinds & key_kind::IDS != 0))
    else {
        return Ok(None);
    };
    let Some(shard) = pinned.layout.shard_of(pinned.snapshot, holder.ord) else {
        return Ok(None);
    };
    let mut batch = ctx.batch();
    let call = batch.push(
        Target::Pinned { shard },
        op::ATOMS,
        &AtomsRequest {
            view,
            ranges: vec![(holder.ord, 1)],
            body: true,
            edges: false,
            docs: false,
        },
    )?;
    let replies = ctx.run(batch)?;
    let answer: AtomsResponse = replies.shard(call)?;
    Ok(answer
        .atoms
        .into_iter()
        .find(|a| a.ord == holder.ord)
        .and_then(|a| a.fields)
        .and_then(|f| f.body))
}
