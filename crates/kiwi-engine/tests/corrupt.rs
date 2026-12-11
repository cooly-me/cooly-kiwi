//! Untrusted bytes never panic: corrupted, truncated or random segments, manifests and
//! compiled documents decode to an error (or to whatever they still say), never to a
//! trap or an unbounded allocation.
//!
//! `PROPTEST_CASES` sets the number of cases (256 by default).

#![allow(clippy::unwrap_used)]

mod common;

use std::borrow::Cow;

use common::{Repo, Store, body};
use kiwi_compile::CompiledDoc;
use kiwi_core::manifest::{Manifest, MergePolicy};
use kiwi_core::{ContentId, KiwiError};
use kiwi_engine::{BlockSource, SnapshotView, logical, merge};
use kiwi_index::SegmentReader;
use kiwi_lint::LintSource;
use proptest::prelude::*;

/// A built corpus: its manifest, its one segment and a compiled document.
fn sample() -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    static SAMPLE: std::sync::OnceLock<(Vec<u8>, Vec<u8>, Vec<u8>)> = std::sync::OnceLock::new();
    SAMPLE.get_or_init(build_sample).clone()
}

fn build_sample() -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let mut repo = Repo::default();
    repo.set("KIWIOWNERS", "* label=internal\npublic/ label=public\n");
    repo.set(
        ".kiwi/policy.cedar",
        "permit (principal, action == Kiwi::Action::\"read\", resource) when { context.client == \"plugin\" };\n",
    );
    repo.set(
        "glossary.md",
        "---\ntype: glossary\n---\n# Terms\n\n## Payout\n\nAliases: settlement\n\nMoney out.\n",
    );
    for i in 0..3 {
        repo.set(
            &format!("public/d{i}.md"),
            format!(
                "---\nid: D-{i}\nsupersedes: D-{}\n---\n# D{i}\n\n{}\n\n## Part {{#part}}\n\n{} See [x](d{}.md#part).\n",
                (i + 1) % 3,
                body(),
                body(),
                (i + 2) % 3
            ),
        );
    }
    let mut store = Store::new(MergePolicy::default());
    let built = store.build(&repo, "c1", "2026-12-01").unwrap();
    let segment = built.segments[0].1.clone();
    let doc = kiwi_compile::compile(
        "public/d0.md",
        repo.files["public/d0.md"].as_bytes(),
        &kiwi_policy::PathDefaults::access(kiwi_core::model::AccessDecl::new("public", Vec::new())),
        &kiwi_compile::CompileConfig::default(),
    )
    .unwrap()
    .encode();
    (built.manifest_bytes, segment, doc)
}

/// Serves any bytes under any segment id.
struct Raw(Vec<u8>);

impl BlockSource for Raw {
    fn read(&self, _: &ContentId, offset: u64, len: u64) -> kiwi_core::Result<Cow<'_, [u8]>> {
        let start = usize::try_from(offset).map_err(|_| KiwiError::Corrupt("offset".into()))?;
        let end = start
            .checked_add(usize::try_from(len).map_err(|_| KiwiError::Corrupt("len".into()))?)
            .ok_or_else(|| KiwiError::Corrupt("range".into()))?;
        self.0
            .get(start..end)
            .map(Cow::Borrowed)
            .ok_or_else(|| KiwiError::Corrupt("range".into()))
    }
}

/// Every reader the engine has, over possibly corrupt bytes; the results are ignored,
/// only a panic fails.
fn exercise(manifest: &[u8], segment: &[u8], doc: &[u8], intact: &Manifest) {
    let _ = CompiledDoc::decode(doc);
    if let Ok(reader) = SegmentReader::open(segment, segment.len() as u64) {
        let _ = reader.meta();
        let _ = reader.classes();
        let _ = reader.decode_all();
        for key in ["d-0", "public/d1", "payout", "public/d2#part"] {
            let _ = reader.lookup(key);
            let _ = reader.incoming(key);
        }
        for i in 0..4 {
            let _ = reader.stored_doc(i);
            let _ = reader.body(i);
            let _ = reader.lengths(i);
            let _ = reader.vector(i, 0);
            let _ = reader.edges(i, 3);
            let _ = reader.glossary(i, 2);
        }
    }
    // The intact manifest over a corrupt segment: snapshot reads, lint, merge.
    let blocks = Raw(segment.to_vec());
    let mut intact = intact.clone();
    if let Some(entry) = intact.segments.first_mut() {
        entry.bytes = segment.len() as u64;
    }
    if let Ok(view) = SnapshotView::open(&intact, &blocks) {
        for path in ["public/d0", "glossary"] {
            let _ = view.doc(path);
            let _ = kiwi_lint::evaluate(&view, path);
        }
        let _ = view.holders("d-1");
    }
    let _ = logical(&intact, &blocks);
    let _ = merge(&intact, &blocks);
    if let Ok(decoded) = Manifest::decode(manifest) {
        let _ = decoded.encode();
        let _ = logical(&decoded, &blocks);
    }
}

#[derive(Debug, Clone)]
enum Damage {
    Flip(usize, u8),
    Truncate(usize),
    Splice(usize, Vec<u8>),
}

fn damage(bytes: &[u8], damages: &[Damage]) -> Vec<u8> {
    let mut out = bytes.to_vec();
    for d in damages {
        if out.is_empty() {
            break;
        }
        match d {
            Damage::Flip(at, mask) => {
                let at = at % out.len();
                out[at] ^= mask.max(&1);
            }
            Damage::Truncate(len) => out.truncate(len % out.len()),
            Damage::Splice(at, bytes) => {
                let at = at % out.len();
                let end = (at + bytes.len()).min(out.len());
                out.splice(at..end, bytes.iter().copied());
            }
        }
    }
    out
}

fn damages() -> impl Strategy<Value = Vec<Damage>> {
    prop::collection::vec(
        prop_oneof![
            8 => (any::<usize>(), any::<u8>()).prop_map(|(a, m)| Damage::Flip(a, m)),
            1 => any::<usize>().prop_map(Damage::Truncate),
            2 => (any::<usize>(), prop::collection::vec(any::<u8>(), 1..12)).prop_map(|(a, b)| Damage::Splice(a, b)),
        ],
        1..6,
    )
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: std::env::var("PROPTEST_CASES").ok().and_then(|c| c.parse().ok()).unwrap_or(256),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn corrupted_bytes_never_panic(
        on_manifest in damages(),
        on_segment in damages(),
        on_doc in damages(),
    ) {
        let (manifest, segment, doc) = sample();
        let intact = Manifest::decode(&manifest).unwrap();
        exercise(
            &damage(&manifest, &on_manifest),
            &damage(&segment, &on_segment),
            &damage(&doc, &on_doc),
            &intact,
        );
    }

    #[test]
    fn random_bytes_never_panic(bytes in prop::collection::vec(any::<u8>(), 0..512)) {
        let (manifest, _, _) = sample();
        let intact = Manifest::decode(&manifest).unwrap();
        // A plausible header in front of noise reaches the section parsers.
        let mut segment = b"KIWISEG\0".to_vec();
        segment.extend_from_slice(&kiwi_core::segment::SEGMENT_REVISION.to_le_bytes());
        segment.extend_from_slice(&bytes);
        exercise(&bytes, &segment, &bytes, &intact);
    }
}
