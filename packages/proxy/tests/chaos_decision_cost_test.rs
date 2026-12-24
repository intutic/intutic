//! A chaos run's cost ceiling counts a decision call too: the same tokens on
//! the same key as any other call the proxy forwards.
//!
//! Its own binary: a plan is installed once per process, and it changes which
//! keys every other test's calls are served on.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

use intutic_proxy::chaos::{self, ChaosPlan, EventSink};

const SYSTEMONE: &str = include_str!("fixtures/decision-traffic/systemone.json");

#[tokio::test]
async fn an_answered_decision_call_is_on_record_for_the_cost_ceiling() {
    let home = std::env::temp_dir().join(format!("chaos-dt-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).unwrap();
    std::env::set_var(intutic_proxy::paths::HOME_VAR, &home);
    for var in [
        "UPSTREAM_URL",
        "CONTROL_PLANE_URL",
        "OPENAI_API_KEY",
        "INTUTIC_SOPS_DIR",
    ] {
        std::env::remove_var(var);
    }
    let plan = json!({"v": 1, "runId": "run_proxy_dt", "repetition": 1, "canary": "E-INTUTIC-C0FFEE", "faults": []});
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(plan.to_string());
    let events = home.join("events.jsonl");
    chaos::install(chaos::Chaos::new(
        ChaosPlan::decode(&raw).expect("plan decodes"),
        EventSink::open(&events).expect("events file opens"),
    ));

    let so: Value = serde_json::from_str(SYSTEMONE).expect("fixture parses");
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/systemone"))
        .respond_with(ResponseTemplate::new(200).set_body_json(so["response"].clone()))
        .mount(&upstream)
        .await;
    let config: intutic_proxy::config::ProxyConfig = serde_yaml::from_str(&format!(
        "model_list: []\nintutic_settings:\n  routing:\n    enabled: false\n  decision_traffic:\n    \
         systemone_upstream: {u}\n    decisions_upstream: {u}\n",
        u = upstream.uri()
    ))
    .expect("config parses");
    let state = intutic_proxy::proxy::AppState {
        config,
        wasm_registry: intutic_proxy::wasm::registry::PluginRegistry::new(None)
            .await
            .expect("empty registry"),
        http_client: Arc::new(reqwest::Client::new()),
        reward_engine: Arc::new(intutic_proxy::routing::reward::RewardEngine::new()),
        store: Arc::new(intutic_proxy::store::MemoryStore::new()),
        control_plane: Arc::new(intutic_proxy::store::NullControlPlaneCache),
        context_snapshot_rate: 0.0,
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = intutic_proxy::router::build_router(state);
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .ok();
    });

    // The proxy under test listens on loopback; plain HTTP is the point.
    let res = reqwest::Client::new()
        .post(format!("http://{addr}/v1/systemone")) // codeql[rust/non-https-url]
        .header(
            "authorization",
            ["Bearer sk-", "caller-own-", "test"].concat(),
        )
        .json(&so["request"])
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 200);

    let usage = so["response"]["usage"].clone();
    let mut lines = Vec::new();
    for _ in 0..50 {
        lines = std::fs::read_to_string(&events)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|e| e["type"] == "llm_usage")
            .collect();
        if !lines.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(lines.len(), 1, "one usage line per call: {lines:?}");
    assert_eq!(lines[0]["model"], so["request"]["model"]);
    assert_eq!(lines[0]["inputTokens"], usage["input_tokens"]);
    assert_eq!(lines[0]["outputTokens"], usage["output_tokens"]);
}
