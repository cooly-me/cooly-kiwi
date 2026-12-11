//! wasm-bindgen bindings of the Kiwi engine, with byte and JSON boundaries.
//!
//! Two modules are built from this crate:
//!
//! - the **build module** (default feature `build`): `compile_key`, `plan`, `compile`,
//!   `passages`, `kept_passages`, `assemble`, `backfill`, `merge`, with everything
//!   below;
//! - the **query module** (`--no-default-features`): `view`, `embedder_classes`,
//!   `manifest_summary` and `revision`, without the compiler and its tokenizer data;
//!   the query calls are added beside them.
//!
//! [`api`] holds the calls as plain Rust; the `#[wasm_bindgen]` layer, built for
//! `wasm32` only, converts `Uint8Array`s and strings and calls the host's block reader,
//! a JavaScript function `(segmentId: string, offset: number, length: number) =>
//! Uint8Array`, synchronously.

#![cfg_attr(test, allow(clippy::unwrap_used))]

pub mod api;
#[cfg(all(target_arch = "wasm32", feature = "build"))]
mod host_bindings;

#[cfg(target_arch = "wasm32")]
mod bindings {
    use wasm_bindgen::prelude::*;

    use crate::api;

    fn error(message: String) -> JsError {
        JsError::new(&message)
    }

    /// The classes an identity (`{principal, client, channel, session_labels?}`) may
    /// read in a manifest: `{"classes": [...]}`.
    #[wasm_bindgen]
    pub fn view(manifest: &[u8], identity: &str) -> Result<String, JsError> {
        api::view(manifest, identity).map_err(error)
    }

    /// The classes of a manifest its embedder (`{name, model, dims, network}`) may read.
    #[wasm_bindgen]
    pub fn embedder_classes(manifest: &[u8], embedder: &str) -> Result<String, JsError> {
        api::embedder_classes(manifest, embedder).map_err(error)
    }

    /// A manifest's summary as JSON (segments to hydrate, lineage, embedder, missing
    /// vectors, lint state).
    #[wasm_bindgen]
    pub fn manifest_summary(manifest: &[u8]) -> Result<String, JsError> {
        api::manifest_summary(manifest).map_err(error)
    }

    /// The engine's compile revision.
    #[wasm_bindgen]
    pub fn revision() -> String {
        api::revision()
    }

    #[cfg(feature = "build")]
    pub(crate) mod build {
        use std::borrow::Cow;

        use js_sys::{Array, Function, Object, Reflect, Uint8Array};
        use kiwi_core::{ContentId, KiwiError};
        use kiwi_engine::BlockSource;
        use wasm_bindgen::prelude::*;

        use super::error;
        use crate::api;

        /// The host's block reader.
        pub(crate) struct JsBlocks<'a>(pub(crate) &'a Function);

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

        pub(crate) fn result(
            segment: Option<Vec<u8>>,
            manifest: Option<Vec<u8>>,
            json: &str,
        ) -> Result<Object, JsError> {
            let object = Object::new();
            let bytes =
                |b: Option<Vec<u8>>| b.map_or(JsValue::NULL, |b| Uint8Array::from(b.as_slice()).into());
            for (key, value) in [
                ("segment", bytes(segment)),
                ("manifest", bytes(manifest)),
                ("json", JsValue::from_str(json)),
            ] {
                Reflect::set(&object, &JsValue::from_str(key), &value)
                    .map_err(|_| JsError::new("could not build the result"))?;
            }
            Ok(object)
        }

        /// The compile key of a document: `{path, bytes_hash, defaults, kiwi_toml?}`.
        #[wasm_bindgen]
        pub fn compile_key(input: &str) -> Result<String, JsError> {
            api::compile_key(input).map_err(error)
        }

        /// Plans a build: `previous` manifest bytes (or null) and `{tree, governance,
        /// embedder?}`; returns the plan's JSON.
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

        /// The passages of a compiled document the embedder may read, as JSON.
        #[wasm_bindgen]
        pub fn passages(doc: &[u8], governance: &str, embedder: &str) -> Result<String, JsError> {
            api::passages(doc, governance, embedder).map_err(error)
        }

        /// The passages of kept documents (a plan's `refresh`) the embedder may read.
        #[wasm_bindgen]
        pub fn kept_passages(
            manifest: &[u8],
            paths: &str,
            embedder: &str,
            read_block: &Function,
        ) -> Result<String, JsError> {
            api::kept_passages(manifest, paths, embedder, &JsBlocks(read_block)).map_err(error)
        }

        /// Assembles a snapshot. Returns `{segment: Uint8Array | null, manifest:
        /// Uint8Array | null, json: string}`; `json` holds the ids, key conflicts, lint
        /// delta, `merge_due` and the report.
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
            result(out.segment, out.manifest, &out.json)
        }

        /// Writes again the vectors of kept documents that need them, without a
        /// compile. Answers like `assemble`.
        #[wasm_bindgen]
        pub fn backfill(
            manifest: &[u8],
            embedder: &str,
            vectors: &[u8],
            read_block: &Function,
        ) -> Result<Object, JsError> {
            let out = api::backfill(manifest, embedder, vectors, &JsBlocks(read_block)).map_err(error)?;
            result(out.segment, out.manifest, &out.json)
        }

        /// Merges a manifest's segments into a new base. Answers like `assemble`.
        #[wasm_bindgen]
        pub fn merge(manifest: &[u8], read_block: &Function) -> Result<Object, JsError> {
            let out = api::merge(manifest, &JsBlocks(read_block)).map_err(error)?;
            result(out.segment, Some(out.manifest), &out.json)
        }
    }
}
