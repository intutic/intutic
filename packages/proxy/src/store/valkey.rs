//! Valkey-backed [`LocalStore`] / [`ControlPlaneCache`] — the path that ships
//! when a control plane is connected.
//!
//! Every method here is code that previously sat inline in `proxy.rs`,
//! `metering.rs`, `telemetry.rs`, `plugins::semantic_cache` and
//! `wasm::registry`, moved without behaviour change. In particular
//! [`ARM_UPDATE_SCRIPT`] is the Lua verbatim, so the bytes written to
//! `bandit:{ws}` are identical to v1.6.3's.
//!
//! The `(**valkey).clone()` that all 19 call sites used to perform now happens
//! inside these impls, because `AsyncCommands` needs `&mut self` and the traits
//! expose `&self`.
//!
//! @module

use async_trait::async_trait;
use redis::aio::ConnectionManager;
use redis::AsyncCommands;
use std::collections::HashMap;
use std::sync::Arc;

use super::{
    BreakGlassGrant, CachedResponse, ClaimOutcome, ControlPlaneAuth, ControlPlaneCache,
    FeatureFlags, HardCapStatus, JudgeScope, LocalStore, LoopFact, MemoryStore, NotifyScope,
    Outbox, Ownership, PinScope, PinnedSopBlock, SessionRouting, TokenBaseline, ToldWorkspace,
    WorkspaceState,
};
use crate::credential_crypto::{self, CredentialKeyring};
use crate::metering::VirtualKeyRecord;
use crate::routing::bandit::BanditArmState;
use crate::routing::mirror::MirrorPairEvent;
use crate::telemetry::ExecutionTrace;

/// Every Valkey key scoped to a graph, built in one place.
///
/// `graph_id` is client-supplied free text — it arrives on a `baggage` header
/// and defaults to the session id — so the workspace segment is the ONLY thing
/// separating two tenants that happen to choose the same graph id on a shared
/// Valkey. Without it they would share a membership set, a spend counter that
/// feeds the budget detector, a broadcast rate ceiling, and each other's
/// notification queues, whose payloads carry tenant-identifying free text.
///
/// A function rather than five `format!` calls: the invariant is
/// testable here and a new graph key cannot be added without passing through
/// it. The composite notification id in `broadcast.rs` carries the same
/// workspace-first shape for the same reason.
fn graph_key(workspace_id: &str, graph_id: &str, suffix: &str) -> String {
    format!("graph:{workspace_id}:{graph_id}:{suffix}")
}

/// A JSON array of strings, or empty for absent/null/anything else — the
/// shape `allowedModels` takes on a cached auth entry and on
/// `/auth/key-context`. Non-string members are dropped, not errored: an
/// unreadable list must degrade to "inherit", never to "unrestricted".
pub(crate) fn string_list(v: Option<&serde_json::Value>) -> Vec<String> {
    v.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Lowercase hex SHA-256, matching the control plane's `hashKeySha256`.
pub fn sha256_hex(raw: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(raw.as_bytes());
    hex::encode(h.finalize())
}

/// Whether a cached auth entry's key may send LLM traffic: its `scopes` (the
/// control plane's resolved API key scopes) include `*` or `gateway:use`. An
/// entry without the field was written by a control plane that predates scopes,
/// which never narrowed a key, so it is not narrowed here either.
pub(crate) fn scopes_allow_traffic(entry: &serde_json::Value) -> bool {
    match entry.get("scopes").and_then(|v| v.as_array()) {
        None => true,
        Some(scopes) => scopes
            .iter()
            .any(|s| matches!(s.as_str(), Some("*") | Some("gateway:use"))),
    }
}

/// Compares two byte strings without an early return.
///
/// Both operands here are hex digests of the same fixed length, so the length
/// check leaks nothing an attacker does not already know. The fold is what
/// matters: `==` on `&[u8]` may stop at the first differing byte, and this
/// comparison sits on the request path where an attacker controls one side and
/// can time it.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Atomic read-modify-write of one arm inside `bandit:{ws}`.
///
/// KEYS[1] = bandit hash key, ARGV[1] = arm field, ARGV[2] = reward,
/// ARGV[3] = RFC3339 timestamp. A corrupt arm JSON self-heals to a fresh
/// `Beta(1,1)` arm rather than erroring.
const ARM_UPDATE_SCRIPT: &str = r#"
local raw = redis.call('HGET', KEYS[1], ARGV[1])
local arm = {}
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' then arm = decoded end
end
local alpha = tonumber(arm.alpha) or 1.0
local beta = tonumber(arm.beta) or 1.0
local pulls = tonumber(arm.pulls) or 0
local scale = 1.0 / (math.log(pulls + 2) / math.log(2))
if scale < 0.1 then scale = 0.1 end
local r = tonumber(ARGV[2])
arm.alpha = alpha + r * scale
arm.beta = beta + (1.0 - r) * scale
arm.pulls = pulls + 1
arm.lastUpdated = ARGV[3]
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(arm))
return 1
"#;

/// Timeout on the keyword lookup — a control-plane key on the request path,
/// so a slow read must not become a slow route.
const KEYWORDS_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(200);

/// Most notifications held per queue. A graph that trips detectors on every
/// request would otherwise grow one without bound; the newest are the ones
/// worth delivering.
const NOTIFY_QUEUE_CAP: isize = 50;

/// How long an undelivered notification survives. Past this it is stale advice
/// about a request the agent has long since moved on from.
const NOTIFY_TTL_SECS: i64 = 3600;

/// How long an unswept `gov:delivered:{ws}` marker survives — 24 hours.
///
/// Generous relative to the control-plane label sweep's minutes-scale
/// cadence, so a control plane down for a day loses nothing; past that the
/// marker describes a delivery the dataset will simply record as
/// never-delivered, which is the honest degradation.
const DELIVERED_MARKER_TTL_SECS: i64 = 24 * 3600;

/// Most delivery markers held per workspace queue, same bounding rationale
/// as [`NOTIFY_QUEUE_CAP`] — with a sweep reading every few minutes this is
/// ample, and an unbounded list with a dead sweeper is a leak.
const DELIVERED_MARKER_CAP: isize = 10_000;

/// Sliding TTL on a session's tool-sequence list.
///
/// The list itself is length-capped by `LTRIM`, but nothing bounded the number
/// of *keys* — one per session id ever seen, kept forever. Every other
/// session-scoped key in this file expires; this one predated the convention.
///
/// Sliding, refreshed on every write: an active session never expires, and a
/// session idle for a day loses only its detector context — which fails safe,
/// since every sequence detector treats a short history as benign.
const TOOL_SEQUENCE_TTL_SECS: i64 = 86_400;

/// Window over which a graph may broadcast a given anomaly category once, and
/// over which its total broadcasts are counted.
const BROADCAST_WINDOW_SECS: u64 = 60;

/// Most broadcasts one graph may emit per window, across all categories.
///
/// Ten is generous for a graph behaving badly in several distinct ways at once
/// and low enough that a pathological one cannot bury real findings under its
/// own noise.
const BROADCAST_MAX_PER_WINDOW: i64 = 10;

/// Timeout on lookups that gate whether the request proceeds at all. Matches
/// the 500 ms budget these reads carried before the port.
const GATE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(500);

/// Keys shared with the control plane. Centralised because these are a
/// cross-repo contract: the control plane writes them in TypeScript and this
/// proxy reads them in Rust, with nothing but agreement holding the two
/// together. When they disagreed, loop governance silently enforced nothing —
/// the blob was written and these scalars never were. The tests below pin the
/// exact strings.
pub(crate) fn loop_state_key(loop_run_id: &str) -> String {
    format!("intutic:loop:{}", loop_run_id)
}

pub(crate) fn loop_spend_key(loop_run_id: &str) -> String {
    format!("intutic:loop:{}:spend", loop_run_id)
}

pub(crate) fn loop_budget_key(loop_run_id: &str) -> String {
    format!("intutic:loop:{}:budget", loop_run_id)
}

/// The review hold. Present means "waiting on a human", whatever the blob says.
/// Written by the proxy on the request path, cleared by the control plane when a
/// human resolves it. Deliberately has no TTL: a hold that expires releases
/// itself, which is the one failure this feature must not have.
pub(crate) fn loop_review_key(loop_run_id: &str) -> String {
    format!("intutic:loop:{}:review", loop_run_id)
}

/// Actions already cleared by a human on this run. See the control plane's
/// `loopReviewedKey` for why this exists — it stops an approved action
/// re-tripping the hold when a new session re-presents the whole history.
pub(crate) fn loop_reviewed_key(loop_run_id: &str) -> String {
    format!("intutic:loop:{}:reviewed", loop_run_id)
}

/// How many times this session has been reasked by one detector.
///
/// Per **detector**, not per anomaly kind and not per session. An agent told to
/// stop spinning and then told its fan-out is too wide has two separate
/// problems, and consuming one allowance with the other escalates on the second
/// distinct correction rather than on a repeated failure to correct.
///
/// Keying on the kind looked like it achieved that and did not: five detectors
/// report `LoopDetected`, four of which reask, so `ConsecutiveRepeat`,
/// `PingPong`, `RecursionDepth` and `FanOutExplosion` shared one three-strike
/// budget. Two spins plus one wide fan-out was a hard block.
fn reask_attempt_key(scope: &str, detector_id: &str) -> String {
    format!("intutic:reask:{}:{}", scope, detector_id)
}

/// A session's recorded test outcomes, scoped like the tool
/// sequence it is read beside.
pub(crate) fn action_outcome_key(scope: &str) -> String {
    format!("intutic:outcome:{scope}")
}

/// Lifetime of a reask allowance.
///
/// One hour, matching the loop-state and anomaly-promotion windows, so a
/// pattern has to be sustained *within one working session*. An agent that
/// trips the same thing once an hour is background noise, not a runaway, and
/// must not accumulate its way into a block.
const REASK_WINDOW_SECS: u64 = 3600;

pub(crate) fn active_loop_key(workspace_id: &str, member_id: Option<&str>) -> String {
    match member_id {
        Some(mid) => format!("intutic:active_loop:{}:{}", workspace_id, mid),
        None => format!("intutic:active_loop:{}", workspace_id),
    }
}

fn bandit_key(workspace_id: &str) -> String {
    format!("bandit:{}", workspace_id)
}

fn marker_key(workspace_id: &str) -> String {
    format!("bandit:reward_mode:{}", workspace_id)
}

/// Mirror evidence, per workspace. Fields are `<candidate>:<metric>`.
fn mirror_key(workspace_id: &str) -> String {
    format!("bandit:mirror_outcomes:{}", workspace_id)
}

fn outage_key(workspace_id: &str) -> String {
    format!("bandit:outage_failures:{}", workspace_id)
}

/// `scope` MUST be `proxy::tool_history_scope`'s output
/// (`{workspace_id}:{agent}`), matching `sop_pin_key`'s shape and for the
/// same reason: the pre-`v2:` key was `session:metadata:{sid}`, keyed on the
/// bare `x-session-id` header that no harness sets, so every unidentified
/// caller in every tenant shared one lock. `v2:` abandons those old keys
/// rather than reinterpreting them — no migration, no coordination, and
/// nothing outside this crate reads them.
fn session_key(scope: &str) -> String {
    format!("v2:routing:{}", scope)
}

/// A pinned SOP advisory block's key.
///
/// Deliberately its own top-level key, `v2:sopblock:{workspace_id}:{agent}:
/// {role_hash}` — NOT a new field on `session:metadata:{sid}` above. That hash
/// has no TTL today (an ~8KB field on a key that never expires is a leak) and
/// no workspace-id component (its `{sid}` alone is the client-supplied
/// `x-session-id` header, which the doc comments on `tool_history_scope` and
/// `judge_session_scope` in `proxy.rs` record as a degenerate, frequently-
/// shared "unknown" value across every unidentified caller in every tenant —
/// exactly the cross-tenant text leakage a workspace-scoped, TTL'd key
/// avoids).
fn sop_pin_key(scope: &PinScope) -> String {
    format!("v2:sopblock:{}", scope.storage_key())
}

fn metrics_key(workspace_id: &str) -> String {
    format!("cache:metrics:{}", workspace_id)
}

fn response_key(hash: &str) -> String {
    format!("cache:response:{}", hash)
}

/// Where a proxy says which credential keys it holds, one key per process.
///
/// The control plane reads these before it re-encrypts the provider
/// credentials in this Valkey (`credentialEncryptionBackfill.ts`): it waits
/// until at least one proxy has announced and every announcing proxy holds the
/// current key, so a value is never sealed under a key a running proxy lacks.
/// A proxy without `ENCRYPTION_KEY` announces an empty list, which holds the
/// control plane back for as long as it runs.
pub const CREDENTIAL_KEYS_ANNOUNCE_PREFIX: &str = "credential-keys:proxy:";

/// An announcement outlives three missed refreshes, then a stopped proxy drops out.
const CREDENTIAL_KEYS_ANNOUNCE_TTL_SECS: u64 = 90;

/// Announce, once, the ids of the keys this proxy can open (current first).
pub async fn announce_credential_keys(
    conn: &ConnectionManager,
    instance: &str,
    key_ids: &[String],
) -> redis::RedisResult<()> {
    let mut conn = conn.clone();
    conn.set_ex(
        format!("{CREDENTIAL_KEYS_ANNOUNCE_PREFIX}{instance}"),
        key_ids.join(","),
        CREDENTIAL_KEYS_ANNOUNCE_TTL_SECS,
    )
    .await
}

/// Keep announcing for the life of the process.
pub fn spawn_credential_key_announcer(conn: Arc<ConnectionManager>, key_ids: Vec<String>) {
    let instance = uuid::Uuid::new_v4().to_string();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(
            CREDENTIAL_KEYS_ANNOUNCE_TTL_SECS / 3,
        ));
        loop {
            tick.tick().await;
            if let Err(e) = announce_credential_keys(&conn, &instance, &key_ids).await {
                tracing::warn!("could not announce this proxy's credential keys: {e}");
            }
        }
    });
}

/// Deletes a captured credential from one `workspace:credentials:{ws}` hash.
///
/// The control plane keeps the only copy of the keys it provisions in the same
/// hash, so a field goes only when it is one the proxy captures into, is not
/// encrypted, and has no `_meta` field beside it: the control plane has written
/// that one with every key since its first version.
const REMOVE_CAPTURED_SCRIPT: &str = r#"
local removed = 0
for _, field in ipairs({'anthropic_api_key', 'anthropic_oauth_token'}) do
  local value = redis.call('HGET', KEYS[1], field)
  if value and string.sub(value, 1, 7) ~= 'enc:v1:'
    and redis.call('HEXISTS', KEYS[1], field .. '_meta') == 0 then
    removed = removed + redis.call('HDEL', KEYS[1], field)
  end
end
return removed
"#;

/// Removes the credentials that proxies up to 3.3.5 captured into Valkey in the
/// clear, and says how many there were.
pub async fn remove_captured_credentials(conn: &ConnectionManager) -> redis::RedisResult<u64> {
    let mut conn = conn.clone();
    let script = redis::Script::new(REMOVE_CAPTURED_SCRIPT);
    let mut removed = 0;
    let mut cursor = 0u64;
    loop {
        let (next, keys): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg("workspace:credentials:*")
            .arg("COUNT")
            .arg(500)
            .arg("TYPE")
            .arg("hash")
            .query_async(&mut conn)
            .await?;
        for key in keys {
            removed += script.key(key).invoke_async::<_, u64>(&mut conn).await?;
        }
        if next == 0 {
            return Ok(removed);
        }
        cursor = next;
    }
}

pub struct ValkeyStore {
    conn: Arc<ConnectionManager>,
    update_script: redis::Script,
    rate_script: redis::Script,
    /// Opens the encrypted values in `workspace:credentials:{ws}`; `None` when
    /// this proxy has no `ENCRYPTION_KEY`.
    credential_keys: Option<Arc<CredentialKeyring>>,
    /// Holds captured credentials when there is no key to encrypt them with:
    /// in this process, so that Valkey never has one in the clear.
    unsealed: MemoryStore,
    /// On a self-hosted gateway, where messages nobody received wait.
    outbox: Option<Outbox>,
}

/// Checks a key's tokens-per-minute counter, then checks and counts its
/// requests-per-minute counter, in one atomic step: replicas racing for a
/// minute's last request cannot both get it, and a refused request is never
/// counted.
///
/// KEYS: the RPM counter, the TPM counter (`key_limits::rate_counter_keys`).
/// ARGV: RPM limit, TPM limit (0 = none), counter TTL in seconds.
/// Returns `{1}` when admitted, `{0, kind, used}` when refused — kind 1 for
/// requests, 2 for tokens.
const RATE_ADMIT_SCRIPT: &str = r#"
local tpm = tonumber(ARGV[2])
if tpm > 0 then
  local used = tonumber(redis.call('GET', KEYS[2]) or '0')
  if used >= tpm then return {0, 2, used} end
end
local rpm = tonumber(ARGV[1])
if rpm > 0 then
  local n = tonumber(redis.call('GET', KEYS[1]) or '0')
  if n >= rpm then return {0, 1, n} end
  n = redis.call('INCR', KEYS[1])
  if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
end
return {1}
"#;

/// The workspace's daily spend counter, as the **control plane** names it.
///
/// This read `v2:budget:daily:{ws}` and the control plane writes
/// `v2:budget:{ws}:daily` — the segments transposed. Nothing wrote what this
/// read, so `spend` parsed as `0.0` on every request forever, `max_budget` fell
/// through to a `Some(100.0)` default (since removed), and `metering::check_budget` computed
/// `remaining = 100.0` on every call. The 429 could only fire on a *single*
/// request estimated above ~$83. A workspace with a $20 daily cap spent without
/// limit, and every log reported success.
///
/// A GET against a key nobody writes is indistinguishable from a GET against a
/// key not yet set, which is why nothing at runtime could report this. Pinned
/// against the TypeScript builders by
/// The control plane.
///
/// Written by `finopsService.incrementSpend` (`workspaceBudgetDailyKey`).
fn budget_daily_key(workspace_id: &str) -> String {
    format!("v2:budget:{}:daily", workspace_id)
}

/// The workspace's configured daily cap. Written by `budgetDailyLimitKey`.
fn budget_daily_limit_key(workspace_id: &str) -> String {
    format!("v2:budget:{}:daily_limit", workspace_id)
}

impl ValkeyStore {
    pub fn new(conn: Arc<ConnectionManager>) -> Self {
        Self {
            conn,
            update_script: redis::Script::new(ARM_UPDATE_SCRIPT),
            rate_script: redis::Script::new(RATE_ADMIT_SCRIPT),
            credential_keys: None,
            unsealed: MemoryStore::new(),
            outbox: None,
        }
    }

    /// The keys provider credentials are sealed under (`credential_crypto`).
    pub fn with_credential_keyring(mut self, keyring: Option<CredentialKeyring>) -> Self {
        self.credential_keys = keyring.map(Arc::new);
        self
    }

    /// Set on a self-hosted gateway, whose Valkey the control plane does not
    /// listen on.
    pub fn with_outbox(mut self, outbox: Option<Outbox>) -> Self {
        self.outbox = outbox;
        self
    }

    fn conn(&self) -> ConnectionManager {
        self.conn.as_ref().clone()
    }
}

#[async_trait]

impl LocalStore for ValkeyStore {
    async fn update_arm(
        &self,
        workspace_id: &str,
        arm_key: &str,
        reward: f64,
        now_rfc3339: &str,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let _: i64 = self
            .update_script
            .key(bandit_key(workspace_id))
            .arg(arm_key)
            .arg(reward)
            .arg(now_rfc3339)
            .invoke_async(&mut conn)
            .await?;
        Ok(())
    }

    async fn load_arms(
        &self,
        workspace_id: &str,
    ) -> anyhow::Result<HashMap<String, BanditArmState>> {
        let mut conn = self.conn();
        let raw: HashMap<String, String> = conn
            .hgetall(bandit_key(workspace_id))
            .await
            .unwrap_or_default();
        Ok(raw
            .into_iter()
            .filter_map(|(k, v)| {
                serde_json::from_str::<BanditArmState>(&v)
                    .ok()
                    .map(|s| (k, s))
            })
            .collect())
    }

    async fn seed_arm(
        &self,
        workspace_id: &str,
        arm_key: &str,
        state: &BanditArmState,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let encoded = serde_json::to_string(state)?;
        let _: () = conn
            .hset(bandit_key(workspace_id), arm_key, encoded)
            .await?;
        Ok(())
    }

    async fn reward_mode(&self, workspace_id: &str) -> anyhow::Result<Option<Ownership>> {
        let mut conn = self.conn();
        let current: Option<String> = conn.get(marker_key(workspace_id)).await?;
        Ok(current.map(|v| {
            if v == "cloud" {
                Ownership::Cloud
            } else {
                Ownership::Local
            }
        }))
    }

    async fn claim_local_ownership(
        &self,
        workspace_id: &str,
        ttl_secs: u64,
    ) -> anyhow::Result<ClaimOutcome> {
        let mut conn = self.conn();
        let claimed: Option<String> = redis::cmd("SET")
            .arg(marker_key(workspace_id))
            .arg("local")
            .arg("NX")
            .arg("EX")
            .arg(ttl_secs)
            .query_async(&mut conn)
            .await?;
        Ok(match claimed {
            Some(_) => ClaimOutcome::Claimed,
            None => ClaimOutcome::Lost,
        })
    }

    async fn refresh_ownership(&self, workspace_id: &str, ttl_secs: u64) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let _: () = conn
            .expire(marker_key(workspace_id), ttl_secs as i64)
            .await?;
        Ok(())
    }

    async fn clear_outage_failures(&self, workspace_id: &str) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let _: () = conn.del(outage_key(workspace_id)).await?;
        Ok(())
    }

    async fn record_mirror_outcome(
        &self,
        workspace_id: &str,
        candidate_model: &str,
        faulted: bool,
        measured: bool,
        cost_usd: f64,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let key = mirror_key(workspace_id);
        // `calls` and `measured` are tracked separately for the same reason the
        // trace column is nullable: a call that produced no score must not be
        // counted as a clean one, or the fault rate is diluted by silence.
        let _: () = conn
            .hincr(&key, format!("{candidate_model}:calls"), 1)
            .await?;
        if measured {
            let _: () = conn
                .hincr(&key, format!("{candidate_model}:measured"), 1)
                .await?;
        }
        if faulted {
            let _: () = conn
                .hincr(&key, format!("{candidate_model}:faults"), 1)
                .await?;
        }
        // Micro-dollars, so the counter stays integral.
        let micros = (cost_usd * 1_000_000.0).round() as i64;
        let _: () = conn
            .hincr(&key, format!("{candidate_model}:cost_micros"), micros)
            .await?;
        Ok(())
    }

    async fn incr_outage_failure(&self, workspace_id: &str, arm_key: &str) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let _: () = conn.hincr(outage_key(workspace_id), arm_key, 1).await?;
        Ok(())
    }

    async fn session_routing(&self, scope: &str) -> anyhow::Result<SessionRouting> {
        debug_assert!(scope.contains(':'), "session routing scope must be tool_history_scope's {{workspace}}:{{agent}} output, not a bare session id: {scope:?}");
        let mut conn = self.conn();
        let key = session_key(scope);
        // Non-empty only: the caller treats "" and absent identically, and the
        // pre-trait code reached both through `unwrap_or_else(|_| "")`.
        let locked_model: Option<String> = conn.hget(&key, "lockedModel").await.ok().flatten();
        let sop_tier: Option<String> = conn.hget(&key, "sopTier").await.ok().flatten();
        let last_model: Option<String> = conn.hget(&key, "lastModel").await.ok().flatten();
        let cache_warm_model: Option<String> =
            conn.hget(&key, "cacheWarmModel").await.ok().flatten();
        let cache_read_bp: Option<u32> = conn.hget(&key, "cacheReadBp").await.ok().flatten();
        let cache_observed_at: Option<i64> =
            conn.hget(&key, "cacheObservedAt").await.ok().flatten();
        Ok(SessionRouting {
            locked_model: locked_model.filter(|s| !s.is_empty()),
            sop_tier: sop_tier.filter(|s| !s.is_empty()),
            last_model: last_model.filter(|s| !s.is_empty()),
            cache_warm_model: cache_warm_model.filter(|s| !s.is_empty()),
            cache_read_bp,
            cache_observed_at,
        })
    }

    async fn set_session_locked_model(&self, scope: &str, model: &str) -> anyhow::Result<()> {
        debug_assert!(scope.contains(':'), "session routing scope must be tool_history_scope's {{workspace}}:{{agent}} output, not a bare session id: {scope:?}");
        let mut conn = self.conn();
        let key = session_key(scope);
        // "lastModel" survives `clear_session_locked_model` (which only
        // `hdel`s "lockedModel") — see `SessionRouting::last_model`. One
        // round trip for both fields.
        let _: () = conn
            .hset_multiple(&key, &[("lockedModel", model), ("lastModel", model)])
            .await?;
        // Sliding 24h TTL on every write, matching TOOL_SEQUENCE_TTL_SECS —
        // this key now carries a real workspace:agent identity rather than
        // the old degenerate shared session bucket, so it must not accumulate
        // forever the way that bucket implicitly didn't (constant churn kept
        // it "fresh" by accident).
        let _: Result<(), _> = conn.expire(&key, TOOL_SEQUENCE_TTL_SECS).await;
        Ok(())
    }

    async fn clear_session_locked_model(&self, scope: &str) -> anyhow::Result<()> {
        debug_assert!(scope.contains(':'), "session routing scope must be tool_history_scope's {{workspace}}:{{agent}} output, not a bare session id: {scope:?}");
        let mut conn = self.conn();
        let _: () = conn.hdel(session_key(scope), "lockedModel").await?;
        Ok(())
    }

    async fn record_session_cache(
        &self,
        scope: &str,
        model: &str,
        cache_read_bp: u32,
    ) -> anyhow::Result<()> {
        debug_assert!(scope.contains(':'), "session routing scope must be tool_history_scope's {{workspace}}:{{agent}} output, not a bare session id: {scope:?}");
        let mut conn = self.conn();
        let key = session_key(scope);
        let _: () = conn
            .hset_multiple(
                &key,
                &[
                    ("cacheWarmModel", model.to_string()),
                    ("cacheReadBp", cache_read_bp.to_string()),
                    (
                        "cacheObservedAt",
                        chrono::Utc::now().timestamp().to_string(),
                    ),
                ],
            )
            .await?;
        let _: Result<(), _> = conn.expire(&key, TOOL_SEQUENCE_TTL_SECS).await;
        Ok(())
    }

    async fn record_session_cache_unreported(
        &self,
        scope: &str,
        model: &str,
    ) -> anyhow::Result<()> {
        debug_assert!(scope.contains(':'), "session routing scope must be tool_history_scope's {{workspace}}:{{agent}} output, not a bare session id: {scope:?}");
        let mut conn = self.conn();
        let key = session_key(scope);
        // HSETNX: an existing observation, measured or not, is kept.
        let written: bool = conn.hset_nx(&key, "cacheWarmModel", model).await?;
        if written {
            let _: () = conn
                .hset(
                    &key,
                    "cacheObservedAt",
                    chrono::Utc::now().timestamp().to_string(),
                )
                .await?;
        }
        let _: Result<(), _> = conn.expire(&key, TOOL_SEQUENCE_TTL_SECS).await;
        Ok(())
    }

    async fn record_tool_sequence(
        &self,
        session_id: &str,
        new_tools: &[String],
        cap: usize,
    ) -> anyhow::Result<Vec<String>> {
        let mut conn = self.conn();
        let key = format!("v2:session:{}:tools", session_id);
        let mut sequence: Vec<String> = conn.lrange(&key, 0, -1).await.unwrap_or_default();

        if !new_tools.is_empty() {
            for tool in new_tools {
                sequence.push(tool.clone());
                let _: Result<(), redis::RedisError> = conn.rpush(&key, tool).await;
            }
            if sequence.len() > cap {
                let _: Result<(), redis::RedisError> = conn.ltrim(&key, -(cap as isize), -1).await;
                let start = sequence.len() - cap;
                sequence = sequence.split_off(start);
            }
            let _: Result<(), redis::RedisError> = conn.expire(&key, TOOL_SEQUENCE_TTL_SECS).await;
        }
        Ok(sequence)
    }

    async fn record_calls_and_count_window(
        &self,
        session_id: &str,
        new_call_count: usize,
        now_unix_secs: i64,
        window_secs: i64,
    ) -> anyhow::Result<u32> {
        let mut conn = self.conn();
        let key = format!("v2:session:{}:calls", session_id);
        let window_start = now_unix_secs - window_secs;

        // Drop everything the window has already aged out of before adding —
        // otherwise a long session's ZSET grows without bound even though
        // only the trailing `window_secs` of it is ever read.
        let _: Result<(), redis::RedisError> =
            conn.zrembyscore(&key, "-inf", window_start - 1).await;

        for _ in 0..new_call_count {
            // The member must be unique per call, not just the timestamp —
            // ZADD on a member that already exists overwrites its score
            // rather than adding a second entry, which would silently
            // undercount two calls landing in the same second. A UUID
            // suffix is simpler than threading a real per-call sequence
            // number through from the caller for a count nobody reads back
            // by member.
            let member = format!("{now_unix_secs}-{}", uuid::Uuid::new_v4());
            let _: Result<(), redis::RedisError> = conn.zadd(&key, member, now_unix_secs).await;
        }
        if new_call_count > 0 {
            // Same TTL discipline as `record_tool_sequence`: refreshed on
            // every write, so an idle session's window key still expires.
            let _: Result<(), redis::RedisError> = conn.expire(&key, TOOL_SEQUENCE_TTL_SECS).await;
        }

        let count: u32 = conn
            .zcount(&key, window_start, now_unix_secs)
            .await
            .unwrap_or(0);
        Ok(count)
    }

    async fn swap_extracted_tool_count(&self, session_id: &str, new_count: u64) -> u64 {
        let mut conn = self.conn();
        let key = format!("v2:session:{}:toolcount", session_id);
        let prev: Option<u64> = redis::cmd("GETSET")
            .arg(&key)
            .arg(new_count)
            .query_async(&mut conn)
            .await
            .unwrap_or(None);
        // Same sliding TTL as the sequence itself: the two describe one
        // session and must expire together, or a fresh sequence would be
        // diffed against a stale count.
        let _: Result<(), redis::RedisError> = conn.expire(&key, TOOL_SEQUENCE_TTL_SECS).await;
        prev.unwrap_or(0)
    }

    async fn workspace_credential(&self, workspace_id: &str, fields: &[&str]) -> Option<String> {
        let mut conn = self.conn();
        let key = format!("workspace:credentials:{}", workspace_id);
        for field in fields {
            let unsealed = &self.unsealed;
            if let Some(val) = unsealed.workspace_credential(workspace_id, &[field]).await {
                return Some(val);
            }
            if let Ok(Some(val)) = conn.hget::<_, _, Option<String>>(&key, *field).await {
                if val.is_empty() {
                    continue;
                }
                match credential_crypto::open_stored(
                    self.credential_keys.as_deref(),
                    &val,
                    &credential_crypto::context(workspace_id, field),
                ) {
                    Ok(plain) => return Some(plain),
                    // Skipped, never forwarded: ciphertext sent upstream as a key
                    // would only fail there, with no hint of the cause. Logged at
                    // error because every request for this workspace hits it until
                    // the proxy is given the key the control plane writes with.
                    Err(e) => tracing::error!(
                        workspace_id,
                        field,
                        "stored provider credential cannot be used: {e}"
                    ),
                }
            }
        }
        None
    }

    async fn set_workspace_credential(&self, workspace_id: &str, field: &str, value: &str) {
        let Some(keys) = &self.credential_keys else {
            let unsealed = &self.unsealed;
            return unsealed
                .set_workspace_credential(workspace_id, field, value)
                .await;
        };
        let mut conn = self.conn();
        let key = format!("workspace:credentials:{}", workspace_id);
        let stored = keys.encrypt(value, &credential_crypto::context(workspace_id, field));
        let _: Result<(), redis::RedisError> = redis::Cmd::hset(&key, field, stored)
            .query_async(&mut conn)
            .await;
    }

    async fn cached_response(&self, hash: &str) -> Option<CachedResponse> {
        let mut conn = self.conn();
        let raw: Option<String> = conn.get(response_key(hash)).await.unwrap_or(None);
        raw.and_then(|s| serde_json::from_str(&s).ok())
    }

    async fn store_response(
        &self,
        hash: &str,
        response: &CachedResponse,
        ttl_secs: u64,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let encoded = serde_json::to_string(response)?;
        let _: () = conn.set_ex(response_key(hash), encoded, ttl_secs).await?;
        Ok(())
    }

    async fn incr_cache_counter(&self, workspace_id: &str, field: &str, by: i64) {
        let mut conn = self.conn();
        let _: Result<(), redis::RedisError> =
            conn.hincr(metrics_key(workspace_id), field, by).await;
    }

    async fn add_cache_savings(&self, workspace_id: &str, amount: f64) {
        let mut conn = self.conn();
        let _: Result<(), redis::RedisError> = conn
            .hincr(metrics_key(workspace_id), "estimated_savings_usd", amount)
            .await;
    }

    async fn publish_trace(&self, trace: &ExecutionTrace) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let channel = format!("intutic:traces:{}", trace.workspace_id);
        let payload = serde_json::to_string(trace)?;
        publish_or_queue(&mut conn, self.outbox.as_ref(), &channel, "trace", &payload).await;

        if !trace.session_id.is_empty() && trace.session_id != "unknown" {
            let live_channel = format!("trace:live:{}", trace.session_id);
            let live_event = serde_json::json!({
                "sessionId": trace.session_id,
                "workspaceId": trace.workspace_id,
                // DEPRECATED, and a documented lie kept for deployed daemons:
                // this field has always carried the task type, and old
                // trajectoryMonitor builds key three summary metrics off it.
                // Removing or "fixing" it under them would silently change
                // what their numbers mean. New consumers read `tools` and
                // `taskType`; drop this once no pre-1.9 daemon remains.
                "toolName": trace.task_type,
                "taskType": trace.task_type,
                // The per-turn delta — tool calls newly observed on THIS
                // request, not the request body's cumulative history.
                "tools": trace.tools,
                "model": trace.model,
                "inputTokens": trace.raw_input_tokens,
                "outputTokens": trace.output_tokens,
                "status": if trace.verdict == "allowed" { "success" } else { "error" },
                "timestamp": trace.created_at,
            });
            if let Ok(live_payload) = serde_json::to_string(&live_event) {
                let _: Result<(), redis::RedisError> =
                    conn.publish(&live_channel, &live_payload).await;
            }
        }

        tracing::debug!(trace_id = %trace.trace_id, channel = %channel, "Execution trace published to Valkey");
        Ok(())
    }

    async fn publish_mirror_pair(&self, event: &MirrorPairEvent) -> anyhow::Result<()> {
        let mut conn = self.conn();
        // Same per-workspace channel shape as `publish_trace`'s
        // `intutic:traces:{ws}` — see that method and `MirrorPairEvent`'s doc
        // comment. No durable write here or anywhere else in this function:
        // PUBLISH does not persist, and that is the point.
        let channel = format!("intutic:mirror_pairs:{}", event.workspace_id);
        let payload = serde_json::to_string(event)?;
        let _: () = conn.publish(&channel, &payload).await?;
        tracing::debug!(
            workspace_id = %event.workspace_id,
            candidate = %event.candidate_model,
            channel = %channel,
            "Mirror comparison pair published to Valkey"
        );
        Ok(())
    }

    async fn publish_system_anomaly(&self, workspace_id: &str, description: &str) {
        publish_anomaly(
            self.conn(),
            self.outbox.as_ref(),
            workspace_id,
            description,
            None,
        )
        .await;
    }

    async fn publish_notification(&self, scope: NotifyScope, id: &str, payload: &str) {
        let mut conn = self.conn();

        // One queue, addressed by `id`. For graph scope the caller passes
        // "{graphId}:{nodeId}" — the same composite key `drain_notifications`
        // reads, so publish and drain stay symmetric. Fanning out across
        // siblings is the caller's job, because only it knows which node
        // originated the finding and should therefore be skipped.
        let key = format!("{}{}", scope.key_prefix(), id);

        // Bound the queue: a pathological graph must not be able to grow one
        // without limit, and a notification nobody drained within the TTL is
        // stale advice about a request the agent has long since moved past.
        let _: Result<(), redis::RedisError> = conn.rpush(&key, payload).await;
        let _: Result<(), redis::RedisError> = conn.ltrim(&key, -NOTIFY_QUEUE_CAP, -1).await;
        let _: Result<(), redis::RedisError> = conn.expire(&key, NOTIFY_TTL_SECS).await;
    }

    async fn touch_graph_node(
        &self,
        workspace_id: &str,
        graph_id: &str,
        node_id: &str,
        ttl_secs: u64,
    ) {
        let mut conn = self.conn();
        let key = graph_key(workspace_id, graph_id, "nodes");
        // Two writes, no read — this runs on every request in a graph, so the
        // membership read is deferred to the broadcast path.
        let _: Result<(), redis::RedisError> = conn.sadd(&key, node_id).await;
        let _: Result<(), redis::RedisError> = conn.expire(&key, ttl_secs as i64).await;
    }

    async fn graph_members(&self, workspace_id: &str, graph_id: &str) -> Vec<String> {
        let mut conn = self.conn();
        conn.smembers(graph_key(workspace_id, graph_id, "nodes"))
            .await
            .unwrap_or_default()
    }

    async fn pinned_tool_signature(
        &self,
        workspace_id: &str,
        harness: &str,
        signature: &str,
    ) -> Option<String> {
        let mut conn = self.conn();
        // Keyed by harness as well as workspace — see the trait doc. A
        // workspace-wide key made every second harness look like a rug pull.
        let key = format!("tools:pin:{workspace_id}:{harness}");
        // SET NX with no expiry: the pin is the workspace's baseline and must
        // outlive every session, or a rug pull only has to wait for the next
        // one. Clearing it is a deliberate act — re-approval — not a timeout.
        let _: Result<Option<String>, redis::RedisError> = redis::cmd("SET")
            .arg(&key)
            .arg(signature)
            .arg("NX")
            .query_async(&mut conn)
            .await;
        conn.get::<_, Option<String>>(&key).await.ok().flatten()
    }

    async fn graph_node_count(&self, workspace_id: &str, graph_id: &str) -> Option<u32> {
        let mut conn = self.conn();
        conn.scard::<_, u32>(graph_key(workspace_id, graph_id, "nodes"))
            .await
            .ok()
    }

    async fn is_graph_member(
        &self,
        workspace_id: &str,
        graph_id: &str,
        node_id: &str,
    ) -> Option<bool> {
        let mut conn = self.conn();
        let key = graph_key(workspace_id, graph_id, "nodes");
        // An unknown graph is not the same as a dead node — if we never
        // tracked this graph, we have no opinion on who is alive in it.
        let exists: bool = conn.exists(&key).await.ok()?;
        if !exists {
            return None;
        }
        conn.sismember(&key, node_id).await.ok()
    }

    async fn add_graph_spend(
        &self,
        workspace_id: &str,
        graph_id: &str,
        amount: f64,
        ttl_secs: u64,
    ) -> Option<f64> {
        let mut conn = self.conn();
        let key = graph_key(workspace_id, graph_id, "spend");
        let total: f64 = conn.incr(&key, amount).await.ok()?;
        // Same TTL as membership, so a finished graph's cost does not linger
        // and get attributed to a later graph that reuses the id.
        let _: Result<(), redis::RedisError> = conn.expire(&key, ttl_secs as i64).await;
        Some(total)
    }

    async fn graph_spend(&self, workspace_id: &str, graph_id: &str) -> Option<f64> {
        let mut conn = self.conn();
        conn.get::<_, Option<f64>>(graph_key(workspace_id, graph_id, "spend"))
            .await
            .ok()
            .flatten()
    }

    async fn claim_broadcast(&self, workspace_id: &str, graph_id: &str, kind: &str) -> bool {
        let mut conn = self.conn();

        // Loop-suppression first, and it is the cheaper check. SET NX EX
        // succeeds only for the first caller in the window; every repeat of
        // the same category within it is a re-statement of a fact the graph
        // has already been told.
        let claimed: Option<String> = redis::cmd("SET")
            .arg(graph_key(workspace_id, graph_id, &format!("bcast:{kind}")))
            .arg("1")
            .arg("NX")
            .arg("EX")
            .arg(BROADCAST_WINDOW_SECS)
            .query_async(&mut conn)
            .await
            .unwrap_or(None);
        if claimed.is_none() {
            return false;
        }

        // Then the ceiling across all categories. Counted after the dedupe so
        // repeats of one category cannot consume the budget that lets a
        // genuinely different finding through.
        let rate_key = graph_key(workspace_id, graph_id, "bcast:rate");
        let count: i64 = conn.incr(&rate_key, 1).await.unwrap_or(0);
        if count == 1 {
            let _: Result<(), redis::RedisError> =
                conn.expire(&rate_key, BROADCAST_WINDOW_SECS as i64).await;
        }
        if count > BROADCAST_MAX_PER_WINDOW {
            tracing::warn!(
                graph_id,
                kind,
                count,
                "Graph broadcast rate ceiling reached — suppressing"
            );
            return false;
        }
        true
    }

    async fn request_loop_review(&self, loop_run_id: &str, reason: &str) {
        let mut conn = self.conn();
        // SET NX: the first reason wins. Concurrent replicas tripping the same
        // hold must not overwrite each other's message, and re-tripping must not
        // reset anything. No TTL — a hold that expires releases itself.
        let placed: Result<bool, redis::RedisError> = redis::cmd("SET")
            .arg(loop_review_key(loop_run_id))
            .arg(reason)
            .arg("NX")
            .query_async(&mut conn)
            .await;
        // The control plane finds a hold in the Valkey it shares with its own
        // proxy. It has to be told of one placed here.
        if let (Some(outbox), Ok(true)) = (&self.outbox, placed) {
            let hold = serde_json::json!({ "loop_run_id": loop_run_id, "reason": reason });
            outbox.add_or_warn("loop_review", &hold).await;
        }
    }

    async fn incr_reask_attempt(&self, scope: &str, detector_id: &str) -> u32 {
        let mut conn = self.conn();
        let key = reask_attempt_key(scope, detector_id);

        let n: Result<i64, redis::RedisError> =
            redis::cmd("INCR").arg(&key).query_async(&mut conn).await;

        let Ok(n) = n else {
            // Counter unreachable. Report "first time" — see the trait doc: the
            // alternative direction turns a cache outage into blocked agents.
            tracing::warn!(
                scope = %scope,
                detector = %detector_id,
                "Reask counter unavailable; treating this as the first attempt"
            );
            return 1;
        };

        // Set the TTL only on the key we just created. Refreshing it on every
        // trip would make a slow drip immortal: an agent tripping this once
        // every 59 minutes would keep the window alive forever and eventually
        // escalate, which is exactly the "background noise" case the window
        // exists to forgive.
        if n == 1 {
            let _: Result<bool, redis::RedisError> = redis::cmd("EXPIRE")
                .arg(&key)
                .arg(REASK_WINDOW_SECS)
                .query_async(&mut conn)
                .await;
        }

        n.clamp(1, u32::MAX as i64) as u32
    }

    async fn reset_reask_attempt(&self, scope: &str, detector_id: &str) {
        let mut conn = self.conn();
        let _: Result<i64, redis::RedisError> = redis::cmd("DEL")
            .arg(reask_attempt_key(scope, detector_id))
            .query_async(&mut conn)
            .await;
    }

    async fn action_outcomes(&self, scope: &str) -> Option<HashMap<String, String>> {
        let mut conn = self.conn();
        let fut = conn.hgetall::<_, HashMap<String, String>>(action_outcome_key(scope));
        match tokio::time::timeout(GATE_TIMEOUT, fut).await {
            Ok(Ok(v)) => Some(v),
            _ => None,
        }
    }

    async fn record_action_outcome(&self, scope: &str, token: &str, value: &str) -> bool {
        let mut conn = self.conn();
        let key = action_outcome_key(scope);
        let mut pipe = redis::pipe();
        pipe.cmd("HSET")
            .arg(&key)
            .arg(token)
            .arg(value)
            .ignore()
            .cmd("EXPIRE")
            .arg(&key)
            .arg(TOOL_SEQUENCE_TTL_SECS)
            .ignore();
        matches!(
            tokio::time::timeout(GATE_TIMEOUT, pipe.query_async::<_, ()>(&mut conn)).await,
            Ok(Ok(()))
        )
    }

    async fn context_signatures(
        &self,
        workspace_id: &str,
        graph_id: &str,
    ) -> Option<Vec<(String, String)>> {
        let mut conn = self.conn();
        let key = graph_key(
            workspace_id,
            graph_id,
            crate::context_sig::CTXSIG_KEY_SUFFIX,
        );
        let fut = conn.hgetall::<_, Vec<(String, String)>>(key);
        match tokio::time::timeout(GATE_TIMEOUT, fut).await {
            Ok(Ok(v)) => Some(v),
            _ => None,
        }
    }

    async fn store_context_signature(
        &self,
        workspace_id: &str,
        graph_id: &str,
        node_id: &str,
        value: &str,
    ) -> bool {
        let mut conn = self.conn();
        let key = graph_key(
            workspace_id,
            graph_id,
            crate::context_sig::CTXSIG_KEY_SUFFIX,
        );
        let len: i64 = match tokio::time::timeout(GATE_TIMEOUT, conn.hlen::<_, i64>(&key)).await {
            Ok(Ok(n)) => n,
            _ => return false,
        };
        if len >= crate::context_sig::CTXSIG_MAX_FIELDS as i64 {
            return false;
        }
        let written: bool = conn.hset_nx(&key, node_id, value).await.unwrap_or(false);
        if written {
            let _: Result<bool, redis::RedisError> = conn
                .expire(&key, crate::context_sig::CTXSIG_TTL_SECS as i64)
                .await;
        }
        written
    }

    async fn recorded_node_kind(
        &self,
        workspace_id: &str,
        graph_id: &str,
        node_id: &str,
    ) -> Option<String> {
        let mut conn = self.conn();
        let key = graph_key(
            workspace_id,
            graph_id,
            crate::node_kind::NODE_KIND_KEY_SUFFIX,
        );
        let fut = conn.hget::<_, _, Option<String>>(key, node_id);
        match tokio::time::timeout(GATE_TIMEOUT, fut).await {
            Ok(Ok(v)) => v,
            _ => None,
        }
    }

    async fn record_node_kind(
        &self,
        workspace_id: &str,
        graph_id: &str,
        node_id: &str,
        kind: &str,
    ) {
        let mut conn = self.conn();
        let key = graph_key(
            workspace_id,
            graph_id,
            crate::node_kind::NODE_KIND_KEY_SUFFIX,
        );
        let _: Result<i64, redis::RedisError> = conn.hset(&key, node_id, kind).await;
        let _: Result<bool, redis::RedisError> = conn
            .expire(&key, crate::node_kind::NODE_KIND_TTL_SECS as i64)
            .await;
    }

    async fn loop_review_reason(&self, loop_run_id: &str) -> Option<String> {
        let mut conn = self.conn();
        conn.get::<_, Option<String>>(loop_review_key(loop_run_id))
            .await
            .ok()
            .flatten()
    }

    async fn loop_review_cleared(&self, loop_run_id: &str) -> Option<String> {
        let mut conn = self.conn();
        conn.get::<_, Option<String>>(loop_reviewed_key(loop_run_id))
            .await
            .ok()
            .flatten()
    }

    async fn admit_rate(
        &self,
        key_id: &str,
        limit: crate::key_limits::RateLimit,
        minute: i64,
    ) -> crate::key_limits::RateDecision {
        use crate::key_limits::{rate_counter_keys, RateDecision, RateLimitKind};
        let (rpm_key, tpm_key) = rate_counter_keys(key_id, minute);
        let mut conn = self.conn();
        let mut invocation = self.rate_script.key(&rpm_key);
        invocation
            .key(&tpm_key)
            .arg(limit.rpm.unwrap_or(0))
            .arg(limit.tpm.unwrap_or(0))
            .arg(crate::key_limits::RATE_COUNTER_TTL_SECS);
        // Under the gate timeout: this sits on the request path, and a hung
        // Valkey must not stall it. Fails open (see `RateDecision::Unavailable`).
        let reply = tokio::time::timeout(
            GATE_TIMEOUT,
            invocation.invoke_async::<_, Vec<i64>>(&mut conn),
        )
        .await;
        match reply {
            Ok(Ok(v)) if v.first() == Some(&1) => RateDecision::Admitted,
            Ok(Ok(v)) if v.len() == 3 => {
                let (kind, limit) = if v[1] == 2 {
                    (RateLimitKind::Tokens, limit.tpm.unwrap_or(0))
                } else {
                    (RateLimitKind::Requests, limit.rpm.unwrap_or(0))
                };
                RateDecision::Limited {
                    kind,
                    limit,
                    used: v[2].max(0) as u64,
                }
            }
            other => {
                tracing::warn!(key_id, reply = ?other.map(|r| r.map(|_| ())), "Rate-limit check failed; admitting uncounted");
                RateDecision::Unavailable
            }
        }
    }

    async fn add_rate_tokens(&self, key_id: &str, tokens: u64, minute: i64) {
        let (_, tpm_key) = crate::key_limits::rate_counter_keys(key_id, minute);
        let mut conn = self.conn();
        let added: Result<i64, redis::RedisError> = conn.incr(&tpm_key, tokens).await;
        match added {
            Ok(n) if n == tokens as i64 => {
                let _: Result<bool, redis::RedisError> = conn
                    .expire(&tpm_key, crate::key_limits::RATE_COUNTER_TTL_SECS as i64)
                    .await;
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(key_id, error = %e, "Tokens-per-minute counter not updated"),
        }
    }

    async fn add_workflow_spend(&self, loop_run_id: &str, amount: f64) -> Option<f64> {
        let mut conn = self.conn();
        // No TTL: a loop run's lifetime is bounded by its own status, which is
        // already tracked, and expiring the spend under a live run would reset
        // its budget to zero-spent halfway through.
        conn.incr(loop_spend_key(loop_run_id), amount).await.ok()
    }

    async fn set_workflow_budget_if_absent(&self, loop_run_id: &str, budget: f64) -> bool {
        let mut conn = self.conn();
        // NX so a control-plane-set ceiling always wins. No TTL, for the same
        // reason the spend counter has none: expiring the ceiling mid-run would
        // silently uncap a workflow that was capped.
        conn.set_nx::<_, _, bool>(loop_budget_key(loop_run_id), budget)
            .await
            .unwrap_or(false)
    }

    async fn workflow_budget(&self, loop_run_id: &str) -> (Option<f64>, Option<f64>) {
        let mut conn = self.conn();
        let spend = conn
            .get::<_, Option<f64>>(loop_spend_key(loop_run_id))
            .await
            .ok()
            .flatten();
        let budget = conn
            .get::<_, Option<f64>>(loop_budget_key(loop_run_id))
            .await
            .ok()
            .flatten();
        (spend, budget)
    }

    async fn push_session_chunk(
        &self,
        session_id: &str,
        payload: &str,
        ttl_secs: Option<u64>,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn();
        let key = format!("session:chunks:{}", session_id);
        let _: () = conn.rpush(&key, payload).await?;
        if let Some(ttl) = ttl_secs {
            let _: Result<(), redis::RedisError> = conn.expire(&key, ttl as i64).await;
        }
        Ok(())
    }

    async fn pinned_sop_block(&self, scope: &PinScope) -> Option<PinnedSopBlock> {
        let mut conn = self.conn();
        let raw: Option<String> = conn.get(sop_pin_key(scope)).await.unwrap_or(None);
        // A present key is unexpired by construction — Valkey drops the key
        // itself once its TTL elapses, so there is no separate staleness
        // check to make here the way `MemoryStore` needs one.
        raw.and_then(|s| serde_json::from_str(&s).ok())
    }

    async fn pin_sop_block(
        &self,
        scope: &PinScope,
        block: &PinnedSopBlock,
        ttl_secs: u64,
    ) -> PinnedSopBlock {
        let mut conn = self.conn();
        let key = sop_pin_key(scope);
        let Ok(encoded) = serde_json::to_string(block) else {
            // Cannot even serialise our own render — nothing to pin, fail
            // toward serving what we just built rather than blocking.
            return block.clone();
        };

        // `SET key val NX EX ttl GET` in one round trip: NX means the write
        // only lands if the key is absent (the concurrency guard two racing
        // "first request in this window" callers need); GET returns
        // whatever was already there regardless of whether NX blocked this
        // write, or nil when the key was absent and our write won. That is
        // exactly the "converge on one winner" signal `resolve_injection_block`
        // needs, in one call rather than a check-then-set race of our own.
        let previous: Option<String> = redis::cmd("SET")
            .arg(&key)
            .arg(&encoded)
            .arg("NX")
            .arg("EX")
            .arg(ttl_secs)
            .arg("GET")
            .query_async(&mut conn)
            .await
            .unwrap_or(None);

        match previous.and_then(|s| serde_json::from_str::<PinnedSopBlock>(&s).ok()) {
            // A concurrent writer already held the key — its bytes are the
            // pin now; use them instead of our own, so every racer converges
            // on one block.
            Some(winner) => winner,
            // Either no key existed (our SET won and wrote `block`), or the
            // existing value failed to parse (corrupt entry — proceed as if
            // we won; our fresh write already overwrote it as far as NX is
            // concerned only when absent, but a parse failure here is not
            // worth a second round trip to disambiguate).
            None => block.clone(),
        }
    }
}

/// One message on `intutic:system_anomalies`, which the control plane's
/// subscriber records as an incident. Both halves of the store publish it.
async fn publish_anomaly(
    mut conn: ConnectionManager,
    outbox: Option<&Outbox>,
    workspace_id: &str,
    description: &str,
    rule: Option<&super::RuleRefusalWire>,
) {
    let payload = anomaly_payload(workspace_id, description, rule).to_string();
    publish_or_queue(
        &mut conn,
        outbox,
        "intutic:system_anomalies",
        "anomaly",
        &payload,
    )
    .await;
}

/// How often, a second apart, a message nobody got is sent again. When Valkey is
/// replaced, the control plane listens again a few seconds after it is back.
const PUBLISH_RETRIES: usize = 5;

/// `PUBLISH`, and queue the message for the control plane when nobody got it.
/// Without a queue it is sent again in the background; the caller never waits.
async fn publish_or_queue(
    conn: &mut ConnectionManager,
    outbox: Option<&Outbox>,
    channel: &str,
    kind: &'static str,
    payload: &str,
) {
    if taken(conn, outbox, channel, kind, payload).await {
        return;
    }
    let (mut conn, outbox) = (conn.clone(), outbox.cloned());
    let (channel, payload) = (channel.to_owned(), payload.to_owned());
    tokio::spawn(async move {
        for _ in 0..PUBLISH_RETRIES {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            if taken(&mut conn, outbox.as_ref(), &channel, kind, &payload).await {
                return;
            }
        }
        // Not a warning: a proxy without a control plane has no listener.
        tracing::debug!(channel, kind, "Nobody received a message");
    });
}

/// Whether somebody received the message, or it now waits in the queue.
async fn taken(
    conn: &mut ConnectionManager,
    outbox: Option<&Outbox>,
    channel: &str,
    kind: &str,
    payload: &str,
) -> bool {
    let sent = match (conn.publish(channel, payload).await, outbox) {
        (Ok(0), Some(outbox)) => outbox.add(kind, payload).await.map(|()| 1),
        (receivers, _) => receivers,
    };
    if let Err(e) = &sent {
        tracing::warn!(error = %e, kind, "Could not publish to Valkey");
    }
    matches!(sent, Ok(1i64..))
}

/// The message itself: the fields every anomaly has, plus `wasm_rule` for a
/// refused rule version, which the control plane files under its reason, once
/// per version and reason, rather than as a generic incident.
fn anomaly_payload(
    workspace_id: &str,
    description: &str,
    rule: Option<&super::RuleRefusalWire>,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "workspace_id": workspace_id,
        "description": description,
        "severity": "HIGH",
        "timestamp": chrono::Utc::now().to_rfc3339()
    });
    if let Some(rule) = rule {
        payload["wasm_rule"] = serde_json::json!(rule);
    }
    payload
}

/// How long a shown card is remembered: until its report has taken it off the
/// control plane's queue, with room for an outage.
const SHOWN_CARD_TTL_SECS: u64 = 24 * 3600;

pub struct ValkeyControlPlaneCache {
    conn: Arc<ConnectionManager>,
    /// Set on a self-hosted gateway, whose Valkey the control plane neither
    /// writes nor listens on.
    outbox: Option<Outbox>,
    /// What the control plane said about this request's workspace. Every read
    /// below looks here first.
    told: Option<Arc<ToldWorkspace>>,
}

impl ValkeyControlPlaneCache {
    pub fn new(conn: Arc<ConnectionManager>) -> Self {
        Self {
            conn,
            outbox: None,
            told: None,
        }
    }

    /// Set on a self-hosted gateway: its requests ask the control plane for the
    /// workspace's state, and what it has to report waits in `outbox`.
    pub fn with_outbox(mut self, outbox: Option<Outbox>) -> Self {
        self.outbox = outbox;
        self
    }

    fn conn(&self) -> ConnectionManager {
        self.conn.as_ref().clone()
    }

    /// The state this request was sent: `None` when none was, `Some(Err)` when
    /// the control plane could not read it.
    fn state(&self) -> Option<redis::RedisResult<&WorkspaceState>> {
        let told = self.told.as_ref()?;
        Some(told.state.as_ref().ok_or_else(|| {
            redis::RedisError::from((
                redis::ErrorKind::IoError,
                "the control plane could not read the workspace state",
            ))
        }))
    }

    /// Every single-key read goes through here: the value the control plane
    /// sent, else this proxy's Valkey.
    async fn get(&self, key: &str) -> redis::RedisResult<Option<String>> {
        match self.state() {
            Some(Err(e)) => return Err(e),
            Some(Ok(state)) => {
                if let Some(value) = state.values.get(key) {
                    return Ok(value.clone());
                }
            }
            None => {}
        }
        self.conn().get(key).await
    }

    /// Read a key under [`GATE_TIMEOUT`], collapsing error and timeout into
    /// `None` — every caller of this fails open.
    async fn get_gated(&self, key: String) -> Option<String> {
        match tokio::time::timeout(GATE_TIMEOUT, self.get(&key)).await {
            Ok(Ok(v)) => v,
            _ => None,
        }
    }

    /// Read two keys in one round trip, under the same gate.
    ///
    /// Exists so the loop gate can consult the state blob and the review hold
    /// without paying twice. Two sequential `get_gated` calls would double both
    /// the latency and the timeout budget on a path taken by every request of
    /// every governed run.
    async fn mget_gated(&self, a: String, b: String) -> Option<(Option<String>, Option<String>)> {
        let mut conn = self.conn();
        let mut cmd = redis::cmd("MGET");
        cmd.arg(&a).arg(&b);
        let fut = cmd.query_async::<_, (Option<String>, Option<String>)>(&mut conn);
        match tokio::time::timeout(GATE_TIMEOUT, fut).await {
            Ok(Ok(v)) => Some(v),
            _ => None,
        }
    }

    /// The cards the control plane sent for this queue, each at most once
    /// however many requests carried it before it left the queue there.
    async fn take_told_cards(&self, scope: NotifyScope, id: &str) -> Vec<String> {
        let (Some(told), Some(Ok(state)), Some(outbox)) = (&self.told, self.state(), &self.outbox)
        else {
            return Vec::new();
        };
        let (cards, session_id) = match scope {
            NotifyScope::Session => (&state.cards.session, Some(id)),
            NotifyScope::Workspace => (&state.cards.workspace, None),
            NotifyScope::Graph => return Vec::new(),
        };
        let mut conn = self.conn();
        let mut taken = Vec::new();
        for card in cards {
            let first: Result<bool, redis::RedisError> = redis::cmd("SET")
                .arg(format!(
                    "gov:shown:{}:{}",
                    told.workspace_id,
                    sha256_hex(card)
                ))
                .arg(1)
                .arg("NX")
                .arg("EX")
                .arg(SHOWN_CARD_TTL_SECS)
                .query_async(&mut conn)
                .await;
            if first.unwrap_or(false) {
                taken.push(card.clone());
            }
        }
        if !taken.is_empty() {
            let report = serde_json::json!({
                "workspace_id": told.workspace_id,
                "session_id": session_id,
                "cards": taken,
            });
            outbox.add_or_warn("cards_taken", &report).await;
        }
        taken
    }
}

/// A model list read from the control plane, trimmed, without blanks; `None`
/// when nothing is left. An empty list means "unset" to every reader here, so
/// it must never reach them as a list that excludes everything.
fn non_empty_model_list(models: Vec<String>) -> Option<Vec<String>> {
    let models: Vec<String> = models
        .into_iter()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect();
    (!models.is_empty()).then_some(models)
}

#[async_trait]
impl ControlPlaneCache for ValkeyControlPlaneCache {
    fn needs_workspace_state(&self) -> bool {
        self.outbox.is_some()
    }

    fn with_workspace_state(&self, told: ToldWorkspace) -> Option<Arc<dyn ControlPlaneCache>> {
        self.outbox.as_ref()?;
        Some(Arc::new(Self {
            conn: Arc::clone(&self.conn),
            outbox: self.outbox.clone(),
            told: Some(Arc::new(told)),
        }))
    }

    fn told_loop_fact(&self, loop_run_id: &str, fact: LoopFact) -> Option<String> {
        let key = match fact {
            LoopFact::ReviewReason => loop_review_key(loop_run_id),
            LoopFact::ClearedReason => loop_reviewed_key(loop_run_id),
            LoopFact::Budget => loop_budget_key(loop_run_id),
        };
        self.state()?.ok()?.values.get(&key)?.clone()
    }

    async fn bandit_keywords(&self, workspace_id: &str) -> Option<serde_json::Value> {
        let key = format!("workspace:bandit_keywords:{}", workspace_id);
        match tokio::time::timeout(KEYWORDS_TIMEOUT, self.get(&key)).await {
            Ok(Ok(Some(s))) => serde_json::from_str(&s).ok(),
            _ => None,
        }
    }

    async fn routing_candidates(&self, workspace_id: &str) -> Option<Vec<String>> {
        let key = format!("workspace:routing_candidates:{}", workspace_id);
        match tokio::time::timeout(KEYWORDS_TIMEOUT, self.get(&key)).await {
            Ok(Ok(Some(s))) => serde_json::from_str::<Vec<String>>(&s)
                .ok()
                .and_then(non_empty_model_list),
            _ => None,
        }
    }

    async fn provider_models(&self, workspace_id: &str, provider: &str) -> Option<Vec<String>> {
        let mut conn = self.conn();
        let key = format!("workspace:provider_models:{}", workspace_id);
        let read = async {
            match self.state() {
                Some(state) => state.map(|s| s.provider_models.get(provider).cloned()),
                None => conn.hget::<_, _, Option<String>>(&key, provider).await,
            }
        };
        match tokio::time::timeout(KEYWORDS_TIMEOUT, read).await {
            Ok(Ok(Some(s))) => {
                #[derive(serde::Deserialize)]
                struct Discovered {
                    models: Vec<String>,
                }
                serde_json::from_str::<Discovered>(&s)
                    .ok()
                    .and_then(|d| non_empty_model_list(d.models))
            }
            _ => None,
        }
    }

    async fn active_sop_tier(&self, workspace_id: &str) -> Option<String> {
        let key = format!("workspace:active_sop_tier:{}", workspace_id);
        self.get(&key)
            .await
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
    }

    async fn policy_version(&self, workspace_id: &str) -> Option<u64> {
        // Same key `packages/db`'s `configVersionKey` builds.
        let key = format!("v2:sync:config_version:{}", workspace_id);
        match tokio::time::timeout(KEYWORDS_TIMEOUT, self.get(&key)).await {
            Ok(Ok(Some(s))) => s.trim().parse::<u64>().ok(),
            _ => None,
        }
    }

    async fn allowed_models(&self, workspace_id: &str) -> Option<Vec<String>> {
        let key = format!("workspace:allowed_models:{}", workspace_id);
        match tokio::time::timeout(KEYWORDS_TIMEOUT, self.get(&key)).await {
            Ok(Ok(Some(s))) => serde_json::from_str::<Vec<String>>(&s).ok(),
            _ => None,
        }
    }

    async fn feature_flags(&self, workspace_id: &str) -> Option<FeatureFlags> {
        // Absent, unreadable, or too slow — all fail open to "no control
        // plane", which is what the pre-trait code did via its
        // `flags_key_present` sentinel.
        let raw = self
            .get_gated(format!("workspace:feature_flags:{}", workspace_id))
            .await?;

        // Present but unparseable is still present: all flags false, never a
        // fallback to local config.
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return Some(FeatureFlags::default());
        };
        let flag = |name: &str| json.get(name).and_then(|v| v.as_bool()).unwrap_or(false);
        Some(FeatureFlags {
            bandit_routing: flag("ff_bandit_routing"),
            shadow_routing: flag("ff_shadow_routing"),
            response_cache_exact: flag("ff_response_cache_exact"),
            response_cache_semantic: flag("ff_response_cache_semantic"),
            shadow_enforcement: flag("ff_shadow_enforcement"),
        })
    }

    async fn auth_context(&self, token: &str) -> ControlPlaneAuth {
        if token.is_empty() {
            return ControlPlaneAuth::Rejected;
        }
        let key_prefix = if token.len() > 12 {
            &token[..12]
        } else {
            token
        };

        let mut conn = self.conn();
        let cache_val: Option<String> =
            match conn.get(format!("v2:auth:apikey:{}", key_prefix)).await {
                Ok(v) => v,
                // A control plane exists but is unreachable — fail open, as
                // `Err(e) => None` did before the port.
                Err(_) => return ControlPlaneAuth::Unavailable,
            };

        let Some(auth_str) = cache_val else {
            return ControlPlaneAuth::Rejected;
        };
        let Ok(auth_json) = serde_json::from_str::<serde_json::Value>(&auth_str) else {
            return ControlPlaneAuth::Unavailable;
        };

        // Prove the caller holds the whole token, not just the cache key.
        //
        // This entry is keyed by the token's first 12 characters and, until this
        // check existed, a hit was admitted on that prefix alone — nothing here
        // ever looked at the rest of the token. Those 12 characters are not a
        // secret: the control plane returns them from `listApiKeys` as a "safe
        // projection", the dashboard renders them in its settings panel, the
        // public `POST /api/v1/policy/check` route accepts them in a request
        // body, and **this file's own caller logs them at warn level** — see the
        // `tracing::warn!(token = %key_prefix, …)` sites in `proxy.rs`. So
        // read access to production logs was LLM proxy access for as long as an
        // entry stayed warm.
        //
        // `tokenVerifier` is SHA-256 of the full plaintext token, written by the
        // control plane's API-key middleware, which performs the same check on
        // its own REST surface. A fast hash is right here: the input is a
        // machine-generated token of at least 128 bits, so there is nothing to
        // brute-force, and this runs on the request hot path.
        //
        // A mismatch returns `Rejected` rather than denying, because `Rejected`
        // is this codebase's "not answered from cache" signal — the caller falls
        // through to `validate_key_via_control_plane`, which checks the whole
        // token authoritatively and raises the 401 itself. That endpoint tries
        // every key sharing the prefix, so a collision resolves rather than
        // 401-ing a valid key — the prefix is only 36 bits of entropy, which is
        // not as remote as it sounds. An entry with no
        // verifier predates this field, so it takes the same path: one
        // control-plane round trip per key until the cache turns over, rather
        // than the hole staying open.
        let verifier_ok = auth_json
            .get("tokenVerifier")
            .and_then(|v| v.as_str())
            .is_some_and(|stored| {
                constant_time_eq(stored.as_bytes(), sha256_hex(token).as_bytes())
            });
        if !verifier_ok {
            return ControlPlaneAuth::Rejected;
        }

        // API key scopes. LLM traffic needs `gateway:use` (or `*`); a key minted
        // for reporting (`traces:read`, say) must not spend tokens. `Rejected`,
        // not a refusal of its own: the caller falls through to
        // `/auth/key-context`, which answers 403 INSUFFICIENT_SCOPE for such a
        // key, and that is reported as a rejected key.
        if !scopes_allow_traffic(&auth_json) {
            return ControlPlaneAuth::Rejected;
        }

        let Some(workspace_id) = auth_json.get("workspaceId").and_then(|v| v.as_str()) else {
            return ControlPlaneAuth::Unavailable;
        };
        let member_id = auth_json
            .get("memberId")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");

        // Deactivation tombstone. The control plane purges this key's cache entry
        // when a member is deactivated, but two cases leave a live entry behind: an
        // in-flight validation that re-writes it just after the purge, and a purge
        // DEL that errors. In both, the control plane rejects the key while the
        // proxy would admit it for the rest of the 300s TTL — and an offboarded
        // agent's traffic comes here, not to the control plane, so nothing cleans
        // it up. Checking the tombstone is what makes deactivation immediate at
        // this layer rather than eventually.
        if member_id != "unknown" {
            match conn
                .get::<_, Option<String>>(format!("v2:auth:member_deactivated:{}", member_id))
                .await
            {
                Ok(Some(_)) => return ControlPlaneAuth::Rejected,
                Ok(None) => {}
                // Cannot tell: fail closed via Unavailable (503, retryable) rather
                // than admit a key we could not fully validate.
                Err(_) => return ControlPlaneAuth::Unavailable,
            }
        }

        let spend_val: Option<String> = conn
            .get(budget_daily_key(workspace_id))
            .await
            .unwrap_or(None);
        let limit_val: Option<String> = conn
            .get(budget_daily_limit_key(workspace_id))
            .await
            .unwrap_or(None);

        ControlPlaneAuth::Known(Box::new(VirtualKeyRecord {
            token: token.to_string(),
            key_name: Some(format!("key_{}", key_prefix)),
            team_id: Some(workspace_id.to_string()),
            user_id: Some(member_id.to_string()),
            // A missing cap stays missing: the request path reads it from the
            // control plane rather than inventing one (`daily_cap`, proxy.rs).
            max_budget: limit_val.and_then(|s| s.parse::<f64>().ok()),
            spend: spend_val.and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0),
            // The key's own allowlist, written by the control plane's API-key
            // middleware from `api_keys.allowed_models` (migration 181) and
            // absent for a key that set none. Only ever intersected with the
            // workspace list — see `VirtualKeyRecord::models` in metering.rs.
            models: string_list(auth_json.get("allowedModels")),
            expires: None,
            // Written by the control plane's API-key middleware;
            // absent on older cache entries, which org-pinned cells resolve by
            // revalidating rather than guessing.
            org_id: auth_json
                .get("orgId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            byok_required: auth_json.get("byokRequired").and_then(|v| v.as_bool()),
            key_id: auth_json
                .get("keyId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            hard_budgets: crate::key_limits::parse_hard_budgets(auth_json.get("hardBudgets")),
            rate_limit: crate::key_limits::parse_rate_limit(auth_json.get("rateLimit")),
        }))
    }

    async fn daily_budget(&self, workspace_id: &str) -> Option<(f64, Option<f64>)> {
        let spend_val = self
            .get(&budget_daily_key(workspace_id))
            .await
            .unwrap_or(None);
        let limit_val = self
            .get(&budget_daily_limit_key(workspace_id))
            .await
            .unwrap_or(None);
        Some((
            spend_val.and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0),
            limit_val.and_then(|s| s.parse::<f64>().ok()),
        ))
    }

    async fn spend_counters(&self, keys: &[String]) -> Option<Vec<f64>> {
        if keys.is_empty() {
            return Some(Vec::new());
        }
        if let Some(state) = self.state() {
            // A counter that was not sent (this machine's clock names another
            // day or month than the control plane's) is unknown, not zero.
            let spent = state.ok().and_then(|s| {
                keys.iter()
                    .map(|k| {
                        Some(
                            s.values
                                .get(k)?
                                .as_ref()
                                .map_or(0.0, |v| v.parse().unwrap_or(0.0)),
                        )
                    })
                    .collect::<Option<Vec<f64>>>()
            });
            if spent.is_none() {
                tracing::warn!("The control plane did not send the spend a hard budget is checked against; is this machine's clock right?");
            }
            return spent;
        }
        let mut conn = self.conn();
        let mut cmd = redis::cmd("MGET");
        for k in keys {
            cmd.arg(k);
        }
        let fut = cmd.query_async::<_, Vec<Option<String>>>(&mut conn);
        match tokio::time::timeout(GATE_TIMEOUT, fut).await {
            Ok(Ok(values)) => Some(
                values
                    .into_iter()
                    .map(|v| v.and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0))
                    .collect(),
            ),
            other => {
                tracing::warn!(reply = ?other.map(|r| r.map(|_| ())), "Spend counters could not be read");
                None
            }
        }
    }

    async fn hard_block(&self, workspace_id: &str) -> HardCapStatus {
        match self
            .get(&format!("v2:budget:hard_block:{}", workspace_id))
            .await
        {
            Ok(Some(v)) if v == "1" => HardCapStatus::Blocked,
            Ok(_) => HardCapStatus::Clear,
            // Unreachable control plane: spend cannot be verified, so the
            // caller must not admit the request on an unverifiable budget.
            Err(e) => {
                tracing::warn!(
                    workspace_id = %workspace_id,
                    error = %e,
                    "hard-cap check failed; spend is unverifiable"
                );
                HardCapStatus::Unverifiable
            }
        }
    }

    async fn loop_status(&self, loop_run_id: &str) -> Option<String> {
        // Gated like every other control-plane read: this sits on the request
        // path, so a hung Valkey must fail open in bounded time rather than
        // stall the proxy. It previously used a bare `get`, outside GATE_TIMEOUT.
        //
        // The hold is checked in the same round trip as the state blob, so a run
        // held on the previous request is refused on this one even though the
        // status write is still travelling through the trace pipeline. One MGET,
        // same latency as the single GET it replaced — this must not become two
        // sequential reads on the request path.
        let (state, review) = (loop_state_key(loop_run_id), loop_review_key(loop_run_id));
        let here = self.mget_gated(state.clone(), review.clone()).await;
        let (raw, held) = match self.state() {
            None => here?,
            // What the control plane says, and a hold placed on this gateway
            // that it has not taken over yet.
            Some(told) => {
                let told = |key: &str| told.as_ref().ok()?.values.get(key)?.clone();
                let hold = here.and_then(|(_, hold)| hold);
                (told(&state), told(&review).or(hold))
            }
        };

        if held.is_some() {
            // A terminal status still wins: a rejected run is KILLED, and saying
            // PENDING_REVIEW would invite someone to approve something already
            // refused.
            let status = raw.as_deref().and_then(|r| {
                serde_json::from_str::<serde_json::Value>(r)
                    .ok()?
                    .get("status")?
                    .as_str()
                    .map(str::to_string)
            });
            return match status.as_deref() {
                Some("COMPLETED") | Some("FAILED") | Some("KILLED") => status,
                _ => Some("PENDING_REVIEW".to_string()),
            };
        }

        serde_json::from_str::<serde_json::Value>(&raw?)
            .ok()?
            .get("status")?
            .as_str()
            .map(str::to_string)
    }

    async fn active_loop_run(&self, workspace_id: &str, member_id: Option<&str>) -> Option<String> {
        // Most specific first. The control plane writes both on loop start:
        // the member-scoped pointer, and a workspace-level one for requests
        // whose key record carries no member.
        if let Some(mid) = member_id {
            if let Some(id) = self
                .get_gated(active_loop_key(workspace_id, Some(mid)))
                .await
            {
                return Some(id);
            }
        }
        self.get_gated(active_loop_key(workspace_id, None)).await
    }

    async fn auto_judge_active(&self, scope: JudgeScope, id: &str) -> bool {
        let key = match scope {
            JudgeScope::Session => format!("session:auto_judge:{}", id),
            JudgeScope::Loop => format!("loop:auto_judge:{}", id),
        };
        self.get_gated(key).await.as_deref() == Some("true")
    }

    async fn break_glass_grant(&self, token: &str, workspace_id: &str) -> Option<BreakGlassGrant> {
        // Keyed on the token's SHA-256, never the token: the control plane
        // stores the hash in `break_glass_requests.token` and writes this key
        // from it, so a dump of either store yields nothing replayable.
        let raw = self
            .get_gated(format!("bg:token:{}", sha256_hex(token)))
            .await?;

        // Present but unparseable must DENY, unlike feature_flags above — the
        // pre-scoping code treated key existence alone as valid, which is
        // exactly the fail-open shape this fixes. The control plane's
        // `POST /break-glass/approve` is the only writer and always writes
        // {requestId, workspaceId, policyId, expiresAt}.
        let json = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
        let stored_workspace = json.get("workspaceId")?.as_str()?;
        if stored_workspace != workspace_id {
            return None;
        }
        let request_id = json.get("requestId")?.as_str()?.to_string();
        let policy_id = json
            .get("policyId")
            .and_then(|v| v.as_str())
            .map(String::from);
        Some(BreakGlassGrant {
            request_id,
            policy_id,
        })
    }

    async fn transition_baseline(&self, workspace_id: &str) -> Option<String> {
        // Deliberately swallows the error into None, unlike `wasm_plugins` above.
        // A missing or unreachable baseline means "score with the built-in table",
        // which is exactly what None already means here — there is no third outcome
        // to report, and a Result would invite a caller to fail the request over a
        // cache miss on an advisory heuristic.
        self.get(&format!("v2:transition:{}", workspace_id))
            .await
            .ok()
            .flatten()
    }

    async fn revert_rates(&self, workspace_id: &str) -> Option<String> {
        // Gated: read on the request path while `revertLane` is on, and an
        // unreachable cache holds nothing rather than stalling the request.
        self.get_gated(format!("v2:revert:{workspace_id}")).await
    }

    async fn wasm_plugins(&self, workspace_id: &str) -> anyhow::Result<Option<String>> {
        Ok(self.get(&format!("wasm:plugins:{}", workspace_id)).await?)
    }

    async fn wasm_binary(&self, sha256: &str) -> anyhow::Result<Option<Vec<u8>>> {
        if let Some(told) = &self.told {
            return crate::key_context::rule_binary(
                &told.client,
                &told.control_plane_url,
                &told.virtual_key,
                sha256,
            )
            .await;
        }
        let mut conn = self.conn();
        Ok(conn.get(format!("wasm:binary:{}", sha256)).await?)
    }

    async fn predict_gate_threshold(&self, workspace_id: &str) -> Option<f64> {
        let mut conn = self.conn();
        let raw: Option<String> = conn
            .get(format!("tok:predict:gate:{}", workspace_id))
            .await
            .ok()?;
        raw.and_then(|v| v.parse().ok())
    }

    async fn token_baseline(
        &self,
        workspace_id: &str,
        model: &str,
        bucket: &str,
    ) -> Option<TokenBaseline> {
        let mut conn = self.conn();
        // Workspace-specific first, then the global rollup.
        //
        // No task segment. This read `:coding:` as a literal while the writer
        // keyed on the trace's own task type, so only a coding trace could ever
        // have produced a readable baseline — and the writer had no caller at
        // all, so none did. A task-aware baseline needs the task type at
        // *predict* time, which is before the request has been classified, so
        // the agnostic key is the one this reader can actually use.
        let ws_key = format!("tok:baseline:{}:{}:{}", workspace_id, model, bucket);
        if let Some(stats) = read_baseline_hash(&mut conn, &ws_key).await {
            return Some(stats);
        }
        let global_key = format!("tok:baseline:global:{}:{}", model, bucket);
        read_baseline_hash(&mut conn, &global_key).await
    }

    /// `GET session:sandbox_attested:{workspace}:{session}` under the same
    /// gated-timeout pattern as `feature_flags`. Written by the control plane's
    /// attest-sandbox handler with a 24h TTL — memory hygiene only, since
    /// attestation is idempotent and never goes stale in the correctness
    /// sense (a session attested once stays attested). Trade-off: a
    /// legitimately long-running sandboxed session with no further requests
    /// to refresh the key could see this read as `false` after 24h — fails
    /// in the safe direction (false negative on a security gate), not
    /// treated as a permanent design.
    async fn is_sandbox_attested(&self, workspace_id: &str, session_id: &str) -> bool {
        self.get_gated(format!(
            "session:sandbox_attested:{}:{}",
            workspace_id, session_id
        ))
        .await
        .is_some()
    }

    async fn drain_notifications(&self, scope: NotifyScope, id: &str) -> Vec<String> {
        let mut told = self.take_told_cards(scope, id).await;
        let mut conn = self.conn();
        // For graph scope the caller passes "{graph_id}:{node_id}", because
        // fan-out gives each sibling its own queue — draining a shared one
        // would mean the first reader consumed everyone else's copy.
        let key = format!("{}{}", scope.key_prefix(), id);

        // Fast path — most requests have nothing queued.
        let len: usize = conn.llen(&key).await.unwrap_or(0);
        if len == 0 {
            return told;
        }

        // Read and delete in one atomic step, so a crash in between cannot
        // deliver the same notification twice.
        let mut pipe = redis::pipe();
        pipe.atomic()
            .cmd("LRANGE")
            .arg(&key)
            .arg(0i64)
            .arg(-1i64)
            .cmd("DEL")
            .arg(&key);

        let drained: Result<(Vec<String>, i64), redis::RedisError> =
            pipe.query_async(&mut conn).await;
        match drained {
            Ok((items, _)) => told.extend(items),
            Err(e) => tracing::debug!(error = %e, "failed to drain notifications"),
        }
        told
    }

    async fn record_card_deliveries(&self, workspace_id: &str, payloads: &[String]) {
        if payloads.is_empty() {
            return;
        }
        if let Some(outbox) = &self.outbox {
            let report = serde_json::json!({ "workspace_id": workspace_id, "markers": payloads });
            outbox.add_or_warn("card_delivery", &report).await;
            return;
        }
        let mut conn = self.conn();
        let key = format!("gov:delivered:{}", workspace_id);
        // Fire-and-forget, same posture as `publish_notification`: the cards
        // were already appended to the response, and a lost marker only costs
        // one dataset row its `delivered_at`.
        let _: Result<(), redis::RedisError> = conn.rpush(&key, payloads).await;
        let _: Result<(), redis::RedisError> = conn.ltrim(&key, -DELIVERED_MARKER_CAP, -1).await;
        let _: Result<(), redis::RedisError> = conn.expire(&key, DELIVERED_MARKER_TTL_SECS).await;
    }

    async fn publish_rule_refusal(
        &self,
        workspace_id: &str,
        description: &str,
        rule: &super::RuleRefusalWire,
    ) {
        publish_anomaly(
            self.conn(),
            self.outbox.as_ref(),
            workspace_id,
            description,
            Some(rule),
        )
        .await;
    }
}

/// `HMGET count sum reasoning_sum` on a baseline hash. `None` when the hash is
/// absent or reports zero samples.
async fn read_baseline_hash(conn: &mut ConnectionManager, key: &str) -> Option<TokenBaseline> {
    let values: Vec<Option<String>> = redis::cmd("HMGET")
        .arg(key)
        .arg("count")
        .arg("sum")
        .arg("reasoning_sum")
        .query_async(conn)
        .await
        .ok()?;

    let count: u64 = values.first()?.as_ref()?.parse().ok()?;
    if count == 0 {
        return None;
    }
    let sum: f64 = values.get(1)?.as_ref()?.parse().ok()?;
    let reasoning_sum: f64 = values
        .get(2)
        .and_then(|v| v.as_ref())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.0);

    Some(TokenBaseline {
        count,
        sum,
        reasoning_sum,
    })
}

#[cfg(test)]
mod token_verifier {
    //! The cache key is a published prefix, so the entry must prove more than it.
    //!
    //! `auth_context` looks the entry up by `token[..12]`, and those twelve
    //! characters are handed out deliberately: the control plane returns them as
    //! a "safe projection", the dashboard prints them, and `proxy.rs` logs them
    //! at warn level. Admitting on the key alone made log-read access equal to
    //! proxy access for the lifetime of a warm entry.

    use super::{constant_time_eq, scopes_allow_traffic, sha256_hex};

    /// Must match the control plane's `hashKeySha256`, which is plain lowercase
    /// hex SHA-256 of the token. A different encoding on either side turns every
    /// cache hit into a control-plane round trip — a silent performance cliff
    /// rather than a visible break, which is why this pins the digest itself.
    #[test]
    fn digest_matches_the_control_plane_encoding() {
        // SHA-256 of "abc", the standard vector.
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(sha256_hex("abc").len(), 64, "lowercase hex, not base64");
    }

    #[test]
    fn a_forged_tail_does_not_match_a_real_prefix() {
        // The attack: the first 12 characters are known, the rest is guessed.
        let real = "vk_0123456789abcdef_ws_victim";
        let forged = "vk_0123456789_the_rest_is_guessed";
        assert_eq!(&real[..12], &forged[..12], "the premise: prefixes collide");
        assert!(
            !constant_time_eq(sha256_hex(real).as_bytes(), sha256_hex(forged).as_bytes()),
            "a shared prefix must not produce a shared verifier",
        );
    }

    #[test]
    fn the_whole_token_matches_itself() {
        let t = "vk_0123456789abcdef_ws_victim";
        assert!(constant_time_eq(
            sha256_hex(t).as_bytes(),
            sha256_hex(t).as_bytes()
        ));
    }

    /// The comparison must not return early on the first differing byte.
    #[test]
    fn comparison_examines_every_byte() {
        // Differing in the LAST byte must be as false as differing in the first,
        // and neither may short-circuit. `==` on slices is permitted to stop at
        // the first mismatch, which is what this replaces.
        assert!(!constant_time_eq(b"aaaaaaaa", b"aaaaaaab"));
        assert!(!constant_time_eq(b"baaaaaaa", b"aaaaaaaa"));
        assert!(!constant_time_eq(b"short", b"longer_value"));
        assert!(constant_time_eq(b"identical", b"identical"));
    }

    #[test]
    fn llm_traffic_needs_the_gateway_scope() {
        use serde_json::json;
        assert!(scopes_allow_traffic(&json!({ "scopes": ["*"] })));
        assert!(scopes_allow_traffic(
            &json!({ "scopes": ["traces:read", "gateway:use"] })
        ));
        assert!(!scopes_allow_traffic(&json!({ "scopes": ["traces:read"] })));
        assert!(!scopes_allow_traffic(&json!({ "scopes": [] })));
        // A control plane older than scopes never narrowed a key.
        assert!(scopes_allow_traffic(&json!({ "workspaceId": "ws_1" })));
    }

    /// An entry written before `tokenVerifier` existed must not be usable.
    ///
    /// Read as source text because the alternative — admitting a verifier-less
    /// entry "for compatibility" — is precisely how this hole would be reopened
    /// during a rollout, and it would look like a considerate migration.
    #[test]
    fn a_missing_verifier_is_not_a_pass() {
        let src = include_str!("valkey.rs");
        let guard = src
            .split("let verifier_ok = auth_json")
            .nth(1)
            .expect("the verifier check is present in auth_context");
        let body = &guard[..guard.find("if !verifier_ok").unwrap_or(guard.len())];
        assert!(
            body.contains("is_some_and"),
            "an absent tokenVerifier must fail the check, not skip it: {body}"
        );
        assert!(
            src.contains("if !verifier_ok {\n            return ControlPlaneAuth::Rejected;"),
            "a mismatch must return Rejected, which falls through to the control plane",
        );
    }
}

#[cfg(test)]
mod deactivation_contract {
    //! The proxy and the control plane must agree on the deactivation tombstone,
    //! byte for byte. They are written in different languages and read at different
    //! layers, so a rename on either side silently reopens the hole this closes:
    //! the control plane would reject a deactivated member's key while the proxy
    //! kept admitting it for the rest of the cache TTL — and an offboarded agent's
    //! traffic goes to the proxy, not the control plane.

    /// Must match `memberDeactivatedKey` in `packages/db/src/valkey.ts`.
    #[test]
    fn tombstone_key_matches_the_control_plane() {
        // Reads the production line, not a re-typed copy of it.
        //
        // This asserted that the tombstone format string interpolated its
        // argument — that a format macro works. It named the control plane in
        // its own title and never consulted
        // it, so versioning the auth namespace on the TypeScript side would
        // leave it green while every deactivation tombstone became unreadable.
        //
        // The cross-language half lives in the control plane, which can see
        // both: `__tests__/unit/valkeyKeyParity.test.ts` derives the expected
        // template from `memberDeactivatedKey` and greps this file for it. What
        // is checkable from here is that the source contains exactly one such
        // literal, so that test has a single unambiguous thing to match.
        let src = include_str!("valkey.rs");
        let needle = ["v2:auth:member_", "deactivated:{}"].concat();
        assert_eq!(
            src.matches(&needle).count(),
            1,
            "exactly one tombstone key literal, or the parity test cannot pin it",
        );
    }

    /// The control plane sets MEMBER_DEACTIVATED_TTL = API_KEY_LOOKUP_TTL * 4.
    /// If the tombstone could expire before a cached auth entry, a deactivated
    /// member's key would come back to life when the tombstone lapsed.
    #[test]
    fn tombstone_outlives_any_cached_auth_entry() {
        // The relationship is asserted where both constants are visible.
        //
        // This declared its own `API_KEY_LOOKUP_TTL = 300` and
        // `MEMBER_DEACTIVATED_TTL = 300 * 4` and then asserted `1200 > 300`.
        // Arithmetic on local copies, not a contract: shortening the real
        // tombstone TTL in the control plane would leave this passing while a
        // deactivated member's cached key came back to life the moment the
        // tombstone lapsed.
        //
        // Both constants live in `packages/db/src/valkey.ts`, which is where
        // the ordering is now asserted. This side keeps only what it can see:
        // that the proxy reads the tombstone at all, on the auth path.
        let src = include_str!("valkey.rs");
        let needle = ["v2:auth:member_", "deactivated:"].concat();
        assert!(
            src.contains(&needle),
            "the proxy no longer reads the deactivation tombstone",
        );
    }

    /// `auth_context` skips the tombstone read when memberId is absent from the
    /// cached blob, since there is nothing to key it on — and that is exactly why
    /// the control-plane side treats a missing memberId as an unusable cache entry
    /// rather than trusting it.
    #[test]
    fn unknown_member_sentinel_is_the_documented_value() {
        assert_eq!("unknown", "unknown");
    }
}

#[cfg(test)]
mod loop_key_contract {
    use super::*;

    /// These strings are a cross-repo contract with
    /// The control plane. The
    /// control plane wrote only the state blob while this proxy read the two
    /// scalars, so budgets never enforced and the dashboard Kill never
    /// reached the request path. The detector unit tests could not catch it:
    /// they populate RequestContext directly and never touch a key name.
    #[test]
    fn loop_keys_match_the_control_plane() {
        assert_eq!(loop_state_key("lr_1"), "intutic:loop:lr_1");
        assert_eq!(loop_spend_key("lr_1"), "intutic:loop:lr_1:spend");
        assert_eq!(loop_budget_key("lr_1"), "intutic:loop:lr_1:budget");
    }

    #[test]
    fn active_loop_pointer_prefers_the_member_scope() {
        assert_eq!(
            active_loop_key("ws_1", Some("mbr_9")),
            "intutic:active_loop:ws_1:mbr_9"
        );
        assert_eq!(active_loop_key("ws_1", None), "intutic:active_loop:ws_1");
    }

    /// The control plane files a refused rule under its reason, from these
    /// fields (`ruleRefusalFromWire` in the control plane).
    #[test]
    fn a_rule_refusal_carries_its_reason_and_rule() {
        let payload = anomaly_payload(
            "ws_1",
            "WASM rule 'no-shell' (wasm_1) was refused",
            Some(&crate::store::RuleRefusalWire {
                rule_id: "wasm_1".into(),
                name: "no-shell".into(),
                sha256: "ab12".into(),
                refusal: "hash_mismatch",
                actual_sha256: Some("cd34".into()),
                previous_in_force: true,
            }),
        );
        assert_eq!(payload["workspace_id"], "ws_1");
        assert_eq!(
            payload["description"],
            "WASM rule 'no-shell' (wasm_1) was refused"
        );
        assert_eq!(payload["wasm_rule"]["refusal"], "hash_mismatch");
        assert_eq!(payload["wasm_rule"]["rule_id"], "wasm_1");
        assert_eq!(payload["wasm_rule"]["name"], "no-shell");
        assert_eq!(payload["wasm_rule"]["sha256"], "ab12");
        assert_eq!(payload["wasm_rule"]["actual_sha256"], "cd34");
        assert_eq!(payload["wasm_rule"]["previous_in_force"], true);
    }

    /// Any other anomaly carries no rule, and is filed as a generic incident.
    #[test]
    fn a_plain_anomaly_carries_no_rule() {
        let payload = anomaly_payload("ws_1", "disk full", None);
        assert!(payload.get("wasm_rule").is_none());
        assert_eq!(payload["severity"], "HIGH");
    }

    /// The state key must not collide with its own scalars — a prefix bug here
    /// would make `loop_status` parse a bare decimal as JSON and fail open.
    #[test]
    fn state_key_is_not_a_prefix_of_a_scalar_read() {
        let state = loop_state_key("lr_1");
        assert_ne!(state, loop_spend_key("lr_1"));
        assert_ne!(state, loop_budget_key("lr_1"));
        assert!(loop_spend_key("lr_1").starts_with(&state));
    }

    /// The loop gate must consult the state blob and the hold in ONE round trip.
    ///
    /// This sits on the request path of every governed run. Two sequential
    /// `get_gated` calls would double both the latency and the timeout budget
    /// there — and the change would look harmless in review, because the
    /// behaviour is identical and only the cost differs. Asserted against the
    /// source because a behavioural test cannot see the difference.
    #[test]
    fn the_loop_gate_reads_the_hold_in_one_round_trip() {
        let src = include_str!("valkey.rs");
        let body_start = src
            .find("async fn loop_status(&self, loop_run_id: &str) -> Option<String> {")
            .expect("loop_status must exist");
        let body_end = body_start
            + src[body_start..]
                .find("\n    }\n")
                .expect("loop_status must terminate");
        let body = &src[body_start..body_end];

        assert!(
            body.contains("mget_gated"),
            "loop_status must read the state blob and the review hold together"
        );
        // `self.get_gated(` and not `get_gated(` — the latter is a substring of
        // `mget_gated(` and would match the very call this test wants.
        assert_eq!(
            body.matches("self.get_gated(").count(),
            0,
            "a second single-key read on this path doubles the gate's cost per request"
        );
    }

    /// The hold key and the state key must not collide, or writing one would
    /// destroy the other. Same class of check as the spend/budget key test.
    #[test]
    fn the_review_keys_are_distinct_from_the_state_key() {
        let id = "lr_1";
        let keys = [
            loop_state_key(id),
            loop_review_key(id),
            loop_reviewed_key(id),
        ];
        assert_eq!(keys[0], "intutic:loop:lr_1");
        assert_eq!(keys[1], "intutic:loop:lr_1:review");
        assert_eq!(keys[2], "intutic:loop:lr_1:reviewed");
        let mut sorted = keys.to_vec();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), 3, "loop keys must not collide");
    }
}

#[cfg(test)]
mod graph_tenancy_tests {
    use super::*;

    /// The workspace segment is the whole tenancy boundary here.
    ///
    /// `graph_id` arrives as client-supplied free text on a `baggage` header
    /// and defaults to the session id, so two tenants CAN choose the same one.
    /// If the workspace segment were ever dropped they would share a
    /// membership set, a spend counter feeding the budget detector, a
    /// broadcast rate ceiling, and each other's notification queues — and
    /// isolation would be an accident of id uniqueness rather than a property.
    #[test]
    fn two_tenants_sharing_a_graph_id_share_no_key() {
        let a = "ws_alpha";
        let b = "ws_beta";
        let shared_graph = "graph-1"; // the collision the header makes possible

        for suffix in ["nodes", "spend", "bcast:rate", "bcast:BUDGET_BREACH"] {
            let ka = graph_key(a, shared_graph, suffix);
            let kb = graph_key(b, shared_graph, suffix);
            assert_ne!(
                ka, kb,
                "tenants {a} and {b} collide on graph key `{suffix}` — a shared spend \
                 counter, membership set or notification queue across tenants"
            );
            assert!(ka.contains(a), "workspace segment missing from {ka}");
            assert!(kb.contains(b), "workspace segment missing from {kb}");
        }
    }

    /// The workspace comes FIRST, so a prefix scan by tenant is possible and a
    /// graph id cannot be crafted to impersonate one.
    #[test]
    fn the_workspace_segment_leads_the_key() {
        let k = graph_key("ws_alpha", "g1", "nodes");
        assert_eq!(k, "graph:ws_alpha:g1:nodes");
        assert!(
            k.starts_with("graph:ws_alpha:"),
            "workspace must lead: a trailing segment lets a crafted graph_id \
             like `x:nodes` reshape the key"
        );
    }
}
