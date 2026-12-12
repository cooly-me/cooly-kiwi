//! The `#[wasm_bindgen]` layer of [`crate::api::host`]: governance and manifest facts,
//! document facts, policy tests and proposals, for the build module.

use js_sys::{Array, Function, Uint8Array};
use wasm_bindgen::prelude::*;

use crate::api::host;
use crate::bindings::JsBlocks;

fn error(message: String) -> JsError {
    JsError::new(&message)
}

/// Parses and checks governance files: `{hash, namespace, directory, labels,
/// kiwi_toml}`.
#[wasm_bindgen]
pub fn governance_info(files: &str) -> Result<String, JsError> {
    host::governance_info(files).map_err(error)
}

/// The labels an identity may read under governance files, without group limits.
#[wasm_bindgen]
pub fn governance_view(files: &str, identity: &str) -> Result<String, JsError> {
    host::governance_view(files, identity).map_err(error)
}

/// A manifest's facts as JSON.
#[wasm_bindgen]
pub fn manifest_info(manifest: &[u8]) -> Result<String, JsError> {
    host::manifest_info(manifest).map_err(error)
}

/// A compiled document's facts as JSON.
#[wasm_bindgen]
pub fn doc_facts(doc: &[u8]) -> Result<String, JsError> {
    host::doc_facts(doc).map_err(error)
}

/// `kiwi policy test` on governance files.
#[wasm_bindgen]
pub fn policy_tests(files: &str) -> Result<String, JsError> {
    host::policy_tests(files).map_err(error)
}

/// The files a proposal reads at its base.
#[wasm_bindgen]
pub fn propose_targets(manifest: &[u8], request: &str, read_block: &Function) -> Result<String, JsError> {
    host::propose_targets(manifest, request, &JsBlocks(read_block.clone())).map_err(error)
}

/// Plans a proposal on its author's view.
#[wasm_bindgen]
pub fn propose(manifest: &[u8], request: &str, read_block: &Function) -> Result<String, JsError> {
    host::propose(manifest, request, &JsBlocks(read_block.clone())).map_err(error)
}

/// The ids documents written over a snapshot would share with other documents.
#[wasm_bindgen]
pub fn claims(manifest: Option<Vec<u8>>, docs: Array, read_block: &Function) -> Result<String, JsError> {
    let docs: Vec<Vec<u8>> = docs
        .iter()
        .map(|d| {
            d.dyn_into::<Uint8Array>()
                .map(|a| a.to_vec())
                .map_err(|_| JsError::new("documents must be Uint8Arrays"))
        })
        .collect::<Result<_, _>>()?;
    host::claims(manifest.as_deref(), &docs, &JsBlocks(read_block.clone())).map_err(error)
}

/// The source line of each atom id a manifest holds.
#[wasm_bindgen]
pub fn atom_lines(manifest: &[u8], ids: &str, read_block: &Function) -> Result<String, JsError> {
    host::atom_lines(manifest, ids, &JsBlocks(read_block.clone())).map_err(error)
}
