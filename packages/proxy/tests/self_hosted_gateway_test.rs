//! A self-hosted gateway has a Valkey of its own, which the control plane
//! neither writes nor listens on. It enforces what the control plane sends with
//! the key check, and reports what nobody received on its Valkey.
//!
//! A runtime skip without `VALKEY_URL` (CI sets it), as in
//! `key_limits_valkey_test.rs`.
#![cfg(feature = "control-plane")]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use redis::AsyncCommands;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;
use wiremock::matchers::{method, path, path_regex};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

use intutic_proxy::credential::RequestCredential;
use intutic_proxy::reports::{Reporter, Turn};
use intutic_proxy::store::{
    told_state, ControlPlaneCache, HardCapStatus, LocalStore, NotifyScope, Outbox, ToldWorkspace,
    ValkeyControlPlaneCache, ValkeyStore,
};

const WRITE_RULE: &[u8] = include_bytes!("fixtures/rego/examples/deny_writes_outside_repo.wasm");

async fn valkey_conn() -> Option<Arc<redis::aio::ConnectionManager>> {
    let url = std::env::var("VALKEY_URL").ok()?;
    let client = redis::Client::open(url).ok()?;
    let mgr = redis::aio::ConnectionManager::new(client).await.ok()?;
    Some(Arc::new(mgr))
}

macro_rules! valkey_or_skip {
    () => {
        match valkey_conn().await {
            Some(conn) => conn,
            None => {
                eprintln!("note: VALKEY_URL not set or unreachable — test skipped");
                return;
            }
        }
    };
}

fn unique(tag: &str) -> String {
    format!(
        "{tag}_{}",
        nanoid::nanoid!(12, &nanoid::alphabet::SAFE[12..])
    )
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Assembled at run time per the repo's fixture rule.
fn virtual_key(ws: &str) -> String {
    format!("{}_{}_{ws}", "vk", &sha(ws.as_bytes())[..32])
}

fn state(values: Value) -> Value {
    json!({ "values": values, "providerModels": {}, "cards": { "session": [], "workspace": [] } })
}

// ── The cache, against a real Valkey ────────────────────────────────────────

fn gateway_cache(
    conn: &Arc<redis::aio::ConnectionManager>,
    outbox: &Outbox,
) -> ValkeyControlPlaneCache {
    ValkeyControlPlaneCache::new(Arc::clone(conn)).with_outbox(Some(outbox.clone()))
}

fn told(cache: &ValkeyControlPlaneCache, ws: &str, state: Value) -> Arc<dyn ControlPlaneCache> {
    cache
        .with_workspace_state(ToldWorkspace {
            workspace_id: ws.to_string(),
            state: told_state(&json!({ "workspaceState": state })).unwrap(),
            client: reqwest::Client::new(),
            control_plane_url: "http://127.0.0.1:9".to_string(),
            virtual_key: RequestCredential::classify(&virtual_key(ws))
                .virtual_key()
                .unwrap()
                .clone(),
        })
        .expect("a self-hosted gateway takes a state")
}

#[tokio::test]
async fn only_a_self_hosted_gateway_asks_for_and_takes_a_state() {
    let conn = valkey_or_skip!();
    let plain = ValkeyControlPlaneCache::new(Arc::clone(&conn));
    assert!(!plain.needs_workspace_state());
    let gateway = gateway_cache(&conn, &Outbox::new(Arc::clone(&conn), &unique("gw")));
    assert!(gateway.needs_workspace_state());
}

#[tokio::test]
async fn what_was_sent_wins_over_this_valkey_and_unreadable_is_not_unset() {
    let conn = valkey_or_skip!();
    let gateway = gateway_cache(&conn, &Outbox::new(Arc::clone(&conn), &unique("gw")));
    let ws = unique("ws");
    let mut c = conn.as_ref().clone();
    let list = format!("workspace:allowed_models:{ws}");
    let _: () = c.set_ex(&list, r#"["stale"]"#, 60).await.unwrap();
    let (block, spent) = (
        format!("v2:budget:hard_block:{ws}"),
        format!("v2:budget:{ws}:daily"),
    );

    let cache = told(
        &gateway,
        &ws,
        state(
            json!({ list.as_str(): r#"["gpt-4o"]"#, block.as_str(): "1", spent.as_str(): "3.5" }),
        ),
    );
    assert_eq!(
        cache.allowed_models(&ws).await,
        Some(vec!["gpt-4o".to_string()])
    );
    assert_eq!(cache.hard_block(&ws).await, HardCapStatus::Blocked);
    assert_eq!(
        cache.spend_counters(std::slice::from_ref(&spent)).await,
        Some(vec![3.5])
    );
    // A window the control plane did not name is unknown, not unspent.
    assert_eq!(
        cache
            .spend_counters(&[spent.clone(), format!("{spent}:other")])
            .await,
        None
    );

    // Taken off the list there: the copy here is not a second opinion.
    let cache = told(
        &gateway,
        &ws,
        state(json!({ list.as_str(): null, block.as_str(): null, spent.as_str(): null })),
    );
    assert_eq!(cache.allowed_models(&ws).await, None);
    assert_eq!(cache.hard_block(&ws).await, HardCapStatus::Clear);
    assert_eq!(
        cache.spend_counters(std::slice::from_ref(&spent)).await,
        Some(vec![0.0])
    );

    // The control plane could not read it: as a Valkey that is down.
    let cache = told(&gateway, &ws, Value::Null);
    assert_eq!(cache.hard_block(&ws).await, HardCapStatus::Unverifiable);
    assert_eq!(cache.spend_counters(&[spent]).await, None);
    assert!(cache.wasm_plugins(&ws).await.is_err());
}

#[tokio::test]
async fn a_hold_placed_here_stands_until_the_control_plane_has_taken_it_over() {
    let conn = valkey_or_skip!();
    let outbox = Outbox::new(Arc::clone(&conn), &unique("gw"));
    let gateway = gateway_cache(&conn, &outbox);
    let store = ValkeyStore::new(Arc::clone(&conn)).with_outbox(Some(outbox.clone()));
    let (ws, run) = (unique("ws"), unique("lr"));
    let key = format!("intutic:loop:{run}");
    let status = |s: &str| state(json!({ key.as_str(): json!({ "status": s }).to_string() }));

    store
        .request_loop_review(&run, "deploys to production")
        .await;
    store
        .request_loop_review(&run, "deploys to production")
        .await;
    let queued = outbox.read(None, 10).await.unwrap();
    assert_eq!(queued.len(), 1, "one hold is reported once: {queued:?}");
    assert_eq!(queued[0].kind, "loop_review");
    assert_eq!(
        serde_json::from_str::<Value>(&queued[0].payload).unwrap(),
        json!({ "loop_run_id": run, "reason": "deploys to production" })
    );

    let active = told(&gateway, &ws, status("ACTIVE"));
    assert_eq!(
        active.loop_status(&run).await.as_deref(),
        Some("PENDING_REVIEW")
    );
    let killed = told(&gateway, &ws, status("KILLED"));
    assert_eq!(killed.loop_status(&run).await.as_deref(), Some("KILLED"));

    // Handed over: from here on the status it is sent decides.
    outbox.hand_over_hold(&queued[0]).await.unwrap();
    assert_eq!(active.loop_status(&run).await.as_deref(), Some("ACTIVE"));
    let held = told(&gateway, &ws, status("PENDING_REVIEW"));
    assert_eq!(
        held.loop_status(&run).await.as_deref(),
        Some("PENDING_REVIEW")
    );

    // On a Valkey the control plane writes, the hold is its own to lift.
    let shared = unique("lr");
    let mut c = conn.as_ref().clone();
    let _: () = c
        .set_ex(format!("intutic:loop:{shared}"), "{}", 60)
        .await
        .unwrap();
    store.request_loop_review(&shared, "r").await;
    let hold = outbox.read(Some(&queued[0].id), 1).await.unwrap().remove(0);
    outbox.hand_over_hold(&hold).await.unwrap();
    assert_eq!(
        store.loop_review_reason(&shared).await.as_deref(),
        Some("r")
    );
    let _: () = c
        .del(format!("intutic:loop:{shared}:review"))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_card_is_shown_once_however_often_it_is_sent() {
    let conn = valkey_or_skip!();
    let outbox = Outbox::new(Arc::clone(&conn), &unique("gw"));
    let gateway = gateway_cache(&conn, &outbox);
    let (ws, sid) = (unique("ws"), unique("ses"));
    let sent =
        json!({ "values": {}, "cards": { "session": ["{\"n\":1}"], "workspace": ["{\"n\":2}"] } });
    let cache = told(&gateway, &ws, sent.clone());
    assert_eq!(
        cache.drain_notifications(NotifyScope::Session, &sid).await,
        ["{\"n\":1}"]
    );
    assert_eq!(
        cache.drain_notifications(NotifyScope::Workspace, &ws).await,
        ["{\"n\":2}"]
    );

    let again = told(&gateway, &ws, sent);
    assert!(again
        .drain_notifications(NotifyScope::Session, &sid)
        .await
        .is_empty());
    assert!(again
        .drain_notifications(NotifyScope::Workspace, &ws)
        .await
        .is_empty());

    let taken: Vec<Value> = outbox
        .read(None, 10)
        .await
        .unwrap()
        .iter()
        .map(|r| serde_json::from_str(&r.payload).unwrap())
        .collect();
    assert_eq!(
        taken,
        [
            json!({ "workspace_id": ws, "session_id": sid, "cards": ["{\"n\":1}"] }),
            json!({ "workspace_id": ws, "session_id": null, "cards": ["{\"n\":2}"] }),
        ]
    );
}

#[tokio::test]
async fn a_message_is_queued_only_when_nobody_received_it() {
    let conn = valkey_or_skip!();
    let outbox = Outbox::new(Arc::clone(&conn), &unique("gw"));
    let gateway = ValkeyStore::new(Arc::clone(&conn)).with_outbox(Some(outbox.clone()));
    // Without an outbox, publishing is what it was.
    ValkeyStore::new(Arc::clone(&conn))
        .publish_system_anomaly("ws_x", "d")
        .await;
    gateway
        .publish_system_anomaly("ws_x", "nobody listens")
        .await;
    assert_eq!(outbox.len().await.unwrap(), 1);
    assert_eq!(outbox.read(None, 1).await.unwrap()[0].kind, "anomaly");

    let client = redis::Client::open(std::env::var("VALKEY_URL").unwrap()).unwrap();
    let mut listener = client.get_async_pubsub().await.unwrap();
    listener
        .subscribe("intutic:system_anomalies")
        .await
        .unwrap();
    gateway
        .publish_system_anomaly("ws_x", "somebody listens")
        .await;
    assert_eq!(outbox.len().await.unwrap(), 1);
}

// ── The reporter ────────────────────────────────────────────────────────────

/// Settles every report but those whose payload names another outcome.
struct ControlPlane;

impl Respond for ControlPlane {
    fn respond(&self, request: &Request) -> ResponseTemplate {
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let reports = body["reports"].as_array().unwrap();
        if reports.iter().any(|r| r["kind"] == "from_the_future") {
            return ResponseTemplate::new(400)
                .set_body_json(json!({ "error": "Invalid reports payload", "issues": [] }));
        }
        let with = |fate: Option<&str>| -> Vec<&Value> {
            reports
                .iter()
                .filter(|r| r["payload"]["fate"].as_str() == fate)
                .map(|r| &r["id"])
                .collect()
        };
        let rejected: Vec<Value> = with(Some("reject"))
            .iter()
            .map(|id| json!({ "id": id, "reason": "not a workspace of this organisation" }))
            .collect();
        ResponseTemplate::new(200)
            .set_body_json(json!({ "settled": with(None), "rejected": rejected }))
    }
}

async fn queue(
    conn: &Arc<redis::aio::ConnectionManager>,
    gateway_id: &str,
    kind: &str,
    payload: Value,
) {
    let _: () = redis::cmd("XADD")
        .arg(format!("intutic:gateway:{gateway_id}:outbox"))
        .arg("*")
        .arg("kind")
        .arg(kind)
        .arg("payload")
        .arg(payload.to_string())
        .query_async(&mut conn.as_ref().clone())
        .await
        .unwrap();
}

#[tokio::test]
async fn a_report_leaves_the_queue_only_when_the_control_plane_is_done_with_it() {
    let conn = valkey_or_skip!();
    let cp = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path_regex("^/api/v1/gateways/[^/]+/reports$"))
        .respond_with(ControlPlane)
        .mount(&cp)
        .await;
    let gw = unique("gw");
    let outbox = Outbox::new(Arc::clone(&conn), &gw);
    let token = Arc::new(RwLock::new("first".to_string()));
    let reporter = || {
        Reporter::new(
            Arc::new(reqwest::Client::new()),
            &format!("{}/", cp.uri()),
            &gw,
            Arc::clone(&token),
            outbox.clone(),
        )
    };
    let mut a = reporter();
    assert_eq!(a.turn().await, Turn::Idle);

    queue(&conn, &gw, "trace", json!({ "n": 1 })).await;
    queue(&conn, &gw, "trace", json!({ "n": 2, "fate": "reject" })).await;
    queue(&conn, &gw, "trace", json!({ "n": 3, "fate": "retry" })).await;
    queue(&conn, &gw, "from_the_future", json!({ "n": 4 })).await;
    queue(&conn, &gw, "trace", json!({ "n": 5 })).await;

    // Another replica has the turn.
    let turn = outbox.lock().await.unwrap().expect("the lock is free");
    assert_eq!(a.turn().await, Turn::Idle);
    assert_eq!(outbox.len().await.unwrap(), 5);
    outbox.unlock(&turn).await;

    // One report it cannot read does not keep the rest, and one it could not
    // store stays without holding up what is behind it.
    for _ in 0..10 {
        a.turn().await;
    }
    let left = outbox.read(None, 10).await.unwrap();
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(left[0].payload.contains("retry"));

    // The heartbeat rotated the token: the next batch carries the new one.
    *token.write().await = "second".to_string();
    a.turn().await;
    let last = cp.received_requests().await.unwrap().pop().unwrap();
    assert_eq!(last.headers["authorization"], "Bearer second");
    assert_eq!(last.url.path(), format!("/api/v1/gateways/{gw}/reports"));
}

#[tokio::test]
async fn an_outage_loses_nothing() {
    let conn = valkey_or_skip!();
    let gw = unique("gw");
    let outbox = Outbox::new(Arc::clone(&conn), &gw);
    queue(&conn, &gw, "trace", json!({ "n": 1 })).await;
    let reporter = |url: &str| {
        Reporter::new(
            Arc::new(reqwest::Client::new()),
            url,
            &gw,
            Arc::new(RwLock::new("t".into())),
            outbox.clone(),
        )
    };
    assert!(matches!(
        reporter("http://127.0.0.1:9").turn().await,
        Turn::Failed(_)
    ));
    // What stands in front of the control plane is not the control plane.
    for status in [400, 401, 404, 429, 502] {
        let cp = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(status).set_body_string("Bad Request"))
            .mount(&cp)
            .await;
        assert!(
            matches!(reporter(&cp.uri()).turn().await, Turn::Failed(_)),
            "{status}"
        );
    }
    assert_eq!(outbox.len().await.unwrap(), 1);
}

// ── A request, end to end ───────────────────────────────────────────────────

/// `GET /api/v1/auth/key-context`, one answer per key.
#[derive(Clone, Default)]
struct Keys(Arc<Mutex<HashMap<String, Value>>>);

impl Keys {
    fn set(&self, ws: &str, body: Value) {
        let mut answer = json!({ "workspaceId": ws, "memberId": "mbr_1", "keyId": "key_1", "role": "DEVELOPER", "hardBudgets": [] });
        answer
            .as_object_mut()
            .unwrap()
            .extend(body.as_object().unwrap().clone());
        self.0
            .lock()
            .unwrap()
            .insert(format!("Bearer {}", virtual_key(ws)), answer);
    }
}

impl Respond for Keys {
    fn respond(&self, request: &Request) -> ResponseTemplate {
        let key = request
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        match self.0.lock().unwrap().get(key) {
            Some(body) => ResponseTemplate::new(200).set_body_json(body),
            None => ResponseTemplate::new(401),
        }
    }
}

async fn serve(
    cp: &str,
    store: Arc<dyn LocalStore>,
    control_plane: Arc<dyn ControlPlaneCache>,
) -> String {
    let config = serde_yaml::from_str(&format!(
        "model_list: []\nintutic_settings:\n  policy:\n    control_plane_url: {cp}\n"
    ))
    .expect("config parses");
    let state = intutic_proxy::proxy::AppState {
        config,
        wasm_registry: intutic_proxy::wasm::registry::PluginRegistry::new(None)
            .await
            .unwrap(),
        http_client: Arc::new(reqwest::Client::new()),
        reward_engine: Arc::new(intutic_proxy::routing::reward::RewardEngine::new()),
        store,
        control_plane,
        context_snapshot_rate: 0.0,
    };
    let app = intutic_proxy::router::build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.ok() });
    format!("http://{addr}/v1/chat/completions")
}

/// ONE test: upstream URLs and provider keys are process-global env.
#[tokio::test]
async fn a_request_through_a_self_hosted_gateway_obeys_the_workspace_and_is_reported() {
    let conn = valkey_or_skip!();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "chatcmpl-1", "object": "chat.completion", "model": "gpt-4o",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "Done."}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1000, "completion_tokens": 500, "total_tokens": 1500}
        })))
        .mount(&upstream)
        .await;
    let cp = MockServer::start().await;
    let keys = Keys::default();
    Mock::given(method("GET"))
        .and(path("/api/v1/auth/key-context"))
        .respond_with(keys.clone())
        .mount(&cp)
        .await;
    Mock::given(method("GET"))
        .and(path(format!(
            "/api/v1/wasm-rules/binaries/{}",
            sha(WRITE_RULE)
        )))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(WRITE_RULE))
        .mount(&cp)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v1/policy/check"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "action": "allow" })))
        .mount(&cp)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v1/judge/finalize"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "verdict": "PASS", "triggered": false, "personalTriggered": false,
            "correctionSummary": "Judged by the control plane.", "independent": true
        })))
        .mount(&cp)
        .await;
    std::env::set_var("OPENAI_UPSTREAM_URL", upstream.uri());
    std::env::set_var("OPENAI_API_KEY", ["test", "-operator-", "key"].concat());
    std::env::set_var("CONTROL_PLANE_URL", cp.uri());
    std::env::set_var("JUDGE_FINALIZE_DEADLINE_MS", "0");

    let outbox = Outbox::new(Arc::clone(&conn), &unique("gw"));
    let gateway = serve(
        &cp.uri(),
        Arc::new(ValkeyStore::new(Arc::clone(&conn)).with_outbox(Some(outbox.clone()))),
        Arc::new(gateway_cache(&conn, &outbox)),
    )
    .await;
    // The deployment's own proxy, whose Valkey the control plane writes.
    let plain = serve(
        &cp.uri(),
        Arc::new(ValkeyStore::new(Arc::clone(&conn))),
        Arc::new(ValkeyControlPlaneCache::new(Arc::clone(&conn))),
    )
    .await;

    let ask = |url: &str, ws: &str, headers: &[(&str, &str)], messages: Value| {
        let mut request = reqwest::Client::new()
            .post(url)
            .bearer_auth(virtual_key(ws))
            .header("x-workspace-id", ws)
            .json(&json!({ "model": "gpt-4o", "messages": messages }));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        async move {
            let response = request.send().await.expect("proxy reachable");
            (response.status().as_u16(), response.text().await.unwrap())
        }
    };
    let hello = || json!([{ "role": "user", "content": "hello" }]);
    let state_headers = |name: &str| {
        let name = name.to_string();
        let cp = &cp;
        async move {
            let requests = cp.received_requests().await.unwrap();
            requests
                .iter()
                .filter(|r| r.url.path() == "/api/v1/auth/key-context")
                .filter_map(|r| r.headers.get(name.as_str()))
                .map(|v| v.to_str().unwrap().to_string())
                .collect::<Vec<_>>()
        }
    };

    // The allow-list.
    let ws = unique("ws");
    let list = format!("workspace:allowed_models:{ws}");
    keys.set(
        &ws,
        json!({ "workspaceState": state(json!({ list.as_str(): r#"["claude-sonnet-4-5"]"# })) }),
    );
    let (status, body) = ask(&plain, &ws, &[], hello()).await;
    assert_eq!(
        status, 200,
        "a proxy with no outbox reads only its Valkey: {body}"
    );
    assert!(
        state_headers("x-intutic-workspace-state").await.is_empty(),
        "nor does it ask"
    );
    let (status, body) = ask(&gateway, &ws, &[], hello()).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(state_headers("x-intutic-workspace-state").await, ["1"]);
    // Changed in the dashboard: the next request has it.
    keys.set(
        &ws,
        json!({ "workspaceState": state(json!({ list.as_str(): r#"["gpt-4o"]"# })) }),
    );
    assert_eq!(ask(&gateway, &ws, &[], hello()).await.0, 200);

    // Its trace, which nothing on this Valkey received.
    let mut reported = Vec::new();
    for _ in 0..50 {
        reported = outbox.read(None, 100).await.unwrap();
        if reported
            .iter()
            .any(|r| r.kind == "trace" && r.payload.contains("\"allowed\""))
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let trace = reported
        .iter()
        .filter(|r| r.kind == "trace")
        .map(|r| serde_json::from_str::<Value>(&r.payload).unwrap())
        .find(|t| t["verdict"] == "allowed")
        .expect("the request's trace is queued");
    assert_eq!(trace["workspace_id"], ws.as_str());
    assert_eq!(trace["output_tokens"], 500);
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");

    // An older control plane sends no state: as before.
    let ws = unique("ws");
    keys.set(&ws, json!({}));
    assert_eq!(ask(&gateway, &ws, &[], hello()).await.0, 200);

    // Hard budgets: over, unspent, and unreadable, which refuses.
    let ws = unique("ws");
    let spent = format!("v2:budget:{ws}:daily");
    let budget = |state: Value| json!({ "hardBudgets": [{ "scope": "workspace", "period": "day", "limitUsd": 10 }], "workspaceState": state });
    keys.set(&ws, budget(state(json!({ spent.as_str(): "10.5" }))));
    let (status, body) = ask(&gateway, &ws, &[], hello()).await;
    assert_eq!(status, 429, "{body}");
    keys.set(&ws, budget(state(json!({ spent.as_str(): null }))));
    assert_eq!(ask(&gateway, &ws, &[], hello()).await.0, 200);
    keys.set(&ws, budget(Value::Null));
    let (status, body) = ask(&gateway, &ws, &[], hello()).await;
    assert_eq!(status, 503, "{body}");

    // A run held for review, with the reason a person will read.
    let (ws, run) = (unique("ws"), unique("lr"));
    let (key, review) = (
        format!("intutic:loop:{run}"),
        format!("intutic:loop:{run}:review"),
    );
    keys.set(&ws, json!({ "workspaceState": state(json!({
        key.as_str(): json!({ "status": "PENDING_REVIEW" }).to_string(), review.as_str(): "deploys to production"
    })) }));
    let named = [
        ("x-loop-run-id", run.as_str()),
        ("x-session-id", "ses_named"),
        ("x-intutic-break-glass", "bg_token"),
    ];
    let (status, body) = ask(&gateway, &ws, &named, hello()).await;
    assert_eq!(status, 403, "{body}");
    assert!(
        body.contains("LOOP_RUN_PENDING_REVIEW") && body.contains("deploys to production"),
        "{body}"
    );
    assert_eq!(state_headers("x-intutic-loop-run-id").await, [run.as_str()]);
    assert_eq!(
        state_headers("x-intutic-session-id").await.last().unwrap(),
        "ses_named"
    );
    assert_eq!(
        state_headers("x-intutic-break-glass-sha256").await,
        [sha(b"bg_token")],
        "the token itself stays here"
    );

    // A rule published in the dashboard, its binary fetched by hash.
    let ws = unique("ws");
    let plugins = format!("wasm:plugins:{ws}");
    let rule = json!([{ "ruleId": "wasm_writes", "name": "wasm_writes", "sha256": sha(WRITE_RULE), "priority": 10, "mode": "ENFORCE" }]);
    let history = |path: &str| {
        json!([
            { "role": "user", "content": "clean up" },
            { "role": "assistant", "content": null, "tool_calls": [{ "id": "call_1", "type": "function",
                "function": { "name": "Write", "arguments": json!({ "file_path": path, "content": "" }).to_string() } }] },
            { "role": "tool", "tool_call_id": "call_1", "content": "ok" }
        ])
    };
    let outside = || history("/workspace/other/notes.txt");
    // A workspace without the rule: nothing built in refuses this. (Not the same
    // one before and after: a proxy reads a workspace's rules every 5 s.)
    let plain = unique("ws");
    keys.set(&plain, json!({ "workspaceState": state(json!({})) }));
    let (status, body) = ask(&gateway, &plain, &[("x-session-id", "ses_0")], outside()).await;
    assert_eq!(status, 200, "without the rule: {body}");
    keys.set(
        &ws,
        json!({ "workspaceState": state(json!({ plugins.as_str(): rule.to_string() })) }),
    );
    let (status, body) = ask(&gateway, &ws, &[("x-session-id", "ses_a")], outside()).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(
        ask(
            &gateway,
            &ws,
            &[("x-session-id", "ses_b")],
            history("/workspace/app/notes.txt")
        )
        .await
        .0,
        200
    );

    // Auto-judging, switched on for the session with a slash command.
    let ws = unique("ws");
    let judge = format!("session:auto_judge:{ws}:ses_judged");
    keys.set(
        &ws,
        json!({ "workspaceState": state(json!({ judge.as_str(): "true" })) }),
    );
    let (status, body) = ask(&gateway, &ws, &[("x-session-id", "ses_judged")], hello()).await;
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("Judged by the control plane."), "{body}");
}
