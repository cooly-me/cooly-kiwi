//! Running the coordinator: at once over local shards, or step by step for a host whose
//! shards and ports answer asynchronously.

use super::*;
use crate::query::shard::ShardEngine;

/// Where a stepped run is.
#[derive(Debug)]
pub enum Step {
    /// The next round to run: the host answers every call, in order, appends the
    /// replies to the ones it gave before, and steps again.
    Calls(Vec<Call>),
    /// The answer.
    Done(Answer),
    /// The request is invalid; the message is the caller's.
    Invalid(String),
    /// Something failed.
    Failed(EngineError),
}

/// A cluster that replays the replies of the rounds already run and stops at the first
/// round without them.
struct Replay<'r> {
    replies: &'r [Reply],
    used: usize,
}

impl Cluster for Replay<'_> {
    fn round(&mut self, calls: Vec<Call>) -> Flow<Vec<Reply>> {
        let rest = &self.replies[self.used..];
        if rest.is_empty() {
            return Err(Stop::Suspend(calls));
        }
        if rest.len() < calls.len() {
            return Err(Stop::Fail(EngineError::Invalid(format!(
                "a round of {} calls got {} replies",
                calls.len(),
                rest.len()
            ))));
        }
        self.used += calls.len();
        Ok(rest[..calls.len()].to_vec())
    }
}

/// Runs `tool` as far as `replies` (every reply given so far, round after round) take
/// it.
pub fn step(corpora: &[Corpus<'_>], tool: &Tool<'_>, replies: &[Reply]) -> Step {
    let mut replay = Replay { replies, used: 0 };
    match run(corpora, tool, &mut replay) {
        Ok(answer) if replay.used == replies.len() => Step::Done(answer),
        Ok(_) => Step::Failed(EngineError::Invalid(format!(
            "{} replies were given for {} calls",
            replies.len(),
            replay.used
        ))),
        Err(Stop::Suspend(calls)) => Step::Calls(calls),
        Err(Stop::Invalid(message)) => Step::Invalid(message),
        Err(Stop::Fail(error)) => Step::Failed(error),
    }
}

/// The `Embedder` port as a function: texts to vectors.
pub type EmbedFn<'f> = &'f dyn Fn(&[String]) -> std::result::Result<Vec<Vec<f32>>, String>;
/// The `Reranker` port as a function: a query and passages to scores.
pub type RerankFn<'f> = &'f dyn Fn(&str, &[String]) -> std::result::Result<Vec<f32>, String>;

/// A cluster of shards in this process, with the ports as functions.
pub struct LocalCluster<'s> {
    /// The shards of each corpus, by layout index.
    pub shards: Vec<Vec<&'s ShardEngine>>,
    /// The shards of a resource call's pinned snapshot.
    pub pinned: Vec<&'s ShardEngine>,
    /// The embedder, if any.
    pub embed: Option<EmbedFn<'s>>,
    /// The reranker, if any.
    pub rerank: Option<RerankFn<'s>>,
    /// Rounds run.
    pub rounds: usize,
}

impl std::fmt::Debug for LocalCluster<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalCluster")
            .field("corpora", &self.shards.len())
            .field("rounds", &self.rounds)
            .finish()
    }
}

#[derive(Deserialize)]
struct EmbedRequest {
    texts: Vec<String>,
}

#[derive(Deserialize)]
struct RerankRequest {
    query: String,
    passages: Vec<String>,
}

impl<'s> LocalCluster<'s> {
    /// A cluster of `shards`, without ports.
    pub fn new(shards: Vec<Vec<&'s ShardEngine>>) -> Self {
        Self {
            shards,
            pinned: Vec::new(),
            embed: None,
            rerank: None,
            rounds: 0,
        }
    }

    fn answer(&self, call: &Call) -> Reply {
        match call.target {
            Target::Shard { corpus, shard } => {
                let engine = self
                    .shards
                    .get(corpus)
                    .and_then(|s| s.get(shard))
                    .ok_or_else(|| format!("no shard {shard} of corpus {corpus}"))?;
                engine.query(&call.op, &call.request).map_err(|e| e.to_string())
            }
            Target::Pinned { shard } => {
                let engine = self
                    .pinned
                    .get(shard)
                    .ok_or_else(|| format!("no pinned shard {shard}"))?;
                engine.query(&call.op, &call.request).map_err(|e| e.to_string())
            }
            Target::Embed { .. } => {
                let embed = self.embed.ok_or("no embedder")?;
                let request: EmbedRequest =
                    serde_json::from_slice(&call.request).map_err(|e| e.to_string())?;
                let vectors = embed(&request.texts)?;
                serde_json::to_vec(&serde_json::json!({ "vectors": vectors })).map_err(|e| e.to_string())
            }
            Target::Rerank => {
                let rerank = self.rerank.ok_or("no reranker")?;
                let request: RerankRequest =
                    serde_json::from_slice(&call.request).map_err(|e| e.to_string())?;
                let scores = rerank(&request.query, &request.passages)?;
                serde_json::to_vec(&serde_json::json!({ "scores": scores })).map_err(|e| e.to_string())
            }
        }
    }
}

impl Cluster for LocalCluster<'_> {
    fn round(&mut self, calls: Vec<Call>) -> Flow<Vec<Reply>> {
        self.rounds += 1;
        Ok(calls.iter().map(|call| self.answer(call)).collect())
    }
}
