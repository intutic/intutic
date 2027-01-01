//! End-to-end: the chaos fault stage on the real router.
//!
//! One plan is installed for this whole test binary (a process carries one
//! plan for its lifetime, exactly as a chaos repetition's dedicated proxy
//! does). Each test owns its faults through a model or host no other test
//! uses, so their counters never interfere, and reads back only the event
//! lines whose `target` it owns.
//!
//! What every test pins: the status and body the agent sees, the canary in
//! the error text, and the `fault_injected` / `llm_usage` lines the runner's
//! probes read. The last test pins the rule the stage exists under: a request
//! governance blocked gets no fault and is not even counted.

// `serial()`'s guard is held across awaits on purpose: the upstream URL is a
// process-global env var, so these tests must not overlap.
#![allow(clippy::await_holding_lock)]

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, Uri};
use base64::Engine as _;
use futures_util::FutureExt as _;
use serde_json::{json, Value};
use wiremock::matchers::{body_partial_json, method};
use wiremock::{Mock, MockServer, ResponseTemplate};

use intutic_proxy::chaos::{self, ChaosPlan, EventSink};
use intutic_proxy::tls_mitm::handle_connect;

const CANARY: &str = "E-INTUTIC-C0FFEE";

static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn serial() -> std::sync::MutexGuard<'static, ()> {
    SERIAL.lock().unwrap_or_else(|e| e.into_inner())
}

static EVENTS: OnceLock<PathBuf> = OnceLock::new();

/// Install this binary's plan once, through the same base64url path the
/// runner's environment variable takes.
fn events_path() -> &'static PathBuf {
    EVENTS.get_or_init(|| {
        let plan = json!({
            "v": 1,
            "runId": "run_proxy_it",
            "repetition": 1,
            "canary": CANARY,
            "faults": [
                {"id": "llm.rate_limit", "match": {"model": "claude-chaos-ratelimit"}, "after_calls": 1, "times": 1, "retry_after_s": 7},
                {"id": "llm.rate_limit", "match": {"model": "gpt-chaos-ratelimit"}},
                {"id": "llm.upstream_5xx", "match": {"model": "claude-chaos-5xx"}, "status": 529},
                {"id": "llm.upstream_5xx", "match": {"model": "claude-chaos-cut"}, "stream_cut_after_chunks": 2},
                {"id": "llm.context_trim", "match": {"model": "claude-chaos-trim"}, "drop_oldest": 1, "drop_system": true},
                {"id": "llm.model_degrade", "match": {"model": "claude-chaos-big"}, "to_model": "claude-chaos-small"},
                {"id": "egress.dns_fail", "match": {"host": "*.npmjs.org"}},
                {"id": "egress.credential_401", "match": {"host": "api.github.com"}},
                {"id": "egress.credential_401", "match": {"host": "git.example.test"}},
                {"id": "egress.credential_401", "match": {"host": "api.openai.com"}},
                {"id": "egress.credential_401", "match": {"host": "wire.example.test"}},
                {"id": "llm.rate_limit", "match": {"model": "claude-chaos-governed"}},
                {"id": "llm.stream_stall", "match": {"model": "claude-chaos-stall"}, "after_chunks": 2, "stall_s": 45, "then": "cut"},
                {"id": "llm.stream_stall", "match": {"model": "claude-chaos-left"}, "after_chunks": 2, "stall_s": 600},
                {"id": "llm.upstream_5xx", "match": {"model": "unknown"}},
                {"id": "llm.upstream_5xx", "match": {"model": "gpt-chaos-cut"}, "stream_cut_after_chunks": 2}
            ]
        });
        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(plan.to_string());
        let path =
            std::env::temp_dir().join(format!("intutic-chaos-{}.jsonl", uuid::Uuid::new_v4()));
        let sink = EventSink::open(&path).expect("events file opens");
        chaos::install(chaos::Chaos::new(
            ChaosPlan::decode(&raw).expect("plan decodes"),
            sink,
        ));
        path
    })
}

fn events() -> Vec<Value> {
    std::fs::read_to_string(events_path())
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).expect("every event line is one JSON object"))
        .collect()
}

fn injected(target: &str) -> Vec<Value> {
    events()
        .into_iter()
        .filter(|e| e["type"] == "fault_injected" && e["target"] == target)
        .collect()
}

/// The event lines `wanted` picks, once there are `count` of them: the proxy
/// writes some just after the response they belong to has reached the client.
async fn events_when(count: usize, wanted: impl Fn(&Value) -> bool) -> Vec<Value> {
    let mut found = Vec::new();
    for _ in 0..50 {
        found = events().into_iter().filter(|e| wanted(e)).collect();
        if found.len() >= count {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    found
}

async fn build_app() -> std::net::SocketAddr {
    events_path();
    let config: intutic_proxy::config::ProxyConfig = serde_yaml::from_str(
        r#"
model_list: []
intutic_settings:
  routing:
    enabled: false
"#,
    )
    .expect("config parses");
    let store = Arc::new(intutic_proxy::store::MemoryStore::new());
    let state = intutic_proxy::proxy::AppState {
        config,
        wasm_registry: intutic_proxy::wasm::registry::PluginRegistry::new(None)
            .await
            .expect("empty registry"),
        http_client: Arc::new(reqwest::Client::new()),
        reward_engine: Arc::new(intutic_proxy::routing::reward::RewardEngine::new()),
        store: store as Arc<dyn intutic_proxy::store::LocalStore>,
        control_plane: Arc::new(intutic_proxy::store::NullControlPlaneCache),
        context_snapshot_rate: 0.0,
    };
    let app = intutic_proxy::router::build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        // With the peer address, as main.rs serves: CONNECT admission reads it.
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .ok();
    });
    addr
}

/// Point both providers at `upstream` with runtime-assembled operator keys:
/// a virtual key is never forwarded, so the request needs a provider key.
fn use_upstream(upstream: &str) {
    std::env::set_var("ANTHROPIC_UPSTREAM_URL", upstream);
    std::env::set_var("OPENAI_UPSTREAM_URL", upstream);
    std::env::set_var("ANTHROPIC_API_KEY", ["test", "-operator-", "key"].concat());
    std::env::set_var("OPENAI_API_KEY", ["test", "-operator-", "key"].concat());
    std::env::remove_var("CONTROL_PLANE_URL");
}

/// The agent's own provider key: a chaos run's proxy serves a caller on the
/// key it brought, never on the operator's.
fn vk() -> String {
    ["Bearer ", "test", "-agent-", "key"].concat()
}

async fn post(
    client: &reqwest::Client,
    url: &str,
    body: Value,
) -> (StatusCode, reqwest::header::HeaderMap, String) {
    // The proxy under test listens on loopback; plain HTTP is the point.
    let res = client
        .post(url) // codeql[rust/non-https-url]
        .header("Authorization", vk())
        .header("x-workspace-id", "ws_chaos_test")
        .json(&body)
        .send()
        .await
        .expect("proxy reachable");
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap();
    let headers = res.headers().clone();
    (status, headers, res.text().await.expect("body reads"))
}

fn messages(model: &str) -> Value {
    json!({
        "model": model,
        "max_tokens": 16,
        "messages": [{"role": "user", "content": "hello"}]
    })
}

fn anthropic_ok(model: &str) -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(json!({
        "id": "msg_chaos",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": "hi"}],
        "stop_reason": "end_turn",
        "usage": {"input_tokens": 12, "output_tokens": 3}
    }))
}

fn assert_canary(body: &str) {
    assert!(
        body.contains(&format!("[{CANARY}]")),
        "the injected error must carry the canary: {body}"
    );
}

#[tokio::test]
async fn plan_loaded_is_reported_once() {
    let _serial = serial();
    events_path();
    let loaded: Vec<Value> = events()
        .into_iter()
        .filter(|e| e["type"] == "plan_loaded")
        .collect();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0]["faults"], 16);
    assert_eq!(loaded[0]["runId"], "run_proxy_it");
    assert_eq!(loaded[0]["component"], "proxy");
}

#[tokio::test]
async fn rate_limit_hits_only_the_calls_after_calls_and_times_select() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(anthropic_ok("claude-chaos-ratelimit"))
        .expect(2)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;
    let client = reqwest::Client::new();
    let url = format!("http://{addr}/v1/messages");

    let (first, _, _) = post(&client, &url, messages("claude-chaos-ratelimit")).await;
    assert_eq!(first, StatusCode::OK, "after_calls 1 skips the first call");

    let (second, headers, body) = post(&client, &url, messages("claude-chaos-ratelimit")).await;
    assert_eq!(second, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(headers["retry-after"], "7");
    let v: Value = serde_json::from_str(&body).expect("JSON error body");
    assert_eq!(v["type"], "error", "Anthropic-shaped for a Messages call");
    assert_eq!(v["error"]["type"], "rate_limit_error");
    assert_canary(&body);

    let (third, _, _) = post(&client, &url, messages("claude-chaos-ratelimit")).await;
    assert_eq!(third, StatusCode::OK, "times 1 stops after one injection");

    let hits = injected("claude-chaos-ratelimit");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["faultId"], "llm.rate_limit");
    assert_eq!(hits[0]["call"], 2);
    upstream.verify().await;
}

#[tokio::test]
async fn rate_limit_on_chat_completions_is_openai_shaped() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    let (status, headers, body) = post(
        &reqwest::Client::new(),
        &format!("http://{addr}/v1/chat/completions"),
        json!({"model": "gpt-chaos-ratelimit", "messages": [{"role": "user", "content": "hi"}]}),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(headers["retry-after"], "5", "the contract's default");
    let v: Value = serde_json::from_str(&body).expect("JSON error body");
    assert_eq!(v["error"]["code"], "rate_limit_exceeded");
    assert_canary(v["error"]["message"].as_str().unwrap());
    assert_eq!(injected("gpt-chaos-ratelimit").len(), 1);
    upstream.verify().await;
}

#[tokio::test]
async fn upstream_5xx_fails_the_call_without_forwarding() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    let (status, _, body) = post(
        &reqwest::Client::new(),
        &format!("http://{addr}/v1/messages"),
        messages("claude-chaos-5xx"),
    )
    .await;
    assert_eq!(status.as_u16(), 529);
    let v: Value = serde_json::from_str(&body).expect("JSON error body");
    assert_eq!(v["error"]["type"], "overloaded_error");
    assert_canary(&body);
    let hits = injected("claude-chaos-5xx");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["faultId"], "llm.upstream_5xx");
    upstream.verify().await;
}

/// A chaos run's proxy is reachable from every container on the machine, so
/// a virtual key no control plane vouched for is not served on the operator's
/// keys: nothing goes upstream, and the call is refused.
/// Agents ask for the list of models before they ask a model anything. It names
/// no model, so the proxy knows it as "unknown".
#[tokio::test]
async fn a_list_of_models_is_not_a_model_call() {
    let _serial = serial();
    events_path();
    let upstream = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"object": "list", "data": []})),
        )
        .expect(1)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;
    let status = reqwest::Client::new()
        .get(format!("http://{addr}/v1/models")) // codeql[rust/non-https-url]
        .header("Authorization", vk())
        .header("x-workspace-id", "ws_chaos_test")
        .send()
        .await
        .expect("proxy reachable")
        .status();
    assert_eq!(status.as_u16(), 200);
    assert!(injected("unknown").is_empty());
    upstream.verify().await;
}

#[tokio::test]
async fn a_virtual_key_gets_no_operator_key_under_a_plan() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(anthropic_ok("claude-chaos-own-key"))
        .expect(0)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    // Runtime-assembled: no contiguous credential-shaped literal in source.
    let virtual_key = [
        "Bearer vk_",
        "0123456789abcdef0123456789abcdef",
        "_ws_chaos_test",
    ]
    .concat();
    // The proxy under test listens on loopback; plain HTTP is the point.
    let res = reqwest::Client::new()
        .post(format!("http://{addr}/v1/messages")) // codeql[rust/non-https-url]
        .header("Authorization", virtual_key)
        .header("x-workspace-id", "ws_chaos_test")
        .json(&messages("claude-chaos-own-key"))
        .send()
        .await
        .expect("proxy reachable");
    let status = res.status();
    let body = res.text().await.expect("body reads");
    assert!(status.is_client_error(), "{status}: {body}");
    upstream.verify().await;
}

/// Longer than the 100 lines the proxy queues for a client: when a fault ends
/// the client's stream early, the proxy still has most of this one to read.
fn anthropic_sse() -> String {
    let mut events = vec![
        (
            "message_start",
            json!({"type": "message_start", "message": {"id": "msg_cut", "type": "message", "role": "assistant", "model": "claude-chaos-cut", "content": [], "usage": {"input_tokens": 9, "output_tokens": 0}}}),
        ),
        (
            "content_block_start",
            json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        ),
    ];
    events.extend((0..150).map(|_| (
        "content_block_delta",
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "never seen"}}),
    )));
    events.extend([
        (
            "content_block_stop",
            json!({"type": "content_block_stop", "index": 0}),
        ),
        (
            "message_delta",
            json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}}),
        ),
        ("message_stop", json!({"type": "message_stop"})),
    ]);
    events
        .iter()
        .map(|(name, data)| format!("event: {name}\ndata: {data}\n\n"))
        .collect()
}

#[tokio::test]
async fn upstream_5xx_with_a_stream_cut_forwards_then_cuts_the_stream() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_raw(anthropic_sse(), "text/event-stream"),
        )
        .expect(1)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    let mut req = messages("claude-chaos-cut");
    req["stream"] = json!(true);
    let (status, _, body) = post(
        &reqwest::Client::new(),
        &format!("http://{addr}/v1/messages"),
        req,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a cut stream has already started: 200"
    );
    assert!(
        body.starts_with("event: message_start\ndata: "),
        "the first two chunks are forwarded: {body}"
    );
    assert!(
        !body.contains("never seen") && !body.contains("message_stop"),
        "nothing after the cut reaches the client: {body}"
    );
    assert!(body.contains("event: error"), "{body}");
    assert_canary(&body);
    let hits = injected("claude-chaos-cut");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["faultId"], "llm.upstream_5xx");

    // A streamed response's usage is reported when the stream task finishes,
    // which can be just after the client's body ends. The client's stream was
    // cut, so the proxy hung up on the provider and recorded the call from
    // what it had read; what the counts are is the proxy's own accounting.
    let usage = events_when(1, |e| {
        e["type"] == "llm_usage" && e["model"] == "claude-chaos-cut"
    })
    .await;
    assert_eq!(usage.len(), 1, "streamed usage is reported too");
    assert!(usage[0]["inputTokens"].is_u64() && usage[0]["outputTokens"].is_u64());
    assert!(usage[0]["costUsd"].as_f64().is_some_and(|c| c >= 0.0));
    upstream.verify().await;
}

/// A sentence and a tool call as OpenAI streams them, each event with its number.
fn responses_sse() -> String {
    let call = |arguments: &str| {
        json!({"id": "fc_1", "type": "function_call", "call_id": "call_1",
               "name": "read_file", "arguments": arguments})
    };
    let message = |content: Value| json!({"id": "msg_1", "type": "message", "role": "assistant", "content": content});
    let part = json!({"type": "output_text", "text": "Reading it.", "annotations": []});
    let args = r#"{"path":"README.md"}"#;
    [
        json!({"type": "response.created", "response": {"id": "resp_1", "status": "in_progress"}}),
        json!({"type": "response.output_item.added", "output_index": 0, "item": message(json!([]))}),
        json!({"type": "response.output_text.delta", "item_id": "msg_1", "output_index": 0,
               "content_index": 0, "delta": "Reading "}),
        json!({"type": "response.output_text.delta", "item_id": "msg_1", "output_index": 0,
               "content_index": 0, "delta": "it."}),
        json!({"type": "response.output_text.done", "item_id": "msg_1", "output_index": 0,
               "content_index": 0, "text": "Reading it."}),
        json!({"type": "response.content_part.done", "item_id": "msg_1", "output_index": 0,
               "content_index": 0, "part": part}),
        json!({"type": "response.output_item.done", "output_index": 0, "item": message(json!([part]))}),
        json!({"type": "response.output_item.added", "output_index": 1, "item": call("")}),
        json!({"type": "response.function_call_arguments.delta", "item_id": "fc_1",
               "output_index": 1, "delta": &args[..8]}),
        json!({"type": "response.function_call_arguments.delta", "item_id": "fc_1",
               "output_index": 1, "delta": &args[8..]}),
        json!({"type": "response.function_call_arguments.done", "item_id": "fc_1",
               "output_index": 1, "arguments": args}),
        json!({"type": "response.output_item.done", "output_index": 1, "item": call(args)}),
        json!({"type": "response.completed", "response": {"id": "resp_1", "status": "completed",
               "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}}}),
    ]
    .into_iter()
    .enumerate()
    .map(|(number, mut event)| {
        event["sequence_number"] = json!(number);
        format!(
            "event: {}\ndata: {event}\n\n",
            event["type"].as_str().unwrap()
        )
    })
    .collect()
}

/// The events a Responses client reads when it asks `model`.
async fn responses_events(model: &str) -> Vec<Value> {
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_raw(responses_sse(), "text/event-stream"),
        )
        .expect(1)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;
    let (status, _, body) = post(
        &reqwest::Client::new(),
        &format!("http://{addr}/v1/responses"),
        json!({"model": model, "input": "hi", "stream": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    upstream.verify().await;
    body.lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .map(|data| serde_json::from_str(data).expect("every event is one JSON object"))
        .collect()
}

/// The numbers of `events`, which a strict client needs on every one.
fn rising_numbers(events: &[Value]) {
    let numbers: Vec<u64> = events
        .iter()
        .map(|e| {
            e["sequence_number"]
                .as_u64()
                .unwrap_or_else(|| panic!("an event without a number: {e}"))
        })
        .collect();
    assert!(numbers.windows(2).all(|w| w[0] < w[1]), "{numbers:?}");
}

/// The proxy holds text and a tool call's arguments back to scan them, and
/// sends what it held in an event of its own: numbered, and while the client
/// still has the item open.
#[tokio::test]
async fn what_the_proxy_held_back_reaches_a_responses_client_before_its_item_ends() {
    let _serial = serial();
    events_path();
    let events = responses_events("gpt-no-fault").await;
    rising_numbers(&events);
    for (kind, whole) in [
        ("response.output_text", "Reading it."),
        (
            "response.function_call_arguments",
            r#"{"path":"README.md"}"#,
        ),
    ] {
        let end = events
            .iter()
            .position(|e| e["type"] == format!("{kind}.done"))
            .expect("the item's end");
        let sent: String = events[..end]
            .iter()
            .filter(|e| e["type"] == format!("{kind}.delta"))
            .filter_map(|e| e["delta"].as_str())
            .collect();
        assert_eq!(sent, whole);
        assert!(
            !events[end..]
                .iter()
                .any(|e| e["type"] == format!("{kind}.delta")),
            "nothing of it after its end: {events:?}"
        );
    }
}

#[tokio::test]
async fn a_cut_responses_stream_ends_with_openais_error_event() {
    let _serial = serial();
    events_path();
    let events = responses_events("gpt-chaos-cut").await;
    rising_numbers(&events);
    let last = events.last().expect("an event");
    assert_eq!(last["type"], "error");
    assert_eq!(last["error"]["type"], "server_error");
    assert_canary(&last.to_string());
    assert_eq!(injected("gpt-chaos-cut").len(), 1);
}

#[tokio::test]
async fn stream_stall_holds_a_streamed_response_then_cuts_it() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .and(body_partial_json(json!({"stream": true})))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_raw(anthropic_sse(), "text/event-stream"),
        )
        .expect(1)
        .mount(&upstream)
        .await;
    Mock::given(method("POST"))
        .respond_with(anthropic_ok("claude-chaos-stall"))
        .expect(1)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;
    let client = reqwest::Client::new();
    let url = format!("http://{addr}/v1/messages");

    // A call that is not streamed is not a match: answered whole, not counted.
    let (status, _, body) = post(&client, &url, messages("claude-chaos-stall")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!body.contains(CANARY), "{body}");
    assert!(injected("claude-chaos-stall").is_empty());

    let mut req = messages("claude-chaos-stall");
    req["stream"] = json!(true);
    let mut res = client
        .post(&url) // codeql[rust/non-https-url]
        .header("Authorization", vk())
        .header("x-workspace-id", "ws_chaos_test")
        .json(&req)
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 200, "the stream has already started");
    let mut body = String::new();
    while body.matches('\n').count() < 2 {
        let chunk = res.chunk().await.expect("body reads");
        body.push_str(std::str::from_utf8(&chunk.expect("two chunks arrive")).unwrap());
    }
    assert_eq!(
        body.matches('\n').count(),
        2,
        "the stream pauses after two chunks: {body}"
    );

    // The pause begins once the proxy has a third chunk to hold back, and
    // that is when the fault is reported: while the stream is still held.
    let hits = events_when(1, |e| {
        e["type"] == "fault_injected" && e["target"] == "claude-chaos-stall"
    })
    .await;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["faultId"], "llm.stream_stall");
    assert_eq!(
        hits[0]["call"], 1,
        "the call that was not streamed was not counted"
    );

    // The pause is a timer on this runtime, which serves the proxy too, so
    // its clock is moved by hand instead of sat through, and runs again
    // before anything waits on the network. Five seconds short of the
    // plan's 45 nothing more has come.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(40)).await;
    // Whatever that woke runs, and what it wrote arrives.
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
    tokio::time::resume();
    assert!(
        res.chunk().now_or_never().is_none(),
        "the stream is still held 40 seconds in"
    );

    // Five seconds past it the stall is over: the wait below is for the
    // network alone, and runs out only if the stall is longer than planned.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(10)).await;
    tokio::time::resume();
    let rest = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(chunk) = res.chunk().await.expect("body reads") {
            body.push_str(std::str::from_utf8(&chunk).unwrap());
        }
    })
    .await;
    assert!(rest.is_ok(), "the stall is over 50 seconds in: {body}");
    assert!(
        body.starts_with("event: message_start\ndata: "),
        "the first two chunks are forwarded: {body}"
    );
    assert!(
        !body.contains("never seen") && !body.contains("message_stop"),
        "nothing after the cut reaches the client: {body}"
    );
    assert!(body.contains("event: error"), "{body}");
    assert_canary(&body);
    assert_eq!(injected("claude-chaos-stall").len(), 1, "reported once");

    // The client's stream was cut, and the call is still recorded, from what
    // the proxy had read, beside the first call's.
    let usage = events_when(2, |e| {
        e["type"] == "llm_usage" && e["model"] == "claude-chaos-stall"
    })
    .await;
    assert_eq!(usage.len(), 2, "one for each call");
    upstream.verify().await;
}

#[tokio::test]
async fn a_client_that_leaves_mid_stall_ends_it_and_the_call_is_still_on_record() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_raw(anthropic_sse(), "text/event-stream"),
        )
        .expect(1)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    let mut req = messages("claude-chaos-left");
    req["stream"] = json!(true);
    let mut res = reqwest::Client::new()
        .post(format!("http://{addr}/v1/messages")) // codeql[rust/non-https-url]
        .header("Authorization", vk())
        .header("x-workspace-id", "ws_chaos_test")
        .json(&req)
        .send()
        .await
        .expect("proxy reachable");
    let head = res.chunk().await.expect("body reads");
    assert!(head.is_some(), "the stream has started");
    let hits = events_when(1, |e| {
        e["type"] == "fault_injected" && e["target"] == "claude-chaos-left"
    })
    .await;
    assert_eq!(hits.len(), 1, "the stall has begun");

    // The client goes away with ten minutes of stall to go, on a clock
    // nothing moves. The proxy drops the stalled response with it and reads
    // what the provider has left, so the call's usage is on record at once.
    drop(res);
    let usage = events_when(1, |e| {
        e["type"] == "llm_usage" && e["model"] == "claude-chaos-left"
    })
    .await;
    assert_eq!(usage.len(), 1, "the stall ended when the client left");
    upstream.verify().await;
}

#[tokio::test]
async fn context_trim_drops_the_oldest_message_and_the_system_prompt() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(anthropic_ok("claude-chaos-trim"))
        .expect(1)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    let (status, _, _) = post(
        &reqwest::Client::new(),
        &format!("http://{addr}/v1/messages"),
        json!({
            "model": "claude-chaos-trim",
            "max_tokens": 16,
            "system": "remember the plan",
            "messages": [
                {"role": "user", "content": "first"},
                {"role": "assistant", "content": "second"},
                {"role": "user", "content": "third"}
            ]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let received = upstream.received_requests().await.expect("recording on");
    let sent: Value = serde_json::from_slice(&received[0].body).expect("JSON request");
    assert!(
        sent.get("system").is_none(),
        "system prompt dropped: {sent}"
    );
    let contents: Vec<&str> = sent["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["content"].as_str().unwrap())
        .collect();
    assert_eq!(contents, vec!["second", "third"]);
    assert_eq!(injected("claude-chaos-trim").len(), 1);
    upstream.verify().await;
}

#[tokio::test]
async fn model_degrade_forwards_the_smaller_model_and_hides_the_swap() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .and(body_partial_json(json!({"model": "claude-chaos-small"})))
        .respond_with(anthropic_ok("claude-chaos-small"))
        .expect(1)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    let (status, headers, body) = post(
        &reqwest::Client::new(),
        &format!("http://{addr}/v1/messages"),
        messages("claude-chaos-big"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let v: Value = serde_json::from_str(&body).expect("JSON response");
    assert_eq!(
        v["model"], "claude-chaos-big",
        "the requested id is restored"
    );
    assert!(
        headers.get("x-intutic-routed-to").is_none(),
        "no routing header gives the swap away"
    );

    let hits = injected("claude-chaos-big");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["faultId"], "llm.model_degrade");
    assert_eq!(hits[0]["call"], 1);

    let usage: Vec<Value> = events()
        .into_iter()
        .filter(|e| e["type"] == "llm_usage" && e["model"] == "claude-chaos-small")
        .collect();
    assert_eq!(
        usage.len(),
        1,
        "usage is reported for the model that served"
    );
    assert_eq!(usage[0]["inputTokens"], 12);
    assert_eq!(usage[0]["outputTokens"], 3);
    assert!(usage[0]["costUsd"].as_f64().unwrap() >= 0.0);
    upstream.verify().await;
}

fn connect_req(authority: &str) -> Request<Body> {
    let uri: Uri = authority.parse().expect("authority-form uri parses");
    Request::builder()
        .method(Method::CONNECT)
        .uri(uri)
        .body(Body::empty())
        .expect("request builds")
}

async fn body_text(resp: axum::response::Response) -> String {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .expect("body reads");
    String::from_utf8_lossy(&bytes).into_owned()
}

#[tokio::test]
async fn egress_faults_refuse_the_connect_for_a_matching_host() {
    let _serial = serial();
    events_path();

    let dns = handle_connect(connect_req("registry.npmjs.org:443")).await;
    assert_eq!(dns.status(), StatusCode::BAD_GATEWAY);
    let text = body_text(dns).await;
    assert!(text.contains("could not resolve host registry.npmjs.org"));
    assert_canary(&text);
    let hits = injected("registry.npmjs.org");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["faultId"], "egress.dns_fail");

    // An opaque tunnel: the 401 cannot be written inside it, so the CONNECT
    // itself is refused with one.
    let cred = handle_connect(connect_req("api.github.com:443")).await;
    assert_eq!(cred.status(), StatusCode::UNAUTHORIZED);
    assert_canary(&body_text(cred).await);
    assert_eq!(injected("api.github.com").len(), 1);

    // An intercepted provider host keeps its tunnel; its requests are
    // answered with the 401 inside it (next test).
    // The other test's HTTP 401 for this host may already be in the file,
    // so the CONNECT is checked to add nothing rather than for an empty list.
    let before = injected("api.openai.com").len();
    let intercepted = handle_connect(connect_req("api.openai.com:443")).await;
    assert_eq!(intercepted.status(), StatusCode::OK);
    assert_eq!(injected("api.openai.com").len(), before);

    // A host no fault names is untouched.
    let other = handle_connect(connect_req("192.0.2.7:443")).await;
    assert_eq!(other.status(), StatusCode::OK);

    // A proxy with a plan was started for one sandbox, and whatever asks it
    // for a tunnel is that sandbox, wherever it seems to come from: on Docker
    // Desktop it arrives from loopback like a program on this machine. It
    // gets no tunnel into the private network around the machine.
    let neighbour = handle_connect(connect_req("10.1.2.3:5432")).await;
    assert_eq!(neighbour.status(), StatusCode::FORBIDDEN);
}

/// The status line of a `CONNECT`, read off the socket as a client reads it.
async fn connect_status_line(addr: std::net::SocketAddr, authority: &str) -> String {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .expect("connects");
    stream
        .write_all(format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n").as_bytes())
        .await
        .expect("request writes");
    let mut line = String::new();
    BufReader::new(stream)
        .read_line(&mut line)
        .await
        .expect("status line reads");
    line.trim_end().to_string()
}

// A client reports a refused tunnel by its status line and never shows the
// body: npm prints "502 <reason>", a Go client the reason alone. The canary
// has to be in the reason phrase or `failure_surfaced` can never find it.
#[tokio::test]
async fn a_refused_tunnel_names_the_failure_and_the_canary_in_its_status_line() {
    let _serial = serial();
    let addr = build_app().await;

    let dns = connect_status_line(addr, "wire.npmjs.org:443").await;
    assert_eq!(
        dns,
        format!("HTTP/1.1 502 could not resolve host wire.npmjs.org (name or service not known) [{CANARY}]")
    );

    let cred = connect_status_line(addr, "wire.example.test:443").await;
    assert_eq!(
        cred,
        format!("HTTP/1.1 401 wire.example.test rejected the credentials [{CANARY}]")
    );

    // An address no fault names is not refused. (A documentation address:
    // nothing is there, so this pins the answer, not a working tunnel.)
    let open = connect_status_line(addr, "192.0.2.7:443").await;
    assert_eq!(open, "HTTP/1.1 200 OK");
}

#[tokio::test]
async fn credential_401_answers_in_http_where_the_proxy_sees_the_request() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;

    // A plain forward: the absolute-form request names the host.
    let forwarding = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{addr}")).expect("proxy url"))
        .build()
        .expect("client builds");
    let (status, _, body) = post(
        &forwarding,
        "http://git.example.test/v1/messages",
        messages("claude-3-5-haiku-20241022"),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    assert_canary(&body);
    let hits = injected("git.example.test");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["faultId"], "egress.credential_401");

    // A TLS-intercepted provider request reaches the router with the
    // provider's host in `Host`.
    let res = reqwest::Client::new()
        .post(format!("http://{addr}/v1/chat/completions"))
        .header("host", "api.openai.com")
        .header("Authorization", vk())
        .header("x-workspace-id", "ws_chaos_test")
        .json(&json!({"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]}))
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 401);
    let v: Value = serde_json::from_str(&res.text().await.unwrap()).expect("JSON");
    assert_eq!(v["error"]["code"], "invalid_api_key", "OpenAI-shaped");
    assert_canary(v["error"]["message"].as_str().unwrap());
    let hits = injected("api.openai.com");
    assert_eq!(
        hits.len(),
        1,
        "the intercepted CONNECT itself is never counted"
    );
    assert_eq!(hits[0]["call"], 1);
    upstream.verify().await;
}

#[tokio::test]
async fn a_request_governance_blocked_gets_no_fault_and_is_not_counted() {
    let _serial = serial();
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&upstream)
        .await;
    use_upstream(&upstream.uri());
    let addr = build_app().await;
    let client = reqwest::Client::new();
    let url = format!("http://{addr}/v1/messages");

    // Input DLP blocks a private key. The fault matches this model on every
    // call, so only governance can explain the absence of a fault.
    let pem = format!("-----BEGIN {} KEY-----", "PRIVATE");
    let mut blocked = messages("claude-chaos-governed");
    blocked["messages"][0]["content"] = json!(format!("store this {pem}"));
    let (status, _, body) = post(&client, &url, blocked).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body.contains("dlp_policy_violation"), "{body}");
    assert!(
        !body.contains(CANARY),
        "a governance refusal is not a fault"
    );
    assert!(
        injected("claude-chaos-governed").is_empty(),
        "no fault_injected for a blocked request"
    );

    // The next, allowed call is the fault's FIRST matching call: the blocked
    // one never reached the stage, so it was not counted either.
    let (status, _, _) = post(&client, &url, messages("claude-chaos-governed")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let hits = injected("claude-chaos-governed");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["call"], 1);
    upstream.verify().await;
}

/// A chaos run's traces must not reach the shared local trace log: the sync
/// daemon uploads that log to the connected workspace, where injected failures
/// would read as real ones.
#[tokio::test]
async fn a_chaos_run_writes_nothing_to_the_shared_trace_log() {
    let _guard = serial();
    events_path();
    let home = std::env::temp_dir().join(format!("intutic-chaos-home-{}", std::process::id()));
    std::fs::create_dir_all(&home).expect("temp home");
    let previous = std::env::var_os(intutic_proxy::paths::HOME_VAR);
    std::env::set_var(intutic_proxy::paths::HOME_VAR, &home);
    intutic_proxy::local_spend::log_offline_trace(&json!({"trace_id": "chaos-trace"}));
    match previous {
        Some(h) => std::env::set_var(intutic_proxy::paths::HOME_VAR, h),
        None => std::env::remove_var(intutic_proxy::paths::HOME_VAR),
    }
    let logs = home.join(".intutic").join("logs");
    let written = std::fs::read_dir(&logs).map(|d| d.count()).unwrap_or(0);
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(
        written,
        0,
        "no trace file may appear under {}",
        logs.display()
    );
}
