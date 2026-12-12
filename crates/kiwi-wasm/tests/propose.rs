//! Proposals planned through the build module's JSON calls, on a snapshot with content
//! some authors cannot see.

#![allow(clippy::unwrap_used, missing_docs)]

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::BTreeMap;

use kiwi_core::{ContentId, KiwiError};
use kiwi_engine::BlockSource;
use kiwi_wasm::api::host::{
    atom_lines, claims, doc_facts, governance_info, governance_view, manifest_info, policy_tests, propose,
    propose_targets,
};
use kiwi_wasm::api::{assemble, compile, plan};
use serde_json::{Value, json};

struct Blobs(RefCell<BTreeMap<String, Vec<u8>>>);

impl BlockSource for Blobs {
    fn read(&self, segment: &ContentId, offset: u64, len: u64) -> kiwi_core::Result<Cow<'_, [u8]>> {
        let blobs = self.0.borrow();
        let bytes = blobs
            .get(&segment.to_hex())
            .ok_or_else(|| KiwiError::InvalidInput("missing".into()))?;
        Ok(Cow::Owned(
            bytes[offset as usize..(offset + len) as usize].to_vec(),
        ))
    }
}

const OWNERS: &str = "* label=internal owner=@docs\nsecret/** label=restricted owner=@security\n";
const POLICY: &str = r#"permit (principal in Kiwi::Group::"staff", action, resource) when { resource.label == "internal" };
permit (principal in Kiwi::Group::"finance", action, resource) when { resource.label == "restricted" };
permit (principal in Kiwi::Group::"readers", action in [Kiwi::Action::"read", Kiwi::Action::"propose"], resource) when { resource.label == "internal" };
"#;
const PRINCIPALS: &str = "principals:\n  - id: alice\n    groups: [staff, finance]\n  - id: bob\n    groups: [staff]\n  - id: carol\n    groups: [readers]\n  - id: dave\n    groups: []\nclients:\n  - id: cli\n";
const TESTS: &str = "tests:\n  - name: bob reads internal\n    principal: bob\n    label: internal\n    expect: allow\n  - name: bob reads restricted\n    principal: bob\n    label: restricted\n    expect: allow\n";

const A: &str = "---\nid: A-1\nsummary: The A document.\n---\n# A\n\nIntro text for A.\n\n## Public part\n\nText anyone on staff reads.\n\n## Money {label=restricted}\n\nSecret numbers.\n\n## Tail\n\nMore text.\n";
const B: &str = "---\nid: B-1\nsummary: The B document.\n---\n# B\n\nSee [A](a.md).\n";
const S: &str = "---\nid: S-1\nsummary: Secret.\n---\n# S\n\nOnly finance.\n";

fn governance() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("KIWIOWNERS".to_owned(), OWNERS.to_owned()),
        (".kiwi/policy.cedar".to_owned(), POLICY.to_owned()),
        (".kiwi/principals.yaml".to_owned(), PRINCIPALS.to_owned()),
        (".kiwi/policy.tests.yaml".to_owned(), TESTS.to_owned()),
    ])
}

fn files() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("a.md".to_owned(), A.to_owned()),
        ("b.md".to_owned(), B.to_owned()),
        ("secret/s.md".to_owned(), S.to_owned()),
    ])
}

/// Builds a snapshot of the corpus; returns its manifest and the segment store.
fn snapshot() -> (Vec<u8>, Blobs) {
    let governance = governance();
    let docs = files();
    let tree: Vec<(String, String)> = docs
        .iter()
        .map(|(p, t)| (p.clone(), blake3::hash(t.as_bytes()).to_hex().to_string()))
        .chain(governance.keys().map(|p| (p.clone(), format!("g-{p}"))))
        .collect();
    let plan: Value = serde_json::from_str(
        &plan(
            None,
            &json!({ "tree": tree, "governance": governance }).to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    let mut bytes = Vec::new();
    let mut refs = Vec::new();
    for entry in plan["compile"].as_array().unwrap() {
        let file = entry["file"].as_str().unwrap();
        bytes.push(compile(file, docs[file].as_bytes(), &entry["defaults"].to_string(), None).unwrap());
        refs.push(json!({ "blob": entry["blob"], "key": entry["key"] }));
    }
    let blobs = Blobs(RefCell::new(BTreeMap::new()));
    let request = json!({
        "source": "git",
        "commit": "c0",
        "as_of": "2026-12-01",
        "full": true,
        "governance": governance,
        "files": plan["files"],
        "docs": refs,
        "removed": [],
    });
    let out = assemble(&request.to_string(), None, &bytes, &[], &blobs).unwrap();
    let result: Value = serde_json::from_str(&out.json).unwrap();
    blobs.0.borrow_mut().insert(
        result["segment_id"].as_str().unwrap().to_owned(),
        out.segment.unwrap(),
    );
    (out.manifest.unwrap(), blobs)
}

fn ask(principal: &str, changes: Value) -> Value {
    let (manifest, blobs) = snapshot();
    let identity = json!({ "principal": principal, "client": "cli", "channel": "token" });
    let request = json!({ "identity": identity, "changes": changes });
    let targets: Value =
        serde_json::from_str(&propose_targets(&manifest, &request.to_string(), &blobs).unwrap()).unwrap();
    let all = files();
    let mut texts = serde_json::Map::new();
    for target in targets.as_array().unwrap() {
        let file = target["file"].as_str().unwrap();
        texts.insert(file.to_owned(), Value::String(all[file].clone()));
    }
    let request = json!({ "identity": identity, "changes": changes, "files": texts });
    serde_json::from_str(&propose(&manifest, &request.to_string(), &blobs).unwrap()).unwrap()
}

fn content(plan: &Value, path: &str) -> String {
    plan["changes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["path"] == path)
        .and_then(|c| c["content"].as_str())
        .unwrap()
        .to_owned()
}

#[test]
fn a_section_edit_keeps_what_its_author_cannot_see() {
    let plan = ask(
        "bob",
        json!([{ "section": "a#public-part", "content": "Rewritten by Bob." }]),
    );
    assert_eq!(plan["status"], "planned", "{plan}");
    assert_eq!(plan["merge"], "direct");
    assert_eq!(plan["owner_review"], false);
    let a = content(&plan, "a.md");
    assert!(a.contains("Rewritten by Bob."));
    assert!(!a.contains("Text anyone on staff reads."));
    assert!(
        a.contains("## Money {label=restricted}\n\nSecret numbers."),
        "{a}"
    );
    let money = a.find("## Money").unwrap();
    assert!(a.find("Rewritten by Bob.").unwrap() < money && money < a.find("## Tail").unwrap());

    // Without the merge right, the same change needs review.
    let plan = ask(
        "carol",
        json!([{ "section": "a#public-part", "content": "Rewritten by Carol." }]),
    );
    assert_eq!(plan["status"], "planned", "{plan}");
    assert_eq!(plan["merge"], "review");
}

#[test]
fn hidden_sections_are_not_found_like_missing_ones() {
    let hidden = ask("bob", json!([{ "section": "a#money", "content": "x" }]));
    let missing = ask("bob", json!([{ "section": "a#nothing", "content": "x" }]));
    assert_eq!(hidden["status"], "refused");
    assert_eq!(
        hidden["message"].as_str().unwrap().replace("a#money", "?"),
        missing["message"].as_str().unwrap().replace("a#nothing", "?")
    );
    let other = ask("dave", json!([{ "section": "a#public-part", "content": "x" }]));
    assert_eq!(other["status"], "refused");
    // Alice reads it all and may change it.
    let alice = ask(
        "alice",
        json!([{ "section": "a#money", "content": "New numbers." }]),
    );
    assert_eq!(alice["status"], "planned", "{alice}");
    assert!(content(&alice, "a.md").contains("New numbers."));
}

#[test]
fn conflicts_with_hidden_content_ask_an_owner() {
    // Bob rewrites the whole file and drops the section the hidden one followed.
    let plan = ask(
        "bob",
        json!([{ "path": "a.md", "content": "---\nid: A-1\nsummary: The A document.\n---\n# A\n\nOnly intro now.\n\n## Tail\n\nMore text.\n" }]),
    );
    assert_eq!(plan["status"], "planned", "{plan}");
    assert_eq!(plan["owner_review"], true);
    assert_eq!(plan["review_owners"], json!(["@docs"]));
    assert!(content(&plan, "a.md").contains("Secret numbers."));
    assert!(!plan["notes"].as_array().unwrap().is_empty());

    // Deleting it would delete the hidden section too.
    let plan = ask("bob", json!([{ "path": "a.md" }]));
    assert_eq!(plan["owner_review"], true);

    // A new file claiming a hidden document's id.
    let plan = ask(
        "bob",
        json!([{ "path": "c.md", "content": "---\nid: S-1\nsummary: Mine.\n---\n# C\n\nText.\n" }]),
    );
    assert_eq!(plan["status"], "planned", "{plan}");
    assert_eq!(plan["owner_review"], true);
    assert_eq!(plan["merge"], "review", "a new file needs review");

    // The owner asked is the hidden holder's, not the proposed document's.
    assert_eq!(plan["review_owners"], json!(["@security"]), "{plan}");

    // A new file claiming a visible document's id is refused.
    let plan = ask(
        "bob",
        json!([{ "path": "c.md", "content": "---\nid: B-1\nsummary: Mine.\n---\n# C\n\nText.\n" }]),
    );
    assert_eq!(plan["status"], "refused", "{plan}");
}

#[test]
fn lint_runs_on_the_authors_view() {
    let plan = ask(
        "bob",
        json!([{ "path": "c.md", "content": "---\nid: C-1\nsummary: C.\n---\n# C\n\nSee [money](a.md#money) and [S](secret/s.md).\n" }]),
    );
    assert_eq!(plan["status"], "planned", "{plan}");
    let rules: Vec<&str> = plan["lint"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["rule"].as_str().unwrap())
        .collect();
    assert_eq!(rules.iter().filter(|r| **r == "broken-link").count(), 2, "{plan}");
    let alice = ask(
        "alice",
        json!([{ "path": "c.md", "content": "---\nid: C-1\nsummary: C.\n---\n# C\n\nSee [money](a.md#money) and [S](secret/s.md).\n" }]),
    );
    assert!(alice["lint"].as_array().unwrap().is_empty(), "{alice}");
}

#[test]
fn a_section_with_its_own_access_is_an_access_change() {
    // Bob may merge internal content, but a new section with an access chain the file did
    // not have needs review.
    let body = "Plain text.\n\n## Staff only {label=internal groups=staff}\n\nFor staff.";
    let plan = ask("bob", json!([{ "section": "b", "content": body }]));
    assert_eq!(plan["status"], "planned", "{plan}");
    assert_eq!(plan["merge"], "review", "{plan}");
    // Without the merge right on the new chain, it is refused.
    let plan = ask("carol", json!([{ "section": "b", "content": body }]));
    assert_eq!(plan["status"], "refused", "{plan}");
    // A plain section under the same access merges directly.
    let plan = ask(
        "bob",
        json!([{ "section": "b", "content": "Plain text.\n\n## More\n\nMore text." }]),
    );
    assert_eq!(plan["merge"], "direct", "{plan}");
}

#[test]
fn frontmatter_edits_and_access_changes() {
    let plan = ask(
        "bob",
        json!([{ "path": "b.md", "set": { "status": "approved" } }]),
    );
    assert_eq!(plan["status"], "planned", "{plan}");
    assert_eq!(plan["merge"], "direct");
    assert!(content(&plan, "b.md").contains("status: approved"));
    // Moving a document to restricted needs the merge right there: Bob has none.
    let plan = ask(
        "bob",
        json!([{ "path": "b.md", "set": { "access": { "label": "restricted" } } }]),
    );
    assert_eq!(plan["status"], "refused", "{plan}");
    let plan = ask(
        "alice",
        json!([{ "path": "b.md", "set": { "access": { "label": "restricted" } } }]),
    );
    assert_eq!(plan["status"], "planned", "{plan}");
    assert_eq!(plan["merge"], "review");
}

#[test]
fn governance_manifest_and_document_facts() {
    let info: Value =
        serde_json::from_str(&governance_info(&serde_json::to_string(&governance()).unwrap()).unwrap())
            .unwrap();
    assert_eq!(info["labels"], json!(["internal", "restricted"]));
    assert_eq!(info["directory"]["principals"][0]["id"], "alice");
    assert!(governance_info(r#"{"KIWIOWNERS": "x unknown=1\n"}"#).is_err());
    let view: Value = serde_json::from_str(
        &governance_view(
            &serde_json::to_string(&governance()).unwrap(),
            r#"{"principal":"bob","client":"cli","channel":"token"}"#,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(view["labels"], json!(["internal"]));
    let tests: Value =
        serde_json::from_str(&policy_tests(&serde_json::to_string(&governance()).unwrap()).unwrap()).unwrap();
    let passed: Vec<bool> = tests["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["passed"].as_bool().unwrap())
        .collect();
    assert_eq!(passed, [true, false]);
    let (manifest, _) = snapshot();
    let facts: Value = serde_json::from_str(&manifest_info(&manifest).unwrap()).unwrap();
    assert_eq!(facts["commit"], "c0");
    assert_eq!(facts["source"], "git");
    assert_eq!(facts["docs"].as_array().unwrap().len(), 3);
    assert_eq!(facts["segments"].as_array().unwrap().len(), 1);
    assert_eq!(facts["governance"]["KIWIOWNERS"], OWNERS);
    assert_eq!(facts["id"].as_str().unwrap(), ContentId::of(&manifest).to_hex());
    let doc = compile(
        "r/x.md",
        b"---\naccess: public\n---\n# X\n",
        r#"{"label":"internal"}"#,
        None,
    )
    .unwrap();
    let facts: Value = serde_json::from_str(&doc_facts(&doc).unwrap()).unwrap();
    assert_eq!(facts["declares_access"], true);
    assert_eq!(facts["path"], "r/x");
}

#[test]
fn claims_name_the_documents_that_would_share_an_id() {
    let (manifest, blobs) = snapshot();
    let doc =
        |path: &str, text: &str| compile(path, text.as_bytes(), r#"{"label":"internal"}"#, None).unwrap();
    let docs = vec![
        doc("r/1.md", "---\nid: R-1\n---\n# One\n"),
        doc("r/2.md", "---\nid: B-1\n---\n# Two\n"),
        doc("r/3.md", "---\nid: R-1\n---\n# Three\n"),
        doc("b.md", "---\nid: B-1\n---\n# B again\n"),
    ];
    let found: Value = serde_json::from_str(&claims(Some(&manifest), &docs, &blobs).unwrap()).unwrap();
    let docs_found: Vec<u64> = found
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["doc"].as_u64().unwrap())
        .collect();
    // b.md is replaced by the batch, so B-1 is free for r/2; r/3 then claims r/1's R-1 and
    // the new b.md claims r/2's B-1.
    assert_eq!(docs_found, [2, 3], "{found}");
    assert!(claims(None, &docs[..1], &blobs).unwrap().contains("[]"));
}

#[test]
fn atom_lines_locate_findings() {
    let (manifest, blobs) = snapshot();
    let lines: Value =
        serde_json::from_str(&atom_lines(&manifest, r#"["a", "a#public-part", "nothing"]"#, &blobs).unwrap())
            .unwrap();
    assert_eq!(lines, json!({ "a": 5, "a#public-part": 5 }));
}
