//! A model call that does not end as it should: the client goes away before
//! the answer has all arrived, or the provider's connection breaks under it.
//!
//! The provider has been paid for the prompt, and for what it wrote, whether
//! or not anyone read it. So the call has to leave what a completed call
//! leaves: a trace in the day's log, which is what spend is reported from.
//! When the client goes the proxy hangs up on the provider, as it always
//! has. Either way it records the call from what it knows: the provider's
//! own figures where it had read them, an estimate where it had not.
//!
//! Standalone (`INTUTIC_STANDALONE=1`, the operator key from the environment),
//! so it runs in the open-core build. `HOME` (where the log goes) and the
//! upstream are process env, so the tests take turns.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{oneshot, Notify};

static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const MODEL: &str = "claude-3-5-sonnet-20241022";
const INPUT_TOKENS: u64 = 2000;
/// What the provider reports once it has written the whole answer.
const OUTPUT_TOKENS: u64 = 303;

/// A temporary `HOME`, so the trace log is this binary's own.
fn home() -> &'static PathBuf {
    static HOME: OnceLock<PathBuf> = OnceLock::new();
    HOME.get_or_init(|| {
        let home = std::env::temp_dir().join(format!("client-gone-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var(intutic_proxy::paths::HOME_VAR, &home);
        std::env::set_var("ANTHROPIC_API_KEY", ["test", "-operator-", "key"].concat());
        std::env::remove_var("CONTROL_PLANE_URL");
        std::env::set_var("INTUTIC_STANDALONE", "1");
        std::env::set_var("INTUTIC_LOCAL_BUDGET_ENFORCE", "0");
        home
    })
}

/// A provider that sends `head`, waits to be released, sends `tail` and then
/// `end`, and says whether the proxy was still on the line after that.
struct Provider {
    asked: Arc<Notify>,
    release: Arc<Notify>,
    still_connected: oneshot::Receiver<bool>,
}

/// A socket the proxy takes for Anthropic.
async fn upstream() -> tokio::net::TcpListener {
    home();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    std::env::set_var(
        "ANTHROPIC_UPSTREAM_URL",
        format!("http://{}", listener.local_addr().unwrap()),
    );
    listener
}

/// A provider that sends `head` and then loses the connection.
async fn provider_that_breaks(head: String) {
    let listener = upstream().await;
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 64 * 1024];
        let _ = sock.read(&mut buf).await;
        let _ = sock.write_all(head.as_bytes()).await;
        // Time for the proxy to read `head` before the line drops.
        tokio::time::sleep(Duration::from_millis(200)).await;
    });
}

async fn provider(head: String, tail: String, end: String) -> Provider {
    let listener = upstream().await;
    let asked = Arc::new(Notify::new());
    let was_asked = Arc::clone(&asked);
    let release = Arc::new(Notify::new());
    let released = Arc::clone(&release);
    let (report, still_connected) = oneshot::channel();
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 64 * 1024];
        let _ = sock.read(&mut buf).await;
        was_asked.notify_one();
        let mut connected = sock.write_all(head.as_bytes()).await.is_ok();
        released.notified().await;
        connected &= sock.write_all(tail.as_bytes()).await.is_ok();
        // Time for a proxy that is going to hang up on `tail` to do so.
        tokio::time::sleep(Duration::from_millis(100)).await;
        connected &= sock.write_all(end.as_bytes()).await.is_ok();
        // A proxy that hung up reads as end-of-file or a reset. One that took
        // the whole answer keeps the connection and sends nothing more.
        while connected {
            match tokio::time::timeout(Duration::from_millis(300), sock.read(&mut buf)).await {
                Ok(Ok(n)) if n > 0 => continue,
                Ok(_) => connected = false,
                Err(_) => break,
            }
        }
        let _ = report.send(connected);
    });
    Provider {
        asked,
        release,
        still_connected,
    }
}

fn chunk(text: &str) -> String {
    format!("{:x}\r\n{}\r\n", text.len(), text)
}

fn sse(events: &[(&str, Value)]) -> String {
    events
        .iter()
        .map(|(name, data)| format!("event: {name}\ndata: {data}\n\n"))
        .collect()
}

fn delta(text: &str) -> (&'static str, Value) {
    (
        "content_block_delta",
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}),
    )
}

/// The start of a streamed answer: the prompt's token count and a few words.
fn stream_head() -> String {
    let mut events = vec![
        (
            "message_start",
            json!({"type": "message_start", "message": {"id": "msg_gone", "type": "message", "role": "assistant", "model": MODEL, "content": [], "usage": {"input_tokens": INPUT_TOKENS, "output_tokens": 1}}}),
        ),
        (
            "content_block_start",
            json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        ),
    ];
    events.extend((0..3).map(|_| delta("seen ")));
    format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n{}",
        chunk(&sse(&events))
    )
}

/// More of it: 900 lines, well past the 100 the proxy queues for a client.
fn stream_tail() -> String {
    let events: Vec<_> = (0..300).map(|_| delta("unseen ")).collect();
    chunk(&sse(&events))
}

/// The output token count and the end of the stream.
fn stream_end(output_tokens: u64) -> String {
    let events = [
        (
            "content_block_stop",
            json!({"type": "content_block_stop", "index": 0}),
        ),
        (
            "message_delta",
            json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": output_tokens}}),
        ),
        ("message_stop", json!({"type": "message_stop"})),
    ];
    format!("{}0\r\n\r\n", chunk(&sse(&events)))
}

/// A whole answer that is not streamed.
fn whole_answer() -> String {
    let body = json!({
        "id": "msg_gone", "type": "message", "role": "assistant", "model": MODEL,
        "content": [{"type": "text", "text": "unseen"}],
        "stop_reason": "end_turn",
        "usage": {"input_tokens": INPUT_TOKENS, "output_tokens": OUTPUT_TOKENS}
    })
    .to_string();
    format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    )
}

async fn proxy() -> std::net::SocketAddr {
    proxy_with("model_list: []\nintutic_settings:\n  routing:\n    enabled: false\n").await
}

async fn proxy_with(config: &str) -> std::net::SocketAddr {
    proxy_on(config, Arc::new(intutic_proxy::store::MemoryStore::new())).await
}

async fn proxy_on(
    config: &str,
    store: Arc<dyn intutic_proxy::store::LocalStore>,
) -> std::net::SocketAddr {
    let config: intutic_proxy::config::ProxyConfig =
        serde_yaml::from_str(config).expect("config parses");
    let state = intutic_proxy::proxy::AppState {
        config,
        wasm_registry: intutic_proxy::wasm::registry::PluginRegistry::new(None)
            .await
            .expect("empty registry"),
        http_client: Arc::new(reqwest::Client::new()),
        reward_engine: Arc::new(intutic_proxy::routing::reward::RewardEngine::new()),
        store,
        control_plane: Arc::new(intutic_proxy::store::NullControlPlaneCache),
        context_snapshot_rate: 0.0,
    };
    let app = intutic_proxy::router::build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .ok();
    });
    addr
}

fn call(addr: std::net::SocketAddr, session: &str, stream: bool) -> reqwest::RequestBuilder {
    reqwest::Client::new()
        .post(format!("http://{addr}/v1/messages"))
        .header(
            "Authorization",
            ["Bearer vk_", "0123456789abcdef0123456789abcdef", "_ws_gone"].concat(),
        )
        .header("x-workspace-id", "ws_gone")
        .header("x-session-id", session)
        .json(&json!({
            "model": MODEL,
            "max_tokens": 1024,
            "stream": stream,
            "messages": [{"role": "user", "content": "Write something long."}]
        }))
}

/// Sends a call and hangs up once the provider has it, before any answer. A
/// fixed wait would hang up on a busy machine before the proxy had sent it.
async fn hang_up_once_asked(call: reqwest::RequestBuilder, asked: &Notify) {
    tokio::select! {
        answer = call.send() => panic!("nothing was to answer this call: {answer:?}"),
        _ = asked.notified() => {}
    }
}

fn traces_now(session: &str) -> Vec<Value> {
    std::fs::read_dir(home().join(".intutic").join("logs"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("traces-"))
        .flat_map(|e| {
            std::fs::read_to_string(e.path())
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .collect::<Vec<_>>()
        })
        .filter(|t| t["session_id"] == session)
        .collect()
}

/// The traces the log holds for `session`. The proxy writes one just after
/// the call ends, so this waits for the first (two seconds without one is
/// none) and then a little longer, for a second that should not come.
async fn traces_for(session: &str) -> Vec<Value> {
    for _ in 0..100 {
        if !traces_now(session).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    traces_now(session)
}

#[tokio::test]
async fn a_streamed_call_read_to_its_end_leaves_a_trace() {
    let _turn = SERIAL.lock().await;
    let provider = provider(stream_head(), stream_tail(), stream_end(OUTPUT_TOKENS)).await;
    let addr = proxy().await;
    provider.release.notify_one();

    let res = call(addr, "ses_read_to_end", true)
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 200);
    let body = res.text().await.expect("body reads");
    assert!(body.contains("message_stop"), "{body}");

    let traces = traces_for("ses_read_to_end").await;
    assert_eq!(traces.len(), 1, "one trace for the call");
    assert_eq!(traces[0]["raw_input_tokens"], INPUT_TOKENS);
    assert_eq!(traces[0]["output_tokens"], OUTPUT_TOKENS);
    assert!(traces[0]["actual_cost_usd"].as_f64().unwrap() > 0.0);
    assert!(provider.still_connected.await.unwrap());
}

#[tokio::test]
async fn a_streamed_call_whose_client_leaves_mid_stream_is_recorded_from_what_was_read() {
    let _turn = SERIAL.lock().await;
    let provider = provider(stream_head(), stream_tail(), stream_end(OUTPUT_TOKENS)).await;
    let addr = proxy().await;

    let mut res = call(addr, "ses_left_mid_stream", true)
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 200);
    let first = res.chunk().await.expect("body reads");
    assert!(first.is_some(), "the stream has started");

    // The client goes; the provider, which cannot know, writes on.
    drop(res);
    tokio::time::sleep(Duration::from_millis(200)).await;
    provider.release.notify_one();

    let traces = traces_for("ses_left_mid_stream").await;
    assert_eq!(
        traces.len(),
        1,
        "the provider was paid for this call, so it is on record"
    );
    let trace = &traces[0];
    assert_eq!(
        trace["raw_input_tokens"], INPUT_TOKENS,
        "the provider's own count, read from the stream's first event"
    );
    // The provider never got to report its output: estimated from the text
    // read, which is at least what the client saw ("seen seen seen ") and
    // more than the placeholder 1 the first event carries.
    let output = trace["output_tokens"].as_u64().unwrap();
    assert!((3..OUTPUT_TOKENS * 2).contains(&output), "{output}");
    // $3 a million input tokens for this model.
    let input_alone = INPUT_TOKENS as f64 * 3.0 / 1_000_000.0;
    assert!(
        trace["actual_cost_usd"].as_f64().unwrap() > input_alone,
        "priced on the input and on the estimated output: {trace}"
    );
    assert_eq!(trace["verdict"], "allowed");
    assert!(
        trace.get("quality_fault").is_none() && trace.get("response_integrity").is_none(),
        "a client leaving is not a truncated response: {trace}"
    );
    assert!(
        !provider.still_connected.await.unwrap(),
        "the proxy hangs up on the provider, so the provider stops writing"
    );
}

#[tokio::test]
async fn a_streamed_call_whose_client_leaves_as_it_ends_keeps_the_providers_count() {
    let _turn = SERIAL.lock().await;
    // Fewer tokens than the text read would be estimated at, so the two
    // counts cannot be mistaken for each other.
    let provider = provider(stream_head(), String::new(), stream_end(2)).await;
    let addr = proxy().await;

    let mut res = call(addr, "ses_left_at_the_end", true)
        .send()
        .await
        .expect("proxy reachable");
    let first = res.chunk().await.expect("body reads");
    assert!(first.is_some(), "the stream has started");

    // The client goes, and the provider's last write is the end of the
    // stream: the proxy has read the final count by the time it stops.
    drop(res);
    tokio::time::sleep(Duration::from_millis(200)).await;
    provider.release.notify_one();

    let traces = traces_for("ses_left_at_the_end").await;
    assert_eq!(traces.len(), 1);
    assert_eq!(traces[0]["raw_input_tokens"], INPUT_TOKENS);
    assert_eq!(
        traces[0]["output_tokens"], 2,
        "the provider's final count, not an estimate"
    );
}

#[tokio::test]
async fn a_call_answered_whole_leaves_one_trace() {
    let _turn = SERIAL.lock().await;
    let provider = provider(String::new(), whole_answer(), String::new()).await;
    let addr = proxy().await;
    provider.release.notify_one();

    let res = call(addr, "ses_answered_whole", false)
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 200);
    res.text().await.expect("body reads");

    let traces = traces_for("ses_answered_whole").await;
    assert_eq!(
        traces.len(),
        1,
        "one trace, and not a second, estimated one"
    );
    assert_eq!(traces[0]["raw_input_tokens"], INPUT_TOKENS);
    assert_eq!(traces[0]["output_tokens"], OUTPUT_TOKENS);
}

#[tokio::test]
async fn a_call_whose_client_leaves_before_the_answer_is_recorded_as_an_estimate() {
    let _turn = SERIAL.lock().await;
    let provider = provider(String::new(), whole_answer(), String::new()).await;
    let addr = proxy().await;

    hang_up_once_asked(call(addr, "ses_left_before_answer", false), &provider.asked).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    provider.release.notify_one();

    let traces = traces_for("ses_left_before_answer").await;
    assert_eq!(
        traces.len(),
        1,
        "the provider was sent this call, so it is on record"
    );
    let trace = &traces[0];
    // No usage was read: the request's size stands in for the input, and
    // nothing for the output.
    assert!(trace["raw_input_tokens"].as_u64().unwrap() > 0, "{trace}");
    assert_eq!(trace["output_tokens"], 0);
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");
    assert_eq!(trace["verdict"], "allowed");
    assert!(
        !provider.still_connected.await.unwrap(),
        "the upstream call is cancelled with the client's, as before"
    );
}

#[tokio::test]
async fn a_streamed_call_whose_provider_fails_mid_stream_is_recorded_with_a_cost() {
    let _turn = SERIAL.lock().await;
    // The stream opens, a few words arrive, and the body is cut with no
    // terminating chunk.
    provider_that_breaks(stream_head()).await;
    let addr = proxy().await;

    let res = call(addr, "ses_provider_broke", true)
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 200);
    let body = res.text().await.expect("the proxy ends the stream itself");
    assert!(
        body.contains("Upstream connection failed mid-response"),
        "{body}"
    );

    let traces = traces_for("ses_provider_broke").await;
    assert_eq!(
        traces.len(),
        1,
        "the provider had the prompt and was writing, so the call is on record"
    );
    let trace = &traces[0];
    assert_eq!(trace["verdict"], "upstream_error");
    assert_eq!(trace["raw_input_tokens"], INPUT_TOKENS);
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");
}

#[tokio::test]
async fn a_call_whose_provider_fails_as_its_answer_is_read_is_recorded_with_a_cost() {
    let _turn = SERIAL.lock().await;
    // Not streamed: the provider has written the whole answer by the time it
    // sends a status line. The body stops short of its declared length.
    provider_that_breaks(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 4096\r\n\r\n{\"id\": \"msg_gone\""
            .to_string(),
    )
    .await;
    let addr = proxy().await;

    let res = call(addr, "ses_answer_broke", false)
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 502);

    let traces = traces_for("ses_answer_broke").await;
    assert_eq!(
        traces.len(),
        1,
        "the provider had the prompt and answered it, so the call is on record"
    );
    let trace = &traces[0];
    assert_eq!(trace["verdict"], "upstream_error");
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");
}

/// A proxy whose System One calls go to a model that sends `reply` and then
/// hangs on, saying nothing more, until the proxy lets go.
async fn decision_proxy(reply: &'static str) -> (std::net::SocketAddr, Arc<Notify>) {
    home();
    let asked = Arc::new(Notify::new());
    let was_asked = Arc::clone(&asked);
    let model = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let model_addr = model.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut sock, _) = model.accept().await.unwrap();
        let mut buf = vec![0u8; 64 * 1024];
        let _ = sock.read(&mut buf).await;
        was_asked.notify_one();
        let _ = sock.write_all(reply.as_bytes()).await;
        if !reply.is_empty() {
            // Time for the proxy to read the reply before the line drops.
            tokio::time::sleep(Duration::from_millis(200)).await;
            return;
        }
        let _ = sock.read(&mut buf).await;
    });
    let addr = proxy_with(&format!(
        "model_list: []\nintutic_settings:\n  routing:\n    enabled: false\n  \
         decision_traffic:\n    systemone_upstream: http://{model_addr}\n"
    ))
    .await;
    (addr, asked)
}

fn decision_call(addr: std::net::SocketAddr, session: &str) -> reqwest::RequestBuilder {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/decision-traffic/systemone.json")).unwrap();
    reqwest::Client::new()
        .post(format!("http://{addr}/v1/systemone"))
        .header(
            "authorization",
            format!("Bearer {}", ["sk-", "caller-own-", "test"].concat()),
        )
        .header("x-session-id", session)
        .json(&fixture["request"])
}

fn decision_records(trace_id: &Value) -> Vec<Value> {
    std::fs::read_dir(home().join(".intutic").join("logs"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("decision-traffic-")
        })
        .flat_map(|e| {
            std::fs::read_to_string(e.path())
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .collect::<Vec<_>>()
        })
        .filter(|r| &r["traceId"] == trace_id)
        .collect()
}

#[tokio::test]
async fn a_decision_call_whose_client_leaves_before_the_answer_is_recorded_as_an_estimate() {
    let _turn = SERIAL.lock().await;
    let (addr, asked) = decision_proxy("").await;

    hang_up_once_asked(decision_call(addr, "ses_decision_left"), &asked).await;

    let traces = traces_for("ses_decision_left").await;
    assert_eq!(
        traces.len(),
        1,
        "the model was sent the state, so the call is on record"
    );
    let trace = &traces[0];
    assert_eq!(trace["task_type"], "decision");
    assert_eq!(trace["verdict"], "allowed");
    // The pre-call estimate: the body's size as input, no output.
    assert!(trace["raw_input_tokens"].as_u64().unwrap() > 0, "{trace}");
    assert_eq!(trace["output_tokens"], 0);
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");
    // Its decision-traffic line too. No status reached the app.
    let records = decision_records(&trace["trace_id"]);
    assert_eq!(records.len(), 1, "one decision-traffic line for the call");
    assert_eq!(records[0]["status"], 0);
}

#[tokio::test]
async fn a_decision_call_whose_reply_breaks_is_recorded_as_an_estimate() {
    let _turn = SERIAL.lock().await;
    // The reply stops short of its declared length.
    let (addr, _) = decision_proxy(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 4096\r\n\r\n{\"model\": ",
    )
    .await;

    let res = decision_call(addr, "ses_decision_broke")
        .send()
        .await
        .expect("proxy reachable");
    assert_eq!(res.status().as_u16(), 502);

    let traces = traces_for("ses_decision_broke").await;
    assert_eq!(
        traces.len(),
        1,
        "the model had the state and answered, so the call is on record"
    );
    let trace = &traces[0];
    assert_eq!(trace["verdict"], "upstream_error");
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");
    let records = decision_records(&trace["trace_id"]);
    assert_eq!(records.len(), 1, "one decision-traffic line for the call");
    assert_eq!(records[0]["status"], 502);
}

/// With a Valkey store, as on a gateway: the trace goes out on the control
/// plane's channel, and carries the call's cost. A runtime skip without
/// `VALKEY_URL`, as in `key_limits_valkey_test.rs`.
#[tokio::test]
async fn with_a_valkey_store_an_interrupted_call_publishes_its_cost() {
    use futures_util::StreamExt;

    let _turn = SERIAL.lock().await;
    let Some(client) = std::env::var("VALKEY_URL")
        .ok()
        .and_then(|url| redis::Client::open(url).ok())
    else {
        eprintln!("note: VALKEY_URL not set; skipped");
        return;
    };
    let (Ok(conn), Ok(mut pubsub)) = (
        redis::aio::ConnectionManager::new(client.clone()).await,
        client.get_async_pubsub().await,
    ) else {
        eprintln!("note: VALKEY_URL unreachable; skipped");
        return;
    };
    pubsub
        .psubscribe("intutic:traces:*")
        .await
        .expect("subscribed");
    let mut published = Box::pin(pubsub.on_message());
    async fn published_for(
        published: &mut (impl futures_util::Stream<Item = redis::Msg> + Unpin),
        session: &str,
    ) -> Result<Value, tokio::time::error::Elapsed> {
        let next = async {
            while let Some(msg) = published.next().await {
                let trace: Value = serde_json::from_str(&msg.get_payload::<String>().unwrap())
                    .expect("a trace is JSON");
                if trace["session_id"] == session {
                    return trace;
                }
            }
            panic!("the subscription ended");
        };
        tokio::time::timeout(Duration::from_secs(3), next).await
    }
    let config = "model_list: []\nintutic_settings:\n  routing:\n    enabled: false\n";
    let store = || {
        Arc::new(intutic_proxy::store::ValkeyStore::new(Arc::new(
            conn.clone(),
        ))) as Arc<dyn intutic_proxy::store::LocalStore>
    };

    // The provider breaks part-way through a streamed answer.
    provider_that_breaks(stream_head()).await;
    let addr = proxy_on(config, store()).await;
    let res = call(addr, "ses_valkey_broke", true)
        .send()
        .await
        .expect("proxy reachable");
    res.text().await.expect("the proxy ends the stream itself");
    let trace = published_for(&mut published, "ses_valkey_broke")
        .await
        .expect("a trace is published");
    assert_eq!(trace["verdict"], "upstream_error");
    assert_eq!(trace["raw_input_tokens"], INPUT_TOKENS);
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");

    // The client gives up before the answer.
    let provider = provider(String::new(), whole_answer(), String::new()).await;
    let addr = proxy_on(config, store()).await;
    hang_up_once_asked(call(addr, "ses_valkey_left", false), &provider.asked).await;
    let trace = published_for(&mut published, "ses_valkey_left")
        .await
        .expect("a trace is published");
    provider.release.notify_one();
    assert_eq!(trace["verdict"], "allowed");
    assert!(trace["actual_cost_usd"].as_f64().unwrap() > 0.0, "{trace}");
}
