//! What a self-hosted gateway still has to report.
//!
//! The control plane listens on the Valkey of the deployment's own proxy. It
//! does not listen on a self-hosted gateway's, so a message nobody received
//! waits here, in a stream in the gateway's Valkey, until
//! [`crate::reports`] has handed it over. It outlives a restart of the proxy
//! and an outage of the control plane, up to [`OUTBOX_CAP`] messages.

use std::sync::Arc;

use redis::aio::ConnectionManager;
use redis::AsyncCommands;

/// Messages kept; past it the oldest go. Some tens of megabytes of Valkey
/// memory at most, within the gateway chart's 128 MB limit. An unreachable
/// control plane does not fill it: no request passes the key check then.
pub const OUTBOX_CAP: usize = 10_000;

/// A batch that takes longer than this has lost its turn to another replica.
const LOCK_MS: u64 = 60_000;

const UNLOCK_SCRIPT: &str =
    "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

/// One message waiting to be reported.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub id: String,
    pub kind: String,
    pub payload: String,
}

#[derive(Clone)]
pub struct Outbox {
    conn: Arc<ConnectionManager>,
    key: String,
}

impl Outbox {
    pub fn new(conn: Arc<ConnectionManager>, gateway_id: &str) -> Self {
        Self {
            conn,
            key: format!("intutic:gateway:{gateway_id}:outbox"),
        }
    }

    fn conn(&self) -> ConnectionManager {
        self.conn.as_ref().clone()
    }

    fn lock_key(&self) -> String {
        format!("{}:lock", self.key)
    }

    pub(super) async fn add(&self, kind: &str, payload: &str) -> redis::RedisResult<()> {
        redis::cmd("XADD")
            .arg(&self.key)
            .arg("MAXLEN")
            .arg("~")
            .arg(OUTBOX_CAP)
            .arg("*")
            .arg("kind")
            .arg(kind)
            .arg("payload")
            .arg(payload)
            .query_async(&mut self.conn())
            .await
    }

    /// Like [`Self::add`], for a caller with nobody to tell: a failure is logged.
    pub(super) async fn add_or_warn(&self, kind: &str, payload: &serde_json::Value) {
        if let Err(e) = self.add(kind, &payload.to_string()).await {
            tracing::warn!(error = %e, kind, "Could not queue a report for the control plane");
        }
    }

    pub async fn len(&self) -> redis::RedisResult<usize> {
        self.conn().xlen(&self.key).await
    }

    /// The oldest messages after `after` (from the first when `None`).
    pub async fn read(&self, after: Option<&str>, count: usize) -> redis::RedisResult<Vec<Report>> {
        let start = after.map_or_else(|| "-".to_string(), |id| format!("({id}"));
        let reply: redis::streams::StreamRangeReply = self
            .conn()
            .xrange_count(&self.key, start, "+", count)
            .await?;
        Ok(reply
            .ids
            .into_iter()
            .map(|entry| Report {
                kind: entry.get("kind").unwrap_or_default(),
                payload: entry.get("payload").unwrap_or_default(),
                id: entry.id,
            })
            .collect())
    }

    /// Forget messages the control plane is done with.
    pub async fn remove(&self, done: &[&Report]) -> redis::RedisResult<()> {
        if done.is_empty() {
            return Ok(());
        }
        let ids: Vec<&str> = done.iter().map(|r| r.id.as_str()).collect();
        self.conn().xdel(&self.key, &ids).await
    }

    /// Lift this gateway's own hold on a run the control plane now holds.
    ///
    /// The run's status keeps it refused from here on, and a person lifts that
    /// in the dashboard; the copy here would go on refusing it after that. Left
    /// alone on a Valkey that has the run's status, which is one the control
    /// plane writes itself.
    pub async fn hand_over_hold(&self, report: &Report) -> redis::RedisResult<()> {
        let hold: serde_json::Value = serde_json::from_str(&report.payload).unwrap_or_default();
        let Some(run) = hold["loop_run_id"].as_str() else {
            return Ok(());
        };
        let mut conn = self.conn();
        if conn.exists(super::valkey::loop_state_key(run)).await? {
            return Ok(());
        }
        conn.del(super::valkey::loop_review_key(run)).await
    }

    /// Take the turn to report, `None` while another replica has it.
    pub async fn lock(&self) -> redis::RedisResult<Option<String>> {
        let holder = nanoid::nanoid!();
        let taken: Option<String> = redis::cmd("SET")
            .arg(self.lock_key())
            .arg(&holder)
            .arg("NX")
            .arg("PX")
            .arg(LOCK_MS)
            .query_async(&mut self.conn())
            .await?;
        Ok(taken.map(|_| holder))
    }

    pub async fn unlock(&self, holder: &str) {
        let released: redis::RedisResult<i64> = redis::Script::new(UNLOCK_SCRIPT)
            .key(self.lock_key())
            .arg(holder)
            .invoke_async(&mut self.conn())
            .await;
        if let Err(e) = released {
            tracing::debug!(error = %e, "The report lock was not released; it expires by itself");
        }
    }
}
