//! The `#[wasm_bindgen]` layer of [`crate::api::host`]: governance and manifest facts,
//! document facts, policy tests and proposals, for the build module.

use js_sys::Function;
use wasm_bindgen::prelude::*;

use crate::api::host;
use crate::bindings::build::JsBlocks;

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
    host::propose_targets(manifest, request, &JsBlocks(read_block)).map_err(error)
}

/// Plans a proposal on its author's view.
#[wasm_bindgen]
pub fn propose(manifest: &[u8], request: &str, read_block: &Function) -> Result<String, JsError> {
    host::propose(manifest, request, &JsBlocks(read_block)).map_err(error)
}
