//! wasm-bindgen bindings of the Kiwi engine, with byte and JSON boundaries.
//!
//! Two modules are built from this crate:
//!
//! - the **build module** (default feature `build`): `compile_key`, `plan`, `compile`,
//!   `passages`, `kept_passages`, `assemble`, `backfill`, `merge`, with everything
//!   below;
//! - the **query module** (`--no-default-features`): `view`, `embedder_classes`,
//!   `manifest_summary`, `revision`, and the classes `Snapshot`, `ShardEngine` (a shard's
//!   operations over its segments) and `QueryRun` (the coordinator, step by step),
//!   without the compiler and its tokenizer data.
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
    use std::borrow::Cow;
    use std::rc::Rc;

    use js_sys::{Array, Function, Uint8Array};
    use kiwi_core::{ContentId, KiwiError};
    use kiwi_engine::BlockSource;
    use wasm_bindgen::prelude::*;

    use crate::api;

    fn error(message: String) -> JsError {
        JsError::new(&message)
    }

    /// The host's block reader, a JavaScript function `(segmentId, offset, length) =>
    /// Uint8Array` called synchronously; both modules read segments through it.
    pub(crate) struct JsBlocks(pub(crate) Function);

    impl BlockSource for JsBlocks {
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

    /// The classes an identity (`{principal, client, channel, session_labels?}`) may
    /// read in a manifest: `{"classes": [...]}`, judged by `governance`'s policy when it
    /// is given (a pinned snapshot under the current policy), else the manifest's own.
    #[wasm_bindgen]
    pub fn view(manifest: &[u8], identity: &str, governance: Option<Vec<u8>>) -> Result<String, JsError> {
        api::view(manifest, identity, governance.as_deref()).map_err(error)
    }

    /// The classes of a manifest its embedder (`{name, model, dims, network}`) may read,
    /// judged by `governance`'s policy when it is given, else the manifest's own.
    #[wasm_bindgen]
    pub fn embedder_classes(
        manifest: &[u8],
        embedder: &str,
        governance: Option<Vec<u8>>,
    ) -> Result<String, JsError> {
        api::embedder_classes(manifest, embedder, governance.as_deref()).map_err(error)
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

    /// A decoded manifest, shared by the query runs and shard engines of one snapshot;
    /// hosts keep one per manifest.
    #[wasm_bindgen]
    pub struct Snapshot(Rc<kiwi_engine::query::Snapshot>);

    #[wasm_bindgen]
    impl Snapshot {
        /// Decodes a manifest.
        #[wasm_bindgen(constructor)]
        pub fn new(manifest: &[u8]) -> Result<Snapshot, JsError> {
            kiwi_engine::query::Snapshot::decode(manifest)
                .map(|s| Snapshot(Rc::new(s)))
                .map_err(|e| JsError::new(&e.to_string()))
        }

        /// The commit it is of.
        #[wasm_bindgen(getter)]
        pub fn commit(&self) -> String {
            self.0.manifest.commit.clone()
        }

        /// Its content id (hex): the BLAKE3 of the manifest's bytes.
        #[wasm_bindgen(getter)]
        pub fn id(&self) -> String {
            self.0.id.to_hex()
        }
    }

    /// Memtable rows from JavaScript objects `{path, version, deleted, body?, vector?}`.
    fn memtable_rows(rows: &Array) -> Result<Vec<kiwi_engine::query::shard::MemtableRow>, JsError> {
        let field = |row: &JsValue, name: &str| {
            js_sys::Reflect::get(row, &JsValue::from_str(name))
                .map_err(|_| JsError::new(&format!("a memtable row has no `{name}`")))
        };
        let bytes = |value: JsValue, name: &str| -> Result<Option<Vec<u8>>, JsError> {
            if value.is_undefined() || value.is_null() {
                return Ok(None);
            }
            value
                .dyn_into::<Uint8Array>()
                .map(|b| Some(b.to_vec()))
                .map_err(|_| JsError::new(&format!("a memtable row's `{name}` must be a Uint8Array")))
        };
        let mut out = Vec::with_capacity(rows.length() as usize);
        for row in rows.iter() {
            let path = field(&row, "path")?
                .as_string()
                .ok_or_else(|| JsError::new("a memtable row's `path` must be a string"))?;
            let version = field(&row, "version")?;
            let version = match version.as_f64() {
                Some(v) if v >= 0.0 && v.fract() == 0.0 && v <= 9_007_199_254_740_991.0 => v as u64,
                _ => u64::try_from(js_sys::BigInt::from(version))
                    .map_err(|_| JsError::new("a memtable row's `version` must be a whole number"))?,
            };
            out.push(kiwi_engine::query::shard::MemtableRow {
                path,
                version,
                deleted: field(&row, "deleted")?.is_truthy(),
                body: bytes(field(&row, "body")?, "body")?,
                vector: bytes(field(&row, "vector")?, "vector")?,
            });
        }
        Ok(out)
    }

    /// One shard's engine over the segments it holds of one snapshot.
    #[wasm_bindgen]
    pub struct ShardEngine(kiwi_engine::query::ShardEngine);

    #[wasm_bindgen]
    impl ShardEngine {
        /// Opens the segments `segments` (hex ids) of `snapshot`, read through the host's
        /// synchronous `read_block`.
        #[wasm_bindgen(constructor)]
        pub fn new(
            snapshot: &Snapshot,
            segments: Vec<String>,
            read_block: Function,
        ) -> Result<ShardEngine, JsError> {
            api::query::open_shard_of(Rc::clone(&snapshot.0), &segments, Box::new(JsBlocks(read_block)))
                .map(ShardEngine)
                .map_err(error)
        }

        /// Runs one operation (`lookup`, `incoming`, `atoms`, `stats`, `search`, `map`,
        /// `literal`, `paragraphs`, `overlay`) on an envelope of JSON request bytes;
        /// answers JSON bytes. A request for another manifest or memtable state fails
        /// with a message starting with `stale_manifest`.
        pub fn query(&self, op: &str, request: &[u8]) -> Result<Vec<u8>, JsError> {
            self.0
                .query(op, request)
                .map_err(|e| JsError::new(&e.to_string()))
        }

        /// Replaces the shard's memtable with `rows`, as the host's memtable reader scans
        /// them: an array of `{path, version, deleted, body?: Uint8Array, vector?:
        /// Uint8Array}` (`body` a compiled record, `vector` its `[passage hash: 32][dims:
        /// u32 LE][dims × f32 LE]` records).
        #[wasm_bindgen(js_name = setMemtable)]
        pub fn set_memtable(&mut self, rows: Array) -> Result<(), JsError> {
            let rows = memtable_rows(&rows)?;
            self.0
                .set_memtable(&rows)
                .map_err(|e| JsError::new(&e.to_string()))
        }

        /// Applies what changed in the memtable since it was last set or applied: the
        /// `rows` written (in `setMemtable`'s shape) and the paths `removed`. Only those
        /// records are indexed again.
        #[wasm_bindgen(js_name = applyMemtable)]
        pub fn apply_memtable(&mut self, rows: Array, removed: Vec<String>) -> Result<(), JsError> {
            let rows = memtable_rows(&rows)?;
            self.0
                .apply_memtable(&rows, &removed)
                .map_err(|e| JsError::new(&e.to_string()))
        }

        /// Sets the most live vectors one exact dense scan of this shard reads.
        #[wasm_bindgen(js_name = setDenseCap)]
        pub fn set_dense_cap(&mut self, cap: u32) {
            self.0.set_dense_cap(cap as usize);
        }

        /// Bytes read through the block reader so far.
        #[wasm_bindgen(js_name = bytesRead)]
        pub fn bytes_read(&self) -> f64 {
            self.0.bytes_read() as f64
        }
    }

    /// A query in progress (see `api::query`): give it its snapshots, then step, answer
    /// each round's calls, and step again until it is done.
    #[wasm_bindgen]
    pub struct QueryRun(api::query::QueryRun);

    #[wasm_bindgen]
    impl QueryRun {
        /// Parses a query: `{corpora, tool, request, pinned?}`.
        #[wasm_bindgen(constructor)]
        pub fn new(input: &str) -> Result<QueryRun, JsError> {
            api::query::QueryRun::new(input).map(QueryRun).map_err(error)
        }

        /// Gives corpus `index` its current snapshot.
        #[wasm_bindgen(js_name = setSnapshot)]
        pub fn set_snapshot(&mut self, index: usize, snapshot: &Snapshot) -> Result<(), JsError> {
            self.0.set_snapshot(index, Rc::clone(&snapshot.0)).map_err(error)
        }

        /// Gives a resource call its pinned snapshot.
        #[wasm_bindgen(js_name = setPinned)]
        pub fn set_pinned(&mut self, snapshot: &Snapshot) -> Result<(), JsError> {
            self.0.set_pinned(Rc::clone(&snapshot.0)).map_err(error)
        }

        /// Gives the replies of the last step's calls, in order: each a `Uint8Array`, or a
        /// string saying why the call failed. Refused when they do not number the calls.
        pub fn reply(&mut self, replies: Array) -> Result<(), JsError> {
            let mut out = Vec::with_capacity(replies.length() as usize);
            for value in replies.iter() {
                if let Some(message) = value.as_string() {
                    out.push(Err(message));
                } else {
                    let bytes = value
                        .dyn_into::<Uint8Array>()
                        .map_err(|_| JsError::new("a reply must be a Uint8Array or a string"))?;
                    out.push(Ok(bytes.to_vec()));
                }
            }
            self.0.reply(out).map_err(error)
        }

        /// The next step: `{calls}`, `{done}`, `{invalid}` or `{stale}`, as JSON.
        pub fn step(&mut self) -> Result<String, JsError> {
            self.0.step().map_err(error)
        }
    }

    #[cfg(feature = "build")]
    pub(crate) mod build {
        use js_sys::{Array, Function, Object, Reflect, Uint8Array};
        use wasm_bindgen::prelude::*;

        use super::{JsBlocks, error};
        use crate::api;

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
            api::kept_passages(manifest, paths, embedder, &JsBlocks(read_block.clone())).map_err(error)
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
                &JsBlocks(read_block.clone()),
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
            let out =
                api::backfill(manifest, embedder, vectors, &JsBlocks(read_block.clone())).map_err(error)?;
            result(out.segment, out.manifest, &out.json)
        }

        /// Merges a manifest's segments into a new base. Answers like `assemble`.
        #[wasm_bindgen]
        pub fn merge(manifest: &[u8], read_block: &Function) -> Result<Object, JsError> {
            let out = api::merge(manifest, &JsBlocks(read_block.clone())).map_err(error)?;
            result(out.segment, Some(out.manifest), &out.json)
        }
    }
}
