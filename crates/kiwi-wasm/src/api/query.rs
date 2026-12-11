//! The query-side calls: a shard engine answering operations, and the coordinator run
//! step by step.
//!
//! A shard opens a [`ShardEngine`] per activated manifest over its synchronous block
//! reader and passes operation bytes through (`query(op, request) → bytes`). A query is
//! a [`QueryRun`]: the server gives it the call (corpora, views, settings, the tool and
//! its request) and the decoded snapshots, then loops on [`QueryRun::step`]: each step
//! answers with the next round of calls (to shards, to the `Embedder` and `Reranker`
//! ports), with the answer, or with the caller's refusal. The server answers every call
//! of a round, in order, and steps again with those replies.
//!
//! Step answers (JSON):
//!
//! ```text
//! {"calls": [{"target": {"to": "shard", "corpus": 0, "shard": 1}, "op": "stats", "request": "<json>"}, …]}
//! {"done": {"answer": "<the tool's JSON, byte-stable>", "cursor": {"pointer": "/more/next/after", "payload": "…"} | null,
//!           "audit": [{"namespace": "acme", "sections": ["…"], "blocked": 0, "degraded": false}, …]}}
//! {"invalid": "<the message the caller is given>"}
//! {"stale": "<why>"}
//! ```
//!
//! Every shard request is an envelope `{"manifest": "<id hex>", "overlay": {"version",
//! "excluded"} | null, "request": {...}}`: a shard serving another manifest, or whose
//! memtable is no longer the one the run read, refuses it with an error starting with
//! `stale_manifest`. Answer such a reply with that error as usual: the run then steps to
//! `{"stale"}`, and the server runs the call again from the start on what is served now.
//! A record corpus names the shard holding its memtable (`memtable`); its first round
//! asks that shard for the memtable's state (op `overlay`).
//!
//! Targets are `{"to": "shard", "corpus", "shard"}` (a shard of a corpus's current
//! snapshot, by its index in the corpus's `layout`), `{"to": "pinned", "shard"}` (a shard
//! of a resource call's pinned snapshot), `{"to": "embed", "corpus"}` (request
//! `{"texts": [...]}`, reply `{"vectors": [[...]]}`) and `{"to": "rerank"}` (request
//! `{"query", "passages"}`, reply `{"scores": [...]}`). A port that fails is answered
//! with its error: the answer then says `degraded`. A shard that fails fails the call.
//!
//! The cursor's payload sits in the answer at its pointer; the server seals it there
//! (encrypts and MACs it) and opens it again before passing an `after` back.

use std::rc::Rc;

use kiwi_core::ContentId;
use kiwi_engine::BlockSource;
use kiwi_engine::EmbedderSpec;
use kiwi_engine::query::api::{MapRequest, ReadRequest, ResourceRequest, SearchRequest, TraceRequest};
use kiwi_engine::query::{
    Answer, Call, Corpus, Judge, Layout, Pinned, QueryConfig, Replay, Reply, ShardEngine, Snapshot, Step,
    Target, Tool, View, step,
};
use serde::{Deserialize, Serialize};

use super::{ApiResult, IdentityJson, text};

/// Opens a shard engine over the segments `segments` (hex ids) of the snapshot
/// `manifest`, reading them through `blocks`.
pub fn open_shard(
    manifest: &[u8],
    segments: &[String],
    blocks: Box<dyn BlockSource>,
) -> ApiResult<ShardEngine> {
    let snapshot = Rc::new(Snapshot::decode(manifest).map_err(text)?);
    open_shard_of(snapshot, segments, blocks)
}

/// Opens a shard engine over a decoded snapshot.
pub fn open_shard_of(
    snapshot: Rc<Snapshot>,
    segments: &[String],
    blocks: Box<dyn BlockSource>,
) -> ApiResult<ShardEngine> {
    let held = segments
        .iter()
        .map(|s| ContentId::from_hex(s))
        .collect::<Result<Vec<_>, _>>()
        .map_err(text)?;
    ShardEngine::open(snapshot, &held, blocks).map_err(text)
}

/// One corpus of a query, as JSON.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CorpusJson {
    /// The segments (hex ids) each shard holds; together, every segment once.
    pub layout: Vec<Vec<String>>,
    /// The caller's classes (hex), from `view`.
    pub view: Vec<String>,
    /// Answer settings.
    #[serde(default)]
    pub config: QueryConfig,
    /// The classes the query embedder may read (`embedder_classes`), when the corpus's
    /// queries can be embedded.
    #[serde(default)]
    pub embedder: Option<Vec<String>>,
    /// The classes the reranker may read, when one is configured.
    #[serde(default)]
    pub reranker: Option<Vec<String>>,
    /// For a record corpus: the shard (by layout index) holding its memtable.
    #[serde(default)]
    pub memtable: Option<usize>,
    /// The caller, so the run can judge memtable classes the snapshot does not list;
    /// absent, the caller reads none of them.
    #[serde(default)]
    pub identity: Option<IdentityJson>,
    /// The query embedder (`{name, model, dims, network}`), to judge those classes for
    /// it likewise.
    #[serde(default)]
    pub embedder_plugin: Option<EmbedderSpec>,
    /// The reranker, likewise.
    #[serde(default)]
    pub reranker_plugin: Option<EmbedderSpec>,
    /// The namespace its ids are qualified with in a federated answer, when not the
    /// snapshot's own (a record corpus sharing its governance with another).
    #[serde(default)]
    pub namespace: Option<String>,
    /// The corpus (by index) whose current snapshot's governance judges this one's
    /// memtable classes, when not its own.
    #[serde(default)]
    pub judged_by: Option<usize>,
}

/// A resource call's pinned snapshot, as JSON.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PinnedJson {
    /// The corpus it is a snapshot of.
    pub corpus: usize,
    /// Its layout.
    pub layout: Vec<Vec<String>>,
    /// The caller's view of it under the current governance (`view` with the current
    /// manifest as `governance`).
    pub view: Vec<String>,
}

/// A query, as JSON: `{"corpora": [...], "tool": "kiwi_search", "request": {...},
/// "pinned": {...}?}`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueryJson {
    /// The corpora, in the server's order.
    pub corpora: Vec<CorpusJson>,
    /// `kiwi_map`, `kiwi_search`, `kiwi_read`, `kiwi_trace` or `resource`.
    pub tool: String,
    /// The tool's request.
    pub request: serde_json::Value,
    /// For `resource`: the snapshot its `rev` names, when it is not the current one.
    #[serde(default)]
    pub pinned: Option<PinnedJson>,
}

/// The tool request of a query.
#[derive(Debug, Clone)]
enum ToolJson {
    Map(MapRequest),
    Search(SearchRequest),
    Read(ReadRequest),
    Trace(TraceRequest),
    Resource(ResourceRequest),
}

fn layout(snapshot: &Snapshot, shards: &[Vec<String>]) -> ApiResult<Layout> {
    let ids = shards
        .iter()
        .map(|s| {
            s.iter()
                .map(|id| ContentId::from_hex(id))
                .collect::<Result<Vec<_>, _>>()
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(text)?;
    Layout::new(&snapshot.manifest, &ids).map_err(text)
}

/// A query in progress: its call, its snapshots and the replies so far.
pub struct QueryRun {
    tool: ToolJson,
    corpora: Vec<CorpusJson>,
    pinned: Option<PinnedJson>,
    snapshots: Vec<Option<Rc<Snapshot>>>,
    layouts: Vec<Option<Layout>>,
    pinned_snapshot: Option<(Rc<Snapshot>, Layout)>,
    replay: Replay,
}

impl std::fmt::Debug for QueryRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("QueryRun")
            .field("tool", &self.tool)
            .field("rounds", &self.replay.rounds())
            .finish()
    }
}

/// One call of a step, as JSON.
#[derive(Debug, Serialize)]
struct CallJson<'a> {
    target: Target,
    op: &'a str,
    request: String,
}

impl QueryRun {
    /// Parses a query.
    pub fn new(input: &str) -> ApiResult<Self> {
        let input: QueryJson = serde_json::from_str(input).map_err(text)?;
        let request = input.request;
        let parse = |r: serde_json::Value| -> ApiResult<ToolJson> {
            Ok(match input.tool.as_str() {
                "kiwi_map" => ToolJson::Map(serde_json::from_value(r).map_err(text)?),
                "kiwi_search" => ToolJson::Search(serde_json::from_value(r).map_err(text)?),
                "kiwi_read" => ToolJson::Read(serde_json::from_value(r).map_err(text)?),
                "kiwi_trace" => ToolJson::Trace(serde_json::from_value(r).map_err(text)?),
                "resource" => ToolJson::Resource(serde_json::from_value(r).map_err(text)?),
                other => return Err(format!("unknown tool `{other}`")),
            })
        };
        let tool = parse(request)?;
        let count = input.corpora.len();
        Ok(Self {
            tool,
            corpora: input.corpora,
            pinned: input.pinned,
            snapshots: vec![None; count],
            layouts: vec![None; count],
            pinned_snapshot: None,
            replay: Replay::new(),
        })
    }

    /// Gives corpus `index` its decoded current snapshot.
    pub fn set_snapshot(&mut self, index: usize, snapshot: Rc<Snapshot>) -> ApiResult<()> {
        let corpus = self
            .corpora
            .get(index)
            .ok_or_else(|| format!("no corpus {index}"))?;
        self.layouts[index] = Some(layout(&snapshot, &corpus.layout)?);
        self.snapshots[index] = Some(snapshot);
        Ok(())
    }

    /// Gives a resource call its pinned snapshot.
    pub fn set_pinned(&mut self, snapshot: Rc<Snapshot>) -> ApiResult<()> {
        let pinned = self.pinned.as_ref().ok_or("the query names no pinned snapshot")?;
        let layout = layout(&snapshot, &pinned.layout)?;
        self.pinned_snapshot = Some((snapshot, layout));
        Ok(())
    }

    /// Gives the replies of the round the last step asked for, in order; refused when
    /// they do not number its calls, or when no round is pending.
    pub fn reply(&mut self, replies: Vec<Reply>) -> ApiResult<()> {
        self.replay.reply(replies)
    }

    /// The next step, as JSON (see the module documentation).
    pub fn step(&mut self) -> ApiResult<String> {
        let mut corpora = Vec::with_capacity(self.corpora.len());
        for (index, corpus) in self.corpora.iter().enumerate() {
            let (Some(snapshot), Some(layout)) = (&self.snapshots[index], &self.layouts[index]) else {
                return Err(format!("corpus {index} has no snapshot"));
            };
            let view = |classes: &[String], judge: Option<Judge>| -> ApiResult<View> {
                let view = View::from_hex(classes).map_err(text)?;
                Ok(match judge {
                    Some(judge) => view.judged_by(judge),
                    None => view,
                })
            };
            let reader = corpus.identity.as_ref().map(|i| {
                Judge::Reader(kiwi_policy::Identity {
                    principal: i.principal.clone(),
                    client: i.client.clone(),
                    channel: i.channel.clone(),
                    session_labels: i.session_labels.clone(),
                })
            });
            let plugin = |spec: &Option<EmbedderSpec>| spec.clone().map(Judge::Plugin);
            corpora.push(Corpus {
                snapshot,
                layout,
                view: view(&corpus.view, reader)?,
                config: corpus.config,
                embedder: corpus
                    .embedder
                    .as_deref()
                    .map(|c| view(c, plugin(&corpus.embedder_plugin)))
                    .transpose()?,
                reranker: corpus
                    .reranker
                    .as_deref()
                    .map(|c| view(c, plugin(&corpus.reranker_plugin)))
                    .transpose()?,
                memtable: corpus.memtable,
                namespace: corpus.namespace.clone(),
                judged_by: corpus.judged_by,
            });
        }
        let pinned = match (&self.pinned, &self.pinned_snapshot) {
            (Some(p), Some((snapshot, layout))) => Some(Pinned {
                corpus: p.corpus,
                snapshot,
                layout,
                view: View::from_hex(&p.view).map_err(text)?,
            }),
            _ => None,
        };
        let tool = match &self.tool {
            ToolJson::Map(r) => Tool::Map(r.clone()),
            ToolJson::Search(r) => Tool::Search(r.clone()),
            ToolJson::Read(r) => Tool::Read(r.clone()),
            ToolJson::Trace(r) => Tool::Trace(r.clone()),
            ToolJson::Resource(r) => Tool::Resource(r.clone(), pinned),
        };
        match step(&corpora, &tool, &mut self.replay) {
            Step::Calls(calls) => {
                let calls: Vec<CallJson<'_>> = calls.iter().map(call_json).collect::<ApiResult<_>>()?;
                serde_json::to_string(&serde_json::json!({ "calls": calls })).map_err(text)
            }
            Step::Done(answer) => done(&answer),
            Step::Invalid(message) => {
                serde_json::to_string(&serde_json::json!({ "invalid": message })).map_err(text)
            }
            Step::Stale(message) => {
                serde_json::to_string(&serde_json::json!({ "stale": message })).map_err(text)
            }
            Step::Failed(error) => Err(error.to_string()),
        }
    }
}

fn call_json(call: &Call) -> ApiResult<CallJson<'_>> {
    Ok(CallJson {
        target: call.target,
        op: &call.op,
        request: String::from_utf8(call.request.clone()).map_err(text)?,
    })
}

fn done(answer: &Answer) -> ApiResult<String> {
    serde_json::to_string(&serde_json::json!({
        "done": {
            "answer": answer.json,
            "cursor": answer.cursor,
            "audit": answer.audit,
        }
    }))
    .map_err(text)
}

#[cfg(all(test, feature = "build"))]
mod tests {
    #![allow(clippy::unwrap_used)]
    use std::cell::RefCell;

    use super::*;

    #[test]
    fn a_stepped_run_scatters_rounds_and_answers() {
        let fixture = crate::api::tests::acme_snapshot();
        let snapshot = Rc::new(Snapshot::decode(&fixture.manifest).unwrap());
        let segments: Vec<String> = snapshot.manifest.segments.iter().map(|s| s.id.to_hex()).collect();
        let blocks = fixture.blocks.clone();
        let shard = open_shard(&fixture.manifest, &segments, Box::new(blocks)).unwrap();
        let view = crate::api::view(
            &fixture.manifest,
            r#"{"principal":"alice","client":"claude-code","channel":"stdio"}"#,
            None,
        )
        .unwrap();
        let view: serde_json::Value = serde_json::from_str(&view).unwrap();
        let input = serde_json::json!({
            "corpora": [{"layout": [segments], "view": view["classes"]}],
            "tool": "kiwi_search",
            "request": {"queries": ["retries create duplicate charges"]},
        });
        let mut run = QueryRun::new(&input.to_string()).unwrap();
        run.set_snapshot(0, Rc::clone(&snapshot)).unwrap();
        let rounds = RefCell::new(0);
        let answer = loop {
            let step: serde_json::Value = serde_json::from_str(&run.step().unwrap()).unwrap();
            if let Some(done) = step.get("done") {
                break done["answer"].as_str().unwrap().to_owned();
            }
            *rounds.borrow_mut() += 1;
            let replies = step["calls"]
                .as_array()
                .unwrap()
                .iter()
                .map(|call| {
                    assert_eq!(call["target"]["to"], "shard");
                    let op = call["op"].as_str().unwrap();
                    shard
                        .query(op, call["request"].as_str().unwrap().as_bytes())
                        .map_err(|e| e.to_string())
                })
                .collect();
            run.reply(replies).unwrap();
        };
        assert!(*rounds.borrow() >= 3);
        assert!(answer.contains("adr/adr-005-idempotency-keys"), "{answer}");
        let mut bad = QueryRun::new(
            &serde_json::json!({
                "corpora": [{"layout": [snapshot.manifest.segments.iter().map(|s| s.id.to_hex()).collect::<Vec<_>>()], "view": []}],
                "tool": "kiwi_read",
                "request": {"ids": []},
            })
            .to_string(),
        )
        .unwrap();
        bad.set_snapshot(0, snapshot).unwrap();
        assert_eq!(bad.step().unwrap(), r#"{"invalid":"ids must not be empty"}"#);
        assert!(QueryRun::new(r#"{"corpora": [], "tool": "kiwi_fly", "request": {}}"#).is_err());
        // A round's replies must number its calls, and a stale shard makes the run stale.
        let mut run = QueryRun::new(&input.to_string()).unwrap();
        let snapshot = Rc::new(Snapshot::decode(&fixture.manifest).unwrap());
        run.set_snapshot(0, Rc::clone(&snapshot)).unwrap();
        let step: serde_json::Value = serde_json::from_str(&run.step().unwrap()).unwrap();
        let calls = step["calls"].as_array().unwrap().len();
        assert!(run.reply(Vec::new()).is_err());
        assert!(
            run.reply(vec![Err("stale_manifest: moved on".into()); calls])
                .is_ok()
        );
        let step: serde_json::Value = serde_json::from_str(&run.step().unwrap()).unwrap();
        assert!(
            step["stale"].as_str().unwrap().starts_with("stale_manifest"),
            "{step}"
        );
    }
}
