//! Hands a self-hosted gateway's traces, holds and incidents to the control
//! plane: `POST /api/v1/gateways/:id/reports`, with the token the heartbeat
//! keeps current.
//!
//! The messages wait in [`crate::store::Outbox`]. One replica at a time sends a
//! batch, oldest first, and deletes only what the control plane settled or
//! rejected; what it could not store stays and is sent again. The control plane
//! counts a trace once however often it arrives, so a batch whose answer got
//! lost is safe to repeat.

use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::RwLock;

use crate::store::{Outbox, Report, OUTBOX_CAP};

/// Between batches. A budget counts gateway spend this late, and the replicas of
/// one gateway stay well inside the control plane's 300 requests a minute.
const IDLE: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const SEND_TIMEOUT: Duration = Duration::from_secs(20);
const BATCH: usize = 100;
/// Below the 1 MB request body a reverse proxy commonly allows.
const BATCH_BYTES: usize = 900_000;
/// The control plane's error for a request it could not parse.
const UNREADABLE: &str = "Invalid reports payload";

#[derive(Debug, Deserialize)]
struct Answer {
    settled: Vec<String>,
    rejected: Vec<Rejected>,
}

#[derive(Debug, Deserialize)]
struct Rejected {
    id: String,
    reason: String,
}

/// What one turn did.
#[derive(Debug, PartialEq, Eq)]
pub enum Turn {
    /// Nothing is waiting, or another replica is sending.
    Idle,
    /// A batch was answered.
    Sent {
        /// More was waiting than one batch takes.
        more: bool,
    },
    /// The control plane or Valkey did not answer, or could not store anything.
    Failed(String),
}

pub struct Reporter {
    client: Arc<reqwest::Client>,
    url: String,
    token: Arc<RwLock<String>>,
    outbox: Outbox,
    /// Where the next batch starts: past what the last one had to leave.
    after: Option<String>,
    batch: usize,
}

impl Reporter {
    pub fn new(
        client: Arc<reqwest::Client>,
        control_plane_url: &str,
        gateway_id: &str,
        token: Arc<RwLock<String>>,
        outbox: Outbox,
    ) -> Self {
        Self {
            client,
            url: format!(
                "{}/api/v1/gateways/{gateway_id}/reports",
                control_plane_url.trim_end_matches('/')
            ),
            token,
            outbox,
            after: None,
            batch: BATCH,
        }
    }

    /// Send one batch.
    pub async fn turn(&mut self) -> Turn {
        let holder = match self.outbox.lock().await {
            Ok(Some(holder)) => holder,
            Ok(None) => return Turn::Idle,
            Err(e) => return Turn::Failed(format!("Valkey: {e}")),
        };
        let turn = self.send_batch().await;
        self.outbox.unlock(&holder).await;
        turn.unwrap_or_else(Turn::Failed)
    }

    async fn send_batch(&mut self) -> Result<Turn, String> {
        let valkey = |e: redis::RedisError| format!("Valkey: {e}");
        let mut reports = self
            .outbox
            .read(self.after.as_deref(), self.batch)
            .await
            .map_err(valkey)?;
        let mut bytes = 0;
        let fits = reports
            .iter()
            .take_while(|r| {
                bytes += r.payload.len();
                bytes <= BATCH_BYTES
            })
            .count();
        let more = reports.len() == self.batch || fits < reports.len();
        reports.truncate(fits.max(1));
        let Some(last) = reports.last().map(|r| r.id.clone()) else {
            // The end. What was left behind gets another turn from the start.
            return if self.after.take().is_some() {
                Err("some reports could not be stored".to_string())
            } else {
                Ok(Turn::Idle)
            };
        };

        let body = serde_json::json!({
            "reports": reports.iter().map(|r| serde_json::json!({
                "id": r.id,
                "kind": r.kind,
                "payload": serde_json::from_str::<serde_json::Value>(&r.payload).unwrap_or_default(),
            })).collect::<Vec<_>>(),
        });
        let token = self.token.read().await.clone();
        let resp = self
            .client
            .post(&self.url)
            .bearer_auth(token)
            .timeout(SEND_TIMEOUT)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("request failed: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            // The batch is too large, or holds one report this control plane
            // cannot read. Halve it until that one is alone, then let it go: it
            // would be refused forever, with everything behind it. Any other
            // 400 is not the control plane's word on the reports.
            let refused = status == reqwest::StatusCode::PAYLOAD_TOO_LARGE
                || (status == reqwest::StatusCode::BAD_REQUEST && text.contains(UNREADABLE));
            if !refused {
                return Err(format!("control plane answered {status}"));
            }
            if reports.len() > 1 {
                self.batch = reports.len() / 2;
                return Ok(Turn::Sent { more: true });
            }
            let refused = &reports[0];
            tracing::warn!(kind = %refused.kind, %status, "The control plane does not take this report; it is dropped");
            self.outbox.remove(&[refused]).await.map_err(valkey)?;
            return Ok(Turn::Sent { more: true });
        }
        let answer: Answer = resp
            .json()
            .await
            .map_err(|e| format!("unparsable answer: {e}"))?;

        for rejected in &answer.rejected {
            let kind = reports
                .iter()
                .find(|r| r.id == rejected.id)
                .map(|r| r.kind.as_str());
            tracing::warn!(kind, reason = %rejected.reason, "The control plane rejected a report; it is dropped");
        }
        let done: Vec<&Report> = reports
            .iter()
            .filter(|r| {
                answer.settled.contains(&r.id) || answer.rejected.iter().any(|x| x.id == r.id)
            })
            .collect();
        for hold in done
            .iter()
            .filter(|r| r.kind == "loop_review" && answer.settled.contains(&r.id))
        {
            self.outbox.hand_over_hold(hold).await.map_err(valkey)?;
        }
        self.outbox.remove(&done).await.map_err(valkey)?;
        self.batch = BATCH;
        // Go past what could not be stored, so that it holds up nothing behind it.
        if done.len() < reports.len() {
            self.after = Some(last);
        }
        if done.is_empty() {
            return Err("the control plane could not store any report".to_string());
        }
        Ok(Turn::Sent {
            more: more || self.after.is_some(),
        })
    }
}

/// Report for the life of the process.
pub fn spawn_report_loop(mut reporter: Reporter) {
    tokio::spawn(async move {
        let mut wait = IDLE;
        loop {
            match reporter.turn().await {
                Turn::Sent { more: true } => {
                    wait = IDLE;
                    continue;
                }
                Turn::Sent { more: false } | Turn::Idle => wait = IDLE,
                Turn::Failed(reason) => {
                    wait = (wait * 2).min(MAX_BACKOFF);
                    let waiting = reporter.outbox.len().await.unwrap_or_default();
                    tracing::warn!(
                        reason = %reason,
                        waiting,
                        retry_in_secs = wait.as_secs(),
                        "Traces and spending did not reach the control plane{}",
                        if waiting >= OUTBOX_CAP { "; the queue is full and the oldest are being lost" } else { "" }
                    );
                }
            }
            tokio::time::sleep(wait).await;
        }
    });
}
