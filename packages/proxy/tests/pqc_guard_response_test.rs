//! End-to-end: the deterministic PQC & ProofGuard rule withholds a model-emitted
//! quantum-vulnerable / pre-FIPS draft `Write` call before the client sees it —
//! on both streaming and non-streaming responses — while releasing clean hybrid
//! `X25519MLKEM768` writes in order.
//!
//! ONE `#[tokio::test]`, because the upstream URL, control-plane URL and SOP
//! directory are process-global env vars.
#![cfg(feature = "control-plane")]

use std::sync::Arc;

use wiremock::matchers::{body_string_contains, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const SOP: &str = "---\npqc_guard: refuse\npqc_locked_paths: Challenge.lean, cbom-baseline.json\n---\nEnforce NIST FIPS 203/204 hybrid PQC and block obsolete drafts.\n";

fn write_tool_stream(file_path: &str, content: &str) -> String {
    let args = serde_json::json!({
        "file_path": file_path,
        "content": content,
    })
    .to_string();
    let (a, b) = args.split_at(args.len() / 2);
    let chunk = |delta: serde_json::Value, finish: serde_json::Value| {
        format!(
            "data: {}\n\n",
            serde_json::json!({
                "id": "chatcmpl-pqcguard",
                "object": "chat.completion.chunk",
                "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }]
            })
        )
    };
    let mut body = String::new();
    body.push_str(&chunk(
        serde_json::json!({"role": "assistant", "content": "Updating TLS configuration."}),
        serde_json::Value::Null,
    ));
    body.push_str(&chunk(
        serde_json::json!({"tool_calls": [{"index": 0, "id": "call_pqcguard", "type": "function",
            "function": {"name": "Write", "arguments": ""}}]}),
        serde_json::Value::Null,
    ));
    for part in [a, b] {
        body.push_str(&chunk(
            serde_json::json!({"tool_calls": [{"index": 0, "function": {"arguments": part}}]}),
            serde_json::Value::Null,
        ));
    }
    body.push_str(&chunk(
        serde_json::json!({}),
        serde_json::json!("tool_calls"),
    ));
    body.push_str("data: [DONE]\n\n");
    body
}

fn write_tool_body(file_path: &str, content: &str) -> serde_json::Value {
    serde_json::json!({
        "id": "chatcmpl-pqcguard",
        "object": "chat.completion",
        "model": "qwen-test-model",
        "choices": [{
            "index": 0,
            "message": {
                "role": "assistant",
                "content": null,
                "tool_calls": [{
                    "id": "call_pqcguard",
                    "type": "function",
                    "function": {
                        "name": "Write",
                        "arguments": serde_json::json!({
                            "file_path": file_path,
                            "content": content,
                        }).to_string()
                    }
                }]
            },
            "finish_reason": "tool_calls"
        }],
        "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30}
    })
}

#[tokio::test]
async fn pqc_guard_withholds_kyber_draft_and_releases_clean_hybrid_mlkem768() {
    const BAD_DRAFT: &str =
        "package gateway\nfunc bad() { _ = []tls.CurveID{tls.X25519Kyber768Draft00} }\n";
    const GOOD_HYBRID: &str =
        "package gateway\nfunc ok() { _ = &tls.Config{MinVersion: tls.VersionTLS13, CurvePreferences: []tls.CurveID{tls.X25519MLKEM768}} }\n";

    let upstream = MockServer::start().await;
    for (marker, code) in [
        ("case-stream-bad-draft", BAD_DRAFT),
        ("case-stream-good-hybrid", GOOD_HYBRID),
    ] {
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .and(body_string_contains(marker))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_raw(
                        write_tool_stream("gateway/tls.go", code),
                        "text/event-stream",
                    ),
            )
            .mount(&upstream)
            .await;
    }
    Mock::given(method("POST"))
        .and(path("/v1/chat/completions"))
        .and(body_string_contains("case-json-bad-draft"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(write_tool_body("gateway/tls.go", BAD_DRAFT)),
        )
        .mount(&upstream)
        .await;

    let cp = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/v1/auth/key-context"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "workspaceId": "ws_pqcguard",
            "ssoGroups": { "policy": null, "memberGroups": null }
        })))
        .mount(&cp)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v1/policy/check"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "action": "allow"
        })))
        .mount(&cp)
        .await;

    let sops_dir = std::env::temp_dir().join(format!("intutic-pqcguard-{}", std::process::id()));
    std::fs::create_dir_all(&sops_dir).unwrap();
    std::fs::write(sops_dir.join("pqc.md"), SOP).unwrap();

    std::env::set_var("OPENAI_UPSTREAM_URL", upstream.uri());
    std::env::set_var("OPENAI_API_KEY", ["test", "-operator-", "key"].concat());
    std::env::set_var("CONTROL_PLANE_URL", cp.uri());
    std::env::set_var("INTUTIC_SOPS_DIR", &sops_dir);

    let config: intutic_proxy::config::ProxyConfig =
        serde_yaml::from_str("model_list: []\nintutic_settings: {}\n")
            .expect("minimal config parses");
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

    let send = |marker: &'static str, stream: bool| {
        let url = format!("http://{addr}/v1/chat/completions");
        async move {
            let res = reqwest::Client::new()
                .post(url)
                .header(
                    "Authorization",
                    concat!(
                        "Bearer vk_",
                        "0123456789abcdef0123456789abcdef",
                        "_ws_pqcguard"
                    ),
                )
                .header("x-workspace-id", "ws_pqcguard")
                .header("x-session-id", format!("ses_{marker}"))
                .json(&serde_json::json!({
                    "model": "qwen-test-model",
                    "stream": stream,
                    "messages": [{"role": "user", "content": format!("{marker}: update TLS")}]
                }))
                .send()
                .await
                .expect("proxy reachable");
            let status = res.status();
            let refusal_hdr = res
                .headers()
                .get("x-intutic-refusal")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let rule_hdr = res
                .headers()
                .get("x-intutic-refusal-rule")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let body = res.text().await.expect("body drains");
            assert!(
                status.is_success(),
                "{marker}: proxy returned {status}: {body}"
            );
            (refusal_hdr, rule_hdr, body)
        }
    };

    // 1. Streaming bad pre-FIPS Kyber draft: withheld whole with in-band PQC_GUARD stream marker.
    let (_, _, body) = send("case-stream-bad-draft", true).await;
    assert!(
        !body.contains("call_pqcguard"),
        "refused PQC tool call reached client:\n{body}"
    );
    assert!(body.contains("[Intutic] Blocked tool call"), "{body}");
    assert!(body.contains("PQC-002"), "{body}");
    assert!(
        body.contains(r#": intutic-refusal {"code":"PQC_GUARD","#),
        "missing PQC_GUARD SSE refusal marker:\n{body}"
    );

    // 2. Streaming clean hybrid X25519MLKEM768 write: released in order.
    let (_, _, body) = send("case-stream-good-hybrid", true).await;
    assert!(
        body.contains("call_pqcguard"),
        "allowed hybrid PQC call was dropped:\n{body}"
    );
    assert!(!body.contains("Blocked tool call"), "{body}");

    // 3. Non-streaming bad pre-FIPS draft: whole body replaced with PQC_GUARD headers.
    let (refusal_hdr, rule_hdr, body) = send("case-json-bad-draft", false).await;
    assert!(!body.contains("call_pqcguard"), "{body}");
    assert_eq!(refusal_hdr.as_deref(), Some("PQC_GUARD"));
    assert_eq!(rule_hdr.as_deref(), Some("pqc_guard.PQC-002"));
    assert!(body.contains("[Intutic] Blocked tool call"), "{body}");

    let _ = std::fs::remove_dir_all(&sops_dir);
}
