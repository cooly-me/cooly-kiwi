//! `kiwi query`: a tool call answered on the store's snapshot, as a principal through a
//! client gets it, by the same shards and coordinator a server runs.

use std::path::PathBuf;
use std::rc::Rc;

use anyhow::{Context, Result, bail};
use clap::Args;
use kiwi_core::manifest::Manifest;
use kiwi_engine::MemoryBlocks;
use kiwi_engine::query::{
    Corpus, Layout, LocalCluster, QueryConfig, ShardEngine, Snapshot, Stop, Tool, View, embedder_view,
    view_of,
};
use kiwi_policy::Identity;

use crate::store::Store;

/// `kiwi query` arguments.
#[derive(Args, Debug)]
pub struct QueryArgs {
    /// The corpus directory whose store holds the snapshot.
    #[arg(default_value = ".")]
    corpus: PathBuf,
    /// The local blob directory (default <corpus>/.kiwi/build).
    #[arg(long)]
    store: Option<PathBuf>,
    /// The tool: `map`, `search`, `read`, `trace` or `resource`.
    #[arg(long, value_parser = ["map", "search", "read", "trace", "resource"])]
    tool: String,
    /// The tool's request, JSON (a resource takes `{"uri": "kiwi://atom/{id}@{rev}"}`).
    #[arg(long, default_value = "{}")]
    request: String,
    /// The principal asking.
    #[arg(long)]
    principal: String,
    /// The client it asks through.
    #[arg(long, default_value = "cli")]
    client: String,
    /// The channel (`stdio`, `oauth`…), as the policy sees it.
    #[arg(long, default_value = "stdio")]
    channel: String,
    /// Shards to spread the segments over (the answer is the same).
    #[arg(long, default_value_t = 1)]
    shards: usize,
}

/// A snapshot served by shards in this process.
pub struct Served {
    pub snapshot: Rc<Snapshot>,
    pub layout: Layout,
    pub shards: Vec<ShardEngine>,
}

impl Served {
    /// Serves `manifest` from `blocks` with its segments spread round-robin over `shards`.
    pub fn new(manifest: Manifest, blocks: Rc<MemoryBlocks>, shards: usize) -> Result<Self> {
        let snapshot = Rc::new(Snapshot::new(manifest)?);
        let mut groups = vec![Vec::new(); shards.clamp(1, snapshot.manifest.segments.len().max(1))];
        let count = groups.len();
        for (i, segment) in snapshot.manifest.segments.iter().enumerate() {
            groups[i % count].push(segment.id);
        }
        let layout = Layout::new(&snapshot.manifest, &groups)?;
        let shards = groups
            .iter()
            .map(|held| ShardEngine::open(Rc::clone(&snapshot), held, Box::new(Rc::clone(&blocks))))
            .collect::<kiwi_core::Result<_>>()?;
        Ok(Self {
            snapshot,
            layout,
            shards,
        })
    }

    /// The view of an identity.
    pub fn view(&self, identity: &Identity) -> Result<View> {
        let manifest = &self.snapshot.manifest;
        Ok(view_of(manifest, manifest, identity)?)
    }

    /// A view of every class: what the bench resolves its answers with.
    pub fn view_all(&self) -> View {
        View::new(self.snapshot.manifest.classes.iter().map(|(id, _)| *id))
    }

    /// Answers `tool` for `view`: the answer's JSON, or the refusal's message as an error.
    /// Queries are embedded when the snapshot has vectors.
    pub fn answer(&self, view: &View, tool: &Tool<'_>) -> Result<String> {
        self.answer_with(view, tool, true)
    }

    /// Answers `tool` with the lexical tiers only.
    pub fn answer_lexical(&self, view: &View, tool: &Tool<'_>) -> Result<String> {
        self.answer_with(view, tool, false)
    }

    fn answer_with(&self, view: &View, tool: &Tool<'_>, dense: bool) -> Result<String> {
        let embedder = match self.snapshot.manifest.embedder.as_ref().filter(|_| dense) {
            Some(state) => Some(embedder_view(
                &self.snapshot.manifest,
                &kiwi_engine::EmbedderSpec {
                    name: state.name.clone(),
                    model: state.model.clone(),
                    dims: state.dims,
                    network: state.network,
                },
            )?),
            None => None,
        };
        let corpora = [Corpus {
            snapshot: &self.snapshot,
            layout: &self.layout,
            view: view.clone(),
            config: QueryConfig::default(),
            embedder,
            reranker: None,
            memtable: None,
            namespace: None,
            judged_by: None,
        }];
        let embed = |texts: &[String]| -> std::result::Result<Vec<Vec<f32>>, String> {
            Ok(crate::hash_embed_all(texts))
        };
        let mut cluster = LocalCluster::new(vec![self.shards.iter().collect()]);
        cluster.embed = Some(&embed);
        match kiwi_engine::query::run(&corpora, tool, &mut cluster) {
            Ok(answer) => Ok(answer.json),
            Err(Stop::Invalid(message)) => bail!("{message}"),
            Err(Stop::Fail(error)) => Err(error.into()),
            Err(Stop::Suspend(_)) => bail!("a local run never waits"),
            Err(Stop::Stale(message)) => bail!("{message}"),
        }
    }

    /// Bytes the shards read from their segments so far.
    pub fn bytes_read(&self) -> u64 {
        self.shards.iter().map(ShardEngine::bytes_read).sum()
    }
}

/// The tool call `tool` (`map`, `search`, `read`, `trace`, `resource`) with its request.
pub fn tool(tool: &str, request: &str) -> Result<Tool<'static>> {
    let value: serde_json::Value = serde_json::from_str(request).context("--request is not JSON")?;
    Ok(match tool {
        "map" => Tool::Map(serde_json::from_value(value)?),
        "search" => Tool::Search(serde_json::from_value(value)?),
        "read" => Tool::Read(serde_json::from_value(value)?),
        "trace" => Tool::Trace(serde_json::from_value(value)?),
        "resource" => Tool::Resource(serde_json::from_value(value)?, None),
        other => bail!("unknown tool `{other}`"),
    })
}

pub fn run(args: &QueryArgs) -> Result<i32> {
    let store = Store::new(
        args.store
            .clone()
            .unwrap_or_else(|| args.corpus.join(".kiwi/build")),
    );
    let Some(manifest) = store.head()? else {
        bail!("the store holds no snapshot: run `kiwi build` first");
    };
    let blocks = Rc::new(store.blocks(Some(&manifest))?);
    let served = Served::new(manifest, blocks, args.shards)?;
    let view = served.view(&Identity::new(&args.principal, &args.client, &args.channel))?;
    match served.answer(&view, &tool(&args.tool, &args.request)?) {
        Ok(json) => {
            println!("{json}");
            Ok(0)
        }
        Err(error) => {
            eprintln!("kiwi: {error:#}");
            Ok(1)
        }
    }
}
