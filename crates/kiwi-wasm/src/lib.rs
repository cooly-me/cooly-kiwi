//! wasm-bindgen bindings of the Kiwi engine's build side, with byte and JSON
//! boundaries: `compile_key`, `plan`, `compile`, `passages`, `assemble`, `merge`,
//! `manifest_summary` and `revision`. The query side is added beside them.
//!
//! [`api`] holds the calls as plain Rust; the `#[wasm_bindgen]` layer, built for
//! `wasm32` only, converts `Uint8Array`s and strings and calls the host's block reader,
//! a JavaScript function `(segmentId: string, offset: number, length: number) =>
//! Uint8Array`, synchronously.

#![cfg_attr(test, allow(clippy::unwrap_used))]

pub mod api;

#[cfg(target_arch = "wasm32")]
mod bindings {
    use std::borrow::Cow;

    use js_sys::{Array, Function, Object, Reflect, Uint8Array};
    use kiwi_core::{ContentId, KiwiError};
    use kiwi_engine::BlockSource;
    use wasm_bindgen::prelude::*;

    use crate::api;

    fn error(message: String) -> JsError {
        JsError::new(&message)
    }

    /// The host's block reader.
    struct JsBlocks<'a>(&'a Function);

    impl BlockSource for JsBlocks<'_> {
        fn read(&self, segment: &ContentId, offset: u64, len: u64) -> kiwi_core::Result<Cow<'_, [u8]>> {
            let value = self
                .0
                .call3(
                    &JsValue::NULL,
                    &JsValue::from_str(&segment.to_hex()),
                    &JsValue::from_f64(offset as f64),
                    &JsValue::from_f64(len as f64),
                )
                .map_err(|e| KiwiError::InvalidInput(format!("the block reader failed: {e:?}")))?;
            let bytes = value
                .dyn_into::<Uint8Array>()
                .map_err(|_| KiwiError::InvalidInput("the block reader must return a Uint8Array".into()))?
                .to_vec();
            if bytes.len() as u64 != len {
                return Err(KiwiError::InvalidInput(format!(
                    "the block reader returned {} bytes for {len}",
                    bytes.len()
                )));
            }
            Ok(Cow::Owned(bytes))
        }
    }

    fn set(object: &Object, key: &str, value: &JsValue) -> Result<(), JsError> {
        Reflect::set(object, &JsValue::from_str(key), value)
            .map(|_| ())
            .map_err(|_| JsError::new("could not build the result"))
    }

    fn bytes_or_null(bytes: Option<Vec<u8>>) -> JsValue {
        bytes.map_or(JsValue::NULL, |b| Uint8Array::from(b.as_slice()).into())
    }

    /// The compile key of a document: `{path, bytes_hash, defaults, kiwi_toml?}`.
    #[wasm_bindgen]
    pub fn compile_key(input: &str) -> Result<String, JsError> {
        api::compile_key(input).map_err(error)
    }

    /// Plans a build: `previous` manifest bytes (or null) and `{tree, governance}`;
    /// returns the plan's JSON.
    #[wasm_bindgen]
    pub fn plan(previous: Option<Vec<u8>>, input: &str) -> Result<String, JsError> {
        api::plan(previous.as_deref(), input).map_err(error)
    }

    /// Compiles a document; returns its `CompiledDoc` bytes.
    #[wasm_bindgen]
    pub fn compile(
        path: &str,
        bytes: &[u8],
        defaults: &str,
        kiwi_toml: Option<String>,
    ) -> Result<Vec<u8>, JsError> {
        api::compile(path, bytes, defaults, kiwi_toml).map_err(error)
    }

    /// The passages of a compiled document to embed, as JSON.
    #[wasm_bindgen]
    pub fn passages(doc: &[u8]) -> Result<String, JsError> {
        api::passages(doc).map_err(error)
    }

    /// Assembles a snapshot. Returns `{segment: Uint8Array | null, manifest: Uint8Array
    /// | null, json: string}`; `json` holds the ids, key conflicts, lint delta,
    /// `merge_due` and the report.
    #[wasm_bindgen]
    pub fn assemble(
        request: &str,
        previous: Option<Vec<u8>>,
        docs: Array,
        vectors: &[u8],
        read_block: &Function,
    ) -> Result<Object, JsError> {
        let docs: Vec<Vec<u8>> = docs
            .iter()
            .map(|d| {
                d.dyn_into::<Uint8Array>()
                    .map(|a| a.to_vec())
                    .map_err(|_| JsError::new("documents must be Uint8Arrays"))
            })
            .collect::<Result<_, _>>()?;
        let out = api::assemble(
            request,
            previous.as_deref(),
            &docs,
            vectors,
            &JsBlocks(read_block),
        )
        .map_err(error)?;
        let object = Object::new();
        set(&object, "segment", &bytes_or_null(out.segment))?;
        set(&object, "manifest", &bytes_or_null(out.manifest))?;
        set(&object, "json", &JsValue::from_str(&out.json))?;
        Ok(object)
    }

    /// Merges a manifest's segments into a new base. Returns `{segment, manifest,
    /// json}` like `assemble`.
    #[wasm_bindgen]
    pub fn merge(manifest: &[u8], read_block: &Function) -> Result<Object, JsError> {
        let out = api::merge(manifest, &JsBlocks(read_block)).map_err(error)?;
        let object = Object::new();
        set(&object, "segment", &bytes_or_null(out.segment))?;
        set(&object, "manifest", &bytes_or_null(Some(out.manifest)))?;
        set(&object, "json", &JsValue::from_str(&out.json))?;
        Ok(object)
    }

    /// A manifest's summary as JSON (segments to hydrate, lint state, lineage).
    #[wasm_bindgen]
    pub fn manifest_summary(manifest: &[u8]) -> Result<String, JsError> {
        api::manifest_summary(manifest).map_err(error)
    }

    /// The engine's compile revision.
    #[wasm_bindgen]
    pub fn revision() -> String {
        api::revision()
    }
}
