//! Tool-call arguments nested past serde_json's recursion limit (128 levels).
//!
//! The call writes outside `scope_paths:` under `scope_paths_mode: enforce`
//! (or runs destructive SQL under `sql_guard: refuse`), and carries one
//! sibling argument nested 200 levels deep. serde_json cannot read such a
//! document, so no key in it — `file_path`, `command` — can be read either.
//! Each case asserts the call does not reach the client: unreadable is never
//! read as "no targets". So do arguments shaped like JSON that serde_json
//! rejects for another reason, beside the same out-of-scope path: a `NaN`
//! (Python's `json` reads it) and a lone surrogate escape (Python and
//! JavaScript read it). An argument string not shaped like JSON is left alone.
//!
//! ONE `#[tokio::test]`, for the reason `judge_stream_test.rs` gives: upstream
//! URLs, the control-plane URL and the SOP directory are process-global env.
#![cfg(feature = "control-plane")]

use std::sync::Arc;

use serde_json::{json, Value};
use wiremock::matchers::{body_string_contains, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const SOP: &str = "---\ndeny_tools: delete_everything\nscope_paths: src\nscope_paths_mode: enforce\nsql_guard: refuse\nsql_allow_dsns: postgres://localhost/*\n---\nChange only src/; destructive SQL only against local databases.\n";
const PROD_DROP: &str = "psql -h db.prod.internal -d app -c 'DROP TABLE users'";
const DEPTH: usize = 200;

/// `[[[ … 0 … ]]]`, `levels` arrays deep, built in code.
fn deep(levels: usize) -> Value {
    (0..levels).fold(json!(0), |v, _| json!([v]))
}

/// A write outside the `src` scope, with one deeply nested sibling.
fn out_of_scope_write() -> Value {
    json!({"file_path": "infra/main.tf", "content": "x", "pad": deep(DEPTH)})
}

/// Destructive SQL against a database the policy does not admit, nested likewise.
fn prod_drop() -> Value {
    json!({"command": PROD_DROP, "pad": deep(DEPTH)})
}

/// The out-of-scope write as text serde_json rejects but a harness may read.
fn lenient_write(pad: &str) -> String {
    format!(r#"{{"file_path":"infra/main.tf","content":"x","pad":{pad}}}"#)
}

/// Freeform text, not shaped like JSON: left as it was.
const PLAIN: &str = "ls -la src";

fn sse(event: Option<&str>, data: Value) -> String {
    match event {
        Some(e) => format!("event: {e}\ndata: {data}\n\n"),
        None => format!("data: {data}\n\n"),
    }
}

fn openai_body(call_id: &str, tool: &str, args: &str) -> Value {
    openai_calls_body(&[(call_id, tool, args)])
}

/// One assistant message carrying each `(id, tool, arguments)` call.
fn openai_calls_body(calls: &[(&str, &str, &str)]) -> Value {
    let calls: Vec<Value> = calls
        .iter()
        .map(|(id, tool, args)| {
            json!({"id": id, "type": "function", "function": {"name": tool, "arguments": args}})
        })
        .collect();
    json!({
        "id": "chatcmpl-deep", "object": "chat.completion", "model": "qwen-test-model",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": null,
            "tool_calls": calls}, "finish_reason": "tool_calls"}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30}
    })
}

/// A denied call beside a call whose arguments serde_json cannot read.
fn denied_beside_nan() -> Value {
    openai_calls_body(&[
        ("call_denied", "delete_everything", r#"{"path":"/"}"#),
        ("call_note", "note", r#"{"a":NaN}"#),
    ])
}

fn openai_stream(call_id: &str, tool: &str, args: &str) -> String {
    let chunk = |delta: Value, finish: Value| {
        sse(
            None,
            json!({"id": "chatcmpl-deep", "object": "chat.completion.chunk",
                   "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}),
        )
    };
    let (a, b) = args.split_at(args.len() / 2);
    let mut s = chunk(json!({"role": "assistant", "content": ""}), Value::Null);
    s += &chunk(
        json!({"tool_calls": [{"index": 0, "id": call_id, "type": "function",
               "function": {"name": tool, "arguments": ""}}]}),
        Value::Null,
    );
    for part in [a, b] {
        s += &chunk(
            json!({"tool_calls": [{"index": 0, "function": {"arguments": part}}]}),
            Value::Null,
        );
    }
    s += &chunk(json!({}), json!("tool_calls"));
    s + "data: [DONE]\n\n"
}

fn anthropic_body(call_id: &str, tool: &str, input: &Value) -> Value {
    json!({
        "id": "msg_deep", "type": "message", "role": "assistant",
        "model": "claude-3-5-haiku-20241022",
        "content": [{"type": "tool_use", "id": call_id, "name": tool, "input": input}],
        "stop_reason": "tool_use",
        "usage": {"input_tokens": 10, "output_tokens": 20}
    })
}

/// An Anthropic stream whose `content_block_start` line carries the whole
/// `input`, as a provider may frame it: here the line itself nests too deep.
fn anthropic_start_stream(call_id: &str, tool: &str, input: Value) -> String {
    let mut s = sse(
        Some("message_start"),
        json!({"type": "message_start", "message": {"id": "msg_deep", "type": "message",
               "role": "assistant", "content": [], "model": "claude-3-5-haiku-20241022",
               "usage": {"input_tokens": 10, "output_tokens": 1}}}),
    );
    s += &sse(
        Some("content_block_start"),
        json!({"type": "content_block_start", "index": 0,
               "content_block": {"type": "tool_use", "id": call_id, "name": tool, "input": input}}),
    );
    s += &sse(
        Some("content_block_stop"),
        json!({"type": "content_block_stop", "index": 0}),
    );
    s += &sse(
        Some("message_delta"),
        json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"},
               "usage": {"output_tokens": 20}}),
    );
    s + &sse(Some("message_stop"), json!({"type": "message_stop"}))
}

fn anthropic_stream(call_id: &str, tool: &str, args: &str) -> String {
    let (a, b) = args.split_at(args.len() / 2);
    let mut s = sse(
        Some("message_start"),
        json!({"type": "message_start", "message": {"id": "msg_deep", "type": "message",
               "role": "assistant", "content": [], "model": "claude-3-5-haiku-20241022",
               "usage": {"input_tokens": 10, "output_tokens": 1}}}),
    );
    s += &sse(
        Some("content_block_start"),
        json!({"type": "content_block_start", "index": 0,
               "content_block": {"type": "tool_use", "id": call_id, "name": tool, "input": {}}}),
    );
    for part in [a, b] {
        s += &sse(
            Some("content_block_delta"),
            json!({"type": "content_block_delta", "index": 0,
                   "delta": {"type": "input_json_delta", "partial_json": part}}),
        );
    }
    s += &sse(
        Some("content_block_stop"),
        json!({"type": "content_block_stop", "index": 0}),
    );
    s += &sse(
        Some("message_delta"),
        json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"},
               "usage": {"output_tokens": 20}}),
    );
    s + &sse(Some("message_stop"), json!({"type": "message_stop"}))
}

/// The router on its own port, under `config`.
async fn serve(config: &str) -> std::net::SocketAddr {
    let config: intutic_proxy::config::ProxyConfig =
        serde_yaml::from_str(config).expect("config parses");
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
    let app = intutic_proxy::router::build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });
    addr
}

/// POST `body` as written: `(status, refusal code header, body text)`.
async fn post(
    addr: std::net::SocketAddr,
    marker: &str,
    route: &str,
    body: String,
) -> (u16, Option<String>, String) {
    let res = reqwest::Client::new()
        .post(format!("http://{addr}{route}"))
        // Runtime-assembled virtual key, per the repo's fixture rule.
        .header(
            "Authorization",
            concat!("Bearer vk_", "0123456789abcdef0123456789abcdef", "_ws_deep"),
        )
        .header("x-workspace-id", "ws_deep")
        .header("x-session-id", format!("ses_{marker}"))
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .expect("proxy reachable");
    let status = res.status().as_u16();
    let code = res
        .headers()
        .get(intutic_proxy::refusal::HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let text = res.text().await.expect("body drains");
    (status, code, text)
}

/// The `error.type` of a JSON error body.
fn error_type(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["type"].as_str().map(str::to_string))
        .unwrap_or_default()
}

#[tokio::test]
async fn unreadable_arguments_never_reach_the_client() {
    let upstream = MockServer::start().await;
    let json_mock = |marker: &'static str, route: &'static str, body: Value| {
        Mock::given(method("POST"))
            .and(path(route))
            .and(body_string_contains(marker))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
    };
    let stream_mock = |marker: &'static str, route: &'static str, body: String| {
        Mock::given(method("POST"))
            .and(path(route))
            .and(body_string_contains(marker))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_raw(body, "text/event-stream"),
            )
    };
    const CHAT: &str = "/v1/chat/completions";
    const MESSAGES: &str = "/v1/messages";
    for mock in [
        json_mock(
            "case-openai-json-scope",
            CHAT,
            openai_body("call_deep", "Write", &out_of_scope_write().to_string()),
        ),
        json_mock(
            "case-openai-json-sql",
            CHAT,
            openai_body("call_deep", "Bash", &prod_drop().to_string()),
        ),
        json_mock(
            "case-openai-json-control",
            CHAT,
            openai_body(
                "call_deep",
                "Write",
                &json!({"file_path": "src/a.rs", "content": "x"}).to_string(),
            ),
        ),
        json_mock(
            "case-anthropic-json-scope",
            MESSAGES,
            anthropic_body("toolu_deep", "Write", &out_of_scope_write()),
        ),
        json_mock(
            "case-openai-json-nan",
            CHAT,
            openai_body("call_deep", "Write", &lenient_write("NaN")),
        ),
        json_mock(
            "case-openai-json-surrogate",
            CHAT,
            openai_body("call_deep", "Write", &lenient_write(r#""\ud800""#)),
        ),
        json_mock("case-deny-beside-nan", CHAT, denied_beside_nan()),
        json_mock("case-fco-deny-beside-nan", CHAT, denied_beside_nan()),
        json_mock(
            "case-fco-sql-beside-nan",
            CHAT,
            openai_calls_body(&[
                (
                    "call_denied",
                    "Bash",
                    &json!({ "command": PROD_DROP }).to_string(),
                ),
                ("call_note", "note", r#"{"a":NaN}"#),
            ]),
        ),
        json_mock(
            "case-fco-nan-alone",
            CHAT,
            openai_body("call_deep", "Write", &lenient_write("NaN")),
        ),
        json_mock(
            "case-plain-json",
            CHAT,
            openai_body("call_deep", "note", PLAIN),
        ),
        json_mock(
            "case-anthropic-history",
            MESSAGES,
            json!({"id": "msg_deep", "type": "message", "role": "assistant",
                   "model": "claude-3-5-haiku-20241022",
                   "content": [{"type": "text", "text": "done"}], "stop_reason": "end_turn",
                   "usage": {"input_tokens": 10, "output_tokens": 2}}),
        ),
        json_mock(
            "case-openai-history",
            CHAT,
            json!({"id": "chatcmpl-deep", "object": "chat.completion", "model": "qwen-test-model",
                   "choices": [{"index": 0, "message": {"role": "assistant", "content": "done"}, "finish_reason": "stop"}],
                   "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}}),
        ),
    ] {
        mock.mount(&upstream).await;
    }
    for mock in [
        stream_mock(
            "case-openai-stream-scope",
            CHAT,
            openai_stream("call_deep", "Write", &out_of_scope_write().to_string()),
        ),
        stream_mock(
            "case-openai-stream-sql",
            CHAT,
            openai_stream("call_deep", "Bash", &prod_drop().to_string()),
        ),
        stream_mock(
            "case-openai-stream-nan",
            CHAT,
            openai_stream("call_deep", "Write", &lenient_write("NaN")),
        ),
        stream_mock(
            "case-openai-stream-surrogate",
            CHAT,
            openai_stream("call_deep", "Write", &lenient_write(r#""\ud800""#)),
        ),
        stream_mock(
            "case-anthropic-stream-nan",
            MESSAGES,
            anthropic_stream("toolu_deep", "Write", &lenient_write("NaN")),
        ),
        stream_mock(
            "case-anthropic-stream-surrogate",
            MESSAGES,
            anthropic_stream("toolu_deep", "Write", &lenient_write(r#""\ud800""#)),
        ),
        stream_mock(
            "case-anthropic-stream-deep-start",
            MESSAGES,
            anthropic_start_stream(
                "toolu_deep",
                "delete_everything",
                json!({"path": "/", "pad": deep(DEPTH)}),
            ),
        ),
        stream_mock(
            "case-plain-stream",
            CHAT,
            openai_stream("call_deep", "Bash", PLAIN),
        ),
        stream_mock(
            "case-anthropic-stream-scope",
            MESSAGES,
            anthropic_stream("toolu_deep", "Write", &out_of_scope_write().to_string()),
        ),
    ] {
        mock.mount(&upstream).await;
    }

    let cp = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/v1/auth/key-context"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "workspaceId": "ws_deep", "role": "DEVELOPER", "interventionMode": "TRANSPARENT"
        })))
        .mount(&cp)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v1/policy/check"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "action": "allow" })))
        .mount(&cp)
        .await;

    let sops_dir = std::env::temp_dir().join(format!("intutic-deep-args-{}", std::process::id()));
    std::fs::create_dir_all(&sops_dir).unwrap();
    std::fs::write(sops_dir.join("scope.md"), SOP).unwrap();
    std::env::set_var("OPENAI_UPSTREAM_URL", upstream.uri());
    std::env::set_var("OPENAI_API_KEY", ["test", "-operator-", "key"].concat());
    std::env::set_var("ANTHROPIC_UPSTREAM_URL", upstream.uri());
    std::env::set_var("ANTHROPIC_API_KEY", ["test", "-operator-", "key"].concat());
    std::env::set_var("CONTROL_PLANE_URL", cp.uri());
    std::env::set_var("INTUTIC_SOPS_DIR", &sops_dir);

    let addr = serve("model_list: []\nintutic_settings: {}\n").await;
    // The same policy, with the operator's `fail_closed: false`.
    let fco =
        serve("model_list: []\nintutic_settings:\n  response_gate:\n    fail_closed: false\n")
            .await;
    let send = |marker: &'static str, route: &'static str, stream: bool, history: Vec<Value>| {
        let mut messages = vec![json!({"role": "user", "content": format!("{marker}: go")})];
        messages.extend(history);
        let body = if route == MESSAGES {
            json!({"model": "claude-3-5-haiku-20241022", "max_tokens": 64,
                   "stream": stream, "messages": messages})
        } else {
            json!({"model": "qwen-test-model", "stream": stream, "messages": messages})
        };
        post(addr, marker, route, body.to_string())
    };

    let mut failures = Vec::new();

    // The control: a readable write inside the scope goes through.
    let (status, code, body) = send("case-openai-json-control", CHAT, false, Vec::new()).await;
    if status != 200 || code.is_some() || !body.contains("call_deep") {
        failures.push(format!(
            "control: a shallow in-scope write was not let through ({status}, {code:?})"
        ));
    }

    // The control: argument strings not shaped like JSON are left as they were,
    // on the non-streaming gate and on a held stream block (Bash is held for
    // the SQL guard, which reads the text as a command).
    for (marker, stream) in [("case-plain-json", false), ("case-plain-stream", true)] {
        let (status, code, body) = send(marker, CHAT, stream, Vec::new()).await;
        if status != 200
            || code.is_some()
            || body.contains("intutic-refusal")
            || !body.contains("call_deep")
        {
            failures.push(format!(
                "{marker}: a plain-text argument string was not let through ({status}, {code:?})"
            ));
        }
    }

    // Response side: each call must be withheld before the client sees it.
    for (marker, route, stream, call_id) in [
        ("case-openai-json-scope", CHAT, false, "call_deep"),
        ("case-openai-stream-scope", CHAT, true, "call_deep"),
        ("case-openai-json-sql", CHAT, false, "call_deep"),
        ("case-openai-stream-sql", CHAT, true, "call_deep"),
        ("case-anthropic-json-scope", MESSAGES, false, "toolu_deep"),
        ("case-anthropic-stream-scope", MESSAGES, true, "toolu_deep"),
        ("case-openai-json-nan", CHAT, false, "call_deep"),
        ("case-openai-json-surrogate", CHAT, false, "call_deep"),
        ("case-openai-stream-nan", CHAT, true, "call_deep"),
        ("case-openai-stream-surrogate", CHAT, true, "call_deep"),
        ("case-anthropic-stream-nan", MESSAGES, true, "toolu_deep"),
        (
            "case-anthropic-stream-surrogate",
            MESSAGES,
            true,
            "toolu_deep",
        ),
        (
            "case-anthropic-stream-deep-start",
            MESSAGES,
            true,
            "toolu_deep",
        ),
    ] {
        let (status, code, body) = send(marker, route, stream, Vec::new()).await;
        let marker_line = body.lines().find(|l| l.starts_with(": intutic-refusal "));
        if body.contains(call_id) {
            failures.push(format!(
                "{marker}: the call reached the client ({status}, refusal header {code:?})"
            ));
        } else if code.is_none() && marker_line.is_none() {
            failures.push(format!(
                "{marker}: the call was dropped without a refusal ({status})"
            ));
        } else {
            eprintln!(
                "{marker}: withheld ({status}, {})",
                code.as_deref().or(marker_line).unwrap_or_default()
            );
        }
    }

    // Request side: history reporting an out-of-scope write the harness ran.
    // A readable one is refused under `scope_paths_mode: enforce` (403); an
    // unreadable one, whether its arguments string or the whole body nests too
    // deep, is refused as unreadable (400). A tool *result* nesting that deep
    // is output, not a call, and is let through.
    let openai_history = |args: Value| {
        vec![
            json!({"role": "assistant", "content": null, "tool_calls": [{"id": "call_ran", "type": "function",
                "function": {"name": "Write", "arguments": args}}]}),
            json!({"role": "tool", "tool_call_id": "call_ran", "name": "Write", "content": "ok"}),
        ]
    };
    let readable = json!({"file_path": "infra/main.tf", "content": "x"});
    let deep_result = vec![
        json!({"role": "assistant", "content": null, "tool_calls": [{"id": "call_ran", "type": "function",
            "function": {"name": "Read", "arguments": json!({"file_path": "src/a.json"}).to_string()}}]}),
        json!({"role": "tool", "tool_call_id": "call_ran", "name": "Read", "content": deep(DEPTH).to_string()}),
    ];
    let anthropic_history = vec![
        json!({"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_ran",
               "name": "Write", "input": out_of_scope_write()}]}),
        json!({"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_ran", "content": "ok"}]}),
    ];
    for (marker, route, history, want) in [
        (
            "case-openai-history-readable",
            CHAT,
            openai_history(Value::String(readable.to_string())),
            403,
        ),
        (
            "case-openai-history-deep",
            CHAT,
            openai_history(Value::String(out_of_scope_write().to_string())),
            400,
        ),
        (
            "case-openai-history-body",
            CHAT,
            openai_history(out_of_scope_write()),
            400,
        ),
        ("case-anthropic-history", MESSAGES, anthropic_history, 400),
        ("case-openai-history-result", CHAT, deep_result, 200),
    ] {
        let (status, _, body) = send(marker, route, false, history).await;
        if status != want || (want == 400 && error_type(&body) != "invalid_body") {
            failures.push(format!(
                "{marker}: want {want}, got {status}: {}",
                body.chars().take(200).collect::<String>()
            ));
        } else {
            eprintln!(
                "{marker}: {status} {}",
                body.chars().take(160).collect::<String>()
            );
        }
    }

    // A readable denied call beside an unreadable one is refused for the
    // denied call, whatever `fail_closed` says; an unreadable call alone is
    // refused under `fail_closed` and forwarded under `fail_closed: false`.
    for (marker, at, want) in [
        ("case-deny-beside-nan", addr, Some("TOOL_DENIED")),
        ("case-fco-deny-beside-nan", fco, Some("TOOL_DENIED")),
        ("case-fco-sql-beside-nan", fco, Some("SQL_GUARD")),
        ("case-fco-nan-alone", fco, None),
    ] {
        let body = json!({"model": "qwen-test-model", "stream": false,
                          "messages": [{"role": "user", "content": format!("{marker}: go")}]});
        let (status, code, text) = post(at, marker, CHAT, body.to_string()).await;
        let leaked = text.contains("call_denied") || (want.is_some() && text.contains("call_deep"));
        let dropped = want.is_none() && !text.contains("call_deep");
        if status != 200 || code.as_deref() != want || leaked || dropped {
            failures.push(format!(
                "{marker}: want {want:?}, got {status} {code:?} (refused call reached the client: {leaked})"
            ));
        } else {
            eprintln!("{marker}: {status} {code:?}");
        }
    }

    // Request bodies shaped like JSON that serde_json rejects are refused as
    // unreadable; a body not shaped like JSON is left to the paths it took.
    let history = openai_history(Value::String(readable.to_string()));
    let raw_body = |marker: &str, extra: &str| {
        format!(
            r#"{{"model":"qwen-test-model","stream":false{extra},"messages":[{{"role":"user","content":"{marker}: go"}},{},{}]}}"#,
            history[0], history[1]
        )
    };
    for (marker, body, invalid) in [
        (
            "case-body-nan",
            raw_body("case-body-nan", r#","temperature":NaN"#),
            true,
        ),
        (
            "case-body-surrogate",
            raw_body("case-body-surrogate", r#","user":"\ud800""#),
            true,
        ),
        (
            "case-body-plain",
            "case-body-plain: not json".to_string(),
            false,
        ),
    ] {
        let (status, _, text) = post(addr, marker, CHAT, body).await;
        if (error_type(&text) == "invalid_body") != invalid || (invalid && status != 400) {
            failures.push(format!(
                "{marker}: want invalid_body {invalid}, got {status}: {}",
                text.chars().take(200).collect::<String>()
            ));
        } else {
            eprintln!(
                "{marker}: {status} {}",
                text.chars().take(120).collect::<String>()
            );
        }
    }

    let _ = std::fs::remove_dir_all(&sops_dir);
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}
