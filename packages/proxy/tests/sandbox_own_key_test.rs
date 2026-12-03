//! On the sandbox listener a caller without a virtual key is served on the key
//! it brought and nothing else.
//!
//! The proxy holds credentials of its own: the operator's keys in its
//! environment, and the token it captured from the developer's own session. A
//! program on this machine is served on them. Whatever reaches the sandbox
//! port is not one, and no control plane has said who it is. There, a request
//! that only the proxy's credential could serve is refused, and the caller's
//! token is not captured.
//!
//! ONE `#[tokio::test]`: the upstream URL and the operator's key are
//! process-global.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use intutic_proxy::store::{LocalStore, MemoryStore};
use serde_json::json;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const WORKSPACE: &str = "ws_sandbox_own_key";
const OPERATOR_KEY: &str = "operator-anthropic-key";

async fn serve(app: axum::Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .ok();
    });
    addr
}

/// One standalone app on two listeners, as `main` serves it: the proxy's own,
/// and the one for sandboxes.
async fn build_listeners(store: Arc<MemoryStore>) -> (SocketAddr, SocketAddr) {
    let config: intutic_proxy::config::ProxyConfig =
        serde_yaml::from_str("model_list: []\nintutic_settings:\n  routing:\n    enabled: false\n")
            .expect("config parses");
    let state = intutic_proxy::proxy::AppState {
        config,
        wasm_registry: intutic_proxy::wasm::registry::PluginRegistry::new(None)
            .await
            .expect("empty registry"),
        http_client: Arc::new(reqwest::Client::new()),
        reward_engine: Arc::new(intutic_proxy::routing::reward::RewardEngine::new()),
        store: store as Arc<dyn LocalStore>,
        control_plane: Arc::new(intutic_proxy::store::NullControlPlaneCache),
        context_snapshot_rate: 0.0,
    };
    let app = intutic_proxy::router::build_router(state);
    let own = serve(app.clone()).await;
    let sandbox = serve(intutic_proxy::router::for_sandbox(app)).await;
    (own, sandbox)
}

/// A one-message request for `model` on `route`, with `token` as the caller's
/// key. Returns the status and the body.
async fn send(addr: SocketAddr, route: &str, token: &str, model: &str) -> (u16, String) {
    let res = reqwest::Client::new()
        .post(format!("http://{addr}{route}"))
        .header("authorization", format!("Bearer {token}"))
        .header("x-workspace-id", WORKSPACE)
        .json(&json!({
            "model": model,
            "max_tokens": 16,
            "messages": [{"role": "user", "content": "hello"}]
        }))
        .send()
        .await
        .expect("proxy reachable");
    (res.status().as_u16(), res.text().await.unwrap_or_default())
}

/// The key each request reached the upstream with, in order.
async fn keys_sent_upstream(upstream: &MockServer) -> Vec<String> {
    let requests = upstream.received_requests().await.unwrap_or_default();
    requests
        .iter()
        .map(|request| {
            ["x-api-key", "authorization"]
                .iter()
                .find_map(|name| request.headers.get(*name))
                .and_then(|value| value.to_str().ok())
                .unwrap_or("")
                .trim_start_matches("Bearer ")
                .to_string()
        })
        .collect()
}

async fn captured(store: &MemoryStore) -> Option<String> {
    // The write is spawned off the request path.
    tokio::time::sleep(Duration::from_millis(200)).await;
    store
        .workspace_credential(WORKSPACE, &["anthropic_api_key"])
        .await
}

#[tokio::test]
async fn a_sandbox_without_a_virtual_key_is_served_on_its_own_key_only() {
    let upstream = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "msg_own_key", "type": "message", "role": "assistant", "model": "m",
            "content": [{"type": "text", "text": "ok"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 1}
        })))
        .mount(&upstream)
        .await;
    std::env::set_var("ANTHROPIC_UPSTREAM_URL", upstream.uri());
    std::env::set_var("ANTHROPIC_API_KEY", OPERATOR_KEY);
    std::env::remove_var("CONTROL_PLANE_URL");

    let store = Arc::new(MemoryStore::new());
    let (own, sandbox) = build_listeners(Arc::clone(&store)).await;

    // A Claude model asked for in OpenAI's format, with a token that is not
    // Anthropic's: only the operator's key can serve it.
    let (status, body) = send(
        own,
        "/v1/chat/completions",
        "callers-other-token",
        "claude-sonnet-4",
    )
    .await;
    assert_eq!(status, 200, "a program on this machine: {body}");
    assert_eq!(keys_sent_upstream(&upstream).await, [OPERATOR_KEY]);

    let (status, body) = send(
        sandbox,
        "/v1/chat/completions",
        "callers-other-token",
        "claude-sonnet-4",
    )
    .await;
    assert_eq!(status, 403, "a sandbox: {body}");
    assert!(body.contains("sandbox_own_key"), "{body}");
    // What would work: the model in its own provider's format, with its key.
    assert!(body.contains("the key it brings"), "{body}");
    assert!(body.contains("own request format"), "{body}");
    assert_eq!(
        keys_sent_upstream(&upstream).await.len(),
        1,
        "the refused request went upstream"
    );

    // A token shaped like a virtual key. With no control plane nobody issued
    // it, and for a program on this machine the operator's key goes upstream.
    // Runtime-assembled per the repo's fixture rule.
    let unissued = ["vk_", "0123456789abcdef0123456789abcdef", "_", WORKSPACE].concat();
    let (status, body) = send(own, "/v1/messages", &unissued, "claude-sonnet-4").await;
    assert_eq!(status, 200, "a program on this machine: {body}");
    assert_eq!(
        keys_sent_upstream(&upstream).await,
        [OPERATOR_KEY, OPERATOR_KEY]
    );

    let (status, body) = send(sandbox, "/v1/messages", &unissued, "claude-sonnet-4").await;
    assert_eq!(status, 403, "a sandbox: {body}");
    assert!(body.contains("sandbox_own_key"), "{body}");
    // A signed-in CLI in front of `intutic start`: say that this proxy cannot
    // check the key and which one can, not to sign in.
    assert!(body.contains("has none to ask"), "{body}");
    assert!(
        body.contains("Use a proxy started by `intutic connect`"),
        "{body}"
    );
    assert!(!body.contains("Sign in"), "{body}");
    assert_eq!(keys_sent_upstream(&upstream).await.len(), 2);

    // A Gemini model on this route is served by Google's API on a key of the
    // proxy's, unless the caller names its own in `x-goog-api-key`. A blank
    // one is no key, and must not be taken for one: the proxy would go on to
    // use its own. The upstream is a closed port, so a request that got past
    // the refusal fails here and does not reach Google.
    std::env::set_var("GEMINI_API_KEY", "operator-gemini-key");
    std::env::set_var("GEMINI_UPSTREAM_URL", "http://127.0.0.1:9");
    for goog_key in [None, Some(""), Some("   ")] {
        let mut request = reqwest::Client::new()
            .post(format!("http://{sandbox}/v1/messages"))
            .header("authorization", "Bearer callers-other-token")
            .header("x-workspace-id", WORKSPACE);
        if let Some(key) = goog_key {
            request = request.header("x-goog-api-key", key);
        }
        let res = request
            .json(&json!({
                "model": "gemini-3.8-flash", "max_tokens": 16,
                "messages": [{"role": "user", "content": "hello"}]
            }))
            .send()
            .await
            .expect("proxy reachable");
        let (status, body) = (res.status().as_u16(), res.text().await.unwrap_or_default());
        assert_eq!(status, 403, "x-goog-api-key {goog_key:?}: {body}");
        assert!(body.contains("sandbox_own_key"), "{body}");
        // The one thing a sandbox can bring for a Gemini model.
        assert!(body.contains("x-goog-api-key"), "{body}");
    }

    // The same two requests with the unissued virtual key: the refusal names
    // what would work for that caller, which is not what works beside a
    // provider key.
    let res = reqwest::Client::new()
        .post(format!("http://{sandbox}/v1/messages"))
        .header("authorization", format!("Bearer {unissued}"))
        .header("x-goog-api-key", "callers-gemini-key")
        .header("x-workspace-id", WORKSPACE)
        .json(&json!({
            "model": "gemini-3.8-flash", "max_tokens": 16,
            "messages": [{"role": "user", "content": "hello"}]
        }))
        .send()
        .await
        .expect("proxy reachable");
    let (status, body) = (res.status().as_u16(), res.text().await.unwrap_or_default());
    assert_eq!(status, 403, "a Gemini key beside a virtual key: {body}");
    assert!(body.contains("not the virtual key"), "{body}");
    let (status, body) = send(
        sandbox,
        "/v1/chat/completions",
        &unissued,
        "claude-sonnet-4",
    )
    .await;
    assert_eq!(
        status, 403,
        "a virtual key, another provider's format: {body}"
    );
    assert!(body.contains("has none to ask"), "{body}");
    assert!(body.contains("own request format"), "{body}");

    // A call to a decision model with such a token is answered on the
    // proxy's credential for that model's provider, so it is refused too.
    let res = reqwest::Client::new()
        .post(format!("http://{sandbox}/v1/systemone"))
        .header("authorization", format!("Bearer {unissued}"))
        .header("x-workspace-id", WORKSPACE)
        .json(&json!({
            "model": "jev-1.14.0", "state": "s",
            "questions": {"approve": {"type": "noul", "instructions": "Approve?"}}
        }))
        .send()
        .await
        .expect("proxy reachable");
    let (status, body) = (res.status().as_u16(), res.text().await.unwrap_or_default());
    assert_eq!(status, 403, "a sandbox's decision call: {body}");
    assert!(body.contains("sandbox_own_key"), "{body}");
    // A decision call with the provider's own key is forwarded on it.
    assert!(body.contains("key of its own"), "{body}");

    // Its own key, for the provider that key is for: served, on that key, and
    // the key is not kept.
    let own_key = ["sk-ant-", "api03-", "sandbox-fixture"].concat();
    let (status, body) = send(sandbox, "/v1/messages", &own_key, "claude-sonnet-4").await;
    assert_eq!(status, 200, "a sandbox with its own key: {body}");
    assert_eq!(
        keys_sent_upstream(&upstream).await.last(),
        Some(&own_key),
        "the sandbox's own key goes upstream"
    );
    assert_eq!(
        captured(&store).await,
        None,
        "a sandbox's token was written into the workspace's credentials"
    );

    // The same request from a program on this machine is captured, so the
    // check above would have seen a capture.
    let (status, body) = send(own, "/v1/messages", &own_key, "claude-sonnet-4").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(captured(&store).await, Some(own_key));
}
