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
    /// A shard serves another snapshot or its memtable changed: run the call again on
    /// the snapshot now served.
    Stale(String),
    /// Something failed.
    Failed(EngineError),
}

/// The rounds of a stepped run: the replies of each round run so far, and the answers
/// decoded from them, kept between steps so a replay decodes nothing twice.
#[derive(Debug, Default)]
pub struct Replay {
    rounds: Vec<Vec<Reply>>,
    cache: Rc<DecodeCache>,
    /// The number of calls of the round the last step asked for.
    pending: Option<usize>,
}

impl Replay {
    /// A run with no round yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds the replies of the round the last step asked for; their number must be that
    /// round's.
    pub fn reply(&mut self, replies: Vec<Reply>) -> std::result::Result<(), String> {
        match self.pending.take() {
            Some(expected) if expected == replies.len() => {
                self.rounds.push(replies);
                Ok(())
            }
            Some(expected) => {
                self.pending = Some(expected);
                Err(format!(
                    "the round asked for {expected} replies, not {}",
                    replies.len()
                ))
            }
            None => Err("no round is waiting for replies".into()),
        }
    }

    /// Rounds answered so far.
    pub fn rounds(&self) -> usize {
        self.rounds.len()
    }
}

/// A cluster serving the recorded rounds in order.
struct Replaying<'r> {
    rounds: &'r [Vec<Reply>],
    cache: Rc<DecodeCache>,
    next: usize,
}

impl Cluster for Replaying<'_> {
    fn round(&mut self, calls: Vec<Call>) -> Flow<Vec<Reply>> {
        let Some(replies) = self.rounds.get(self.next) else {
            return Err(Stop::Suspend(calls));
        };
        if replies.len() != calls.len() {
            return Err(Stop::Fail(EngineError::Invalid(format!(
                "round {} has {} calls but {} replies were given",
                self.next,
                calls.len(),
                replies.len()
            ))));
        }
        self.next += 1;
        Ok(replies.clone())
    }

    fn cache(&self) -> Option<Rc<DecodeCache>> {
        Some(Rc::clone(&self.cache))
    }
}

/// Runs `tool` as far as the rounds `replay` holds take it.
pub fn step(corpora: &[Corpus<'_>], tool: &Tool<'_>, replay: &mut Replay) -> Step {
    let mut cluster = Replaying {
        rounds: &replay.rounds,
        cache: Rc::clone(&replay.cache),
        next: 0,
    };
    let outcome = run(corpora, tool, &mut cluster);
    let used = cluster.next;
    match outcome {
        Ok(answer) if used == replay.rounds.len() => Step::Done(answer),
        Ok(_) => Step::Failed(EngineError::Invalid(format!(
            "{} rounds were given for {used}",
            replay.rounds.len()
        ))),
        Err(Stop::Suspend(calls)) => {
            replay.pending = Some(calls.len());
            Step::Calls(calls)
        }
        Err(Stop::Invalid(message)) => Step::Invalid(message),
        Err(Stop::Stale(message)) => Step::Stale(message),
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
