//! Stopping a chaos run's proxy while a cut call is still arriving.
//!
//! A chaos run stops each repetition's proxy as soon as the agent has
//! finished, which an agent that gives up at a cut is seconds before a real
//! model is. The proxy hangs up on the provider once its next chunk shows the
//! client has gone, as it does for any client that leaves, and records the
//! call from what it had read; a stopping proxy waits for that record, not for
//! the rest of the answer. A proxy that
//! died at the signal left the call out of the run's cost.
//!
//! The run asks the proxy to stop by closing its stdin, and on Unix also by
//! SIGTERM. Run on the built binary, because both are handled in `main`.

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// How long the provider below takes over its answer.
const ANSWER_TAKES: Duration = Duration::from_secs(5);

fn sse(events: &[(&str, Value)]) -> String {
    events
        .iter()
        .map(|(name, data)| format!("event: {name}\ndata: {data}\n\n"))
        .collect()
}

fn chunk(body: &str) -> String {
    format!("{:x}\r\n{body}\r\n", body.len())
}

/// A provider that streams the start of one answer at once and the rest after
/// [`ANSWER_TAKES`], as a model still generating does.
async fn slow_provider() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("the proxy calls");
        // The request: headers, then as many bytes as they announce.
        let mut seen = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = socket.read(&mut buf).await.expect("request reads");
            assert!(n > 0, "the proxy hung up before sending its request");
            seen.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&seen);
            if let Some(end) = text.find("\r\n\r\n") {
                let length = text[..end]
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                    })
                    .unwrap_or(0);
                if seen.len() >= end + 4 + length {
                    break;
                }
            }
        }
        let delta = json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "one "}});
        let head = sse(&[
            (
                "message_start",
                json!({"type": "message_start", "message": {"id": "msg_slow", "type": "message", "role": "assistant", "model": "claude-haiku-5-5", "content": [], "usage": {"input_tokens": 9, "output_tokens": 1}}}),
            ),
            (
                "content_block_start",
                json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
            ),
            ("content_block_delta", delta.clone()),
            ("content_block_delta", delta.clone()),
            ("content_block_delta", delta.clone()),
        ]);
        let more = sse(&[("content_block_delta", delta.clone())]);
        let tail = sse(&[
            ("content_block_delta", delta),
            (
                "content_block_stop",
                json!({"type": "content_block_stop", "index": 0}),
            ),
            (
                "message_delta",
                json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 7}}),
            ),
            ("message_stop", json!({"type": "message_stop"})),
        ]);
        socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n{}",
                    chunk(&head)
                )
                .as_bytes(),
            )
            .await
            .expect("head writes");
        socket.flush().await.ok();
        // The model goes on generating: the next chunk is what shows the proxy
        // that the client has gone.
        tokio::time::sleep(Duration::from_millis(300)).await;
        let _ = socket.write_all(chunk(&more).as_bytes()).await;
        socket.flush().await.ok();
        tokio::time::sleep(ANSWER_TAKES).await;
        // The proxy may be gone by now: that is the failure the test reports.
        let _ = socket
            .write_all(format!("{}0\r\n\r\n", chunk(&tail)).as_bytes())
            .await;
        let _ = socket.shutdown().await;
    });
    addr
}

fn free_port() -> u16 {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    probe.local_addr().unwrap().port()
}

/// How the run asks the proxy to stop.
#[derive(Clone, Copy, Debug)]
enum Stop {
    /// Closing its stdin, which works on every platform.
    StdinClosed,
    /// SIGTERM, which a proxy from before the stdin request understands.
    #[cfg(unix)]
    Signal,
}

#[tokio::test]
async fn a_proxy_asked_to_stop_by_closing_stdin_first_records_the_call_a_stream_fault_cut() {
    stop_after_a_cut(Stop::StdinClosed).await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_proxy_told_to_stop_by_signal_first_records_the_call_a_stream_fault_cut() {
    stop_after_a_cut(Stop::Signal).await;
}

async fn stop_after_a_cut(how: Stop) {
    let provider = slow_provider().await;
    let home =
        std::env::temp_dir().join(format!("intutic-chaos-stop-{how:?}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let events = home.join("events.jsonl");
    let plan = json!({
        "v": 1,
        "runId": "run_stop_drains",
        "repetition": 1,
        "canary": "E-INTUTIC-C0FFEE",
        "faults": [{"id": "llm.upstream_5xx", "stream_cut_after_chunks": 2}],
    });
    let port = free_port();
    let mut proxy = std::process::Command::new(env!("CARGO_BIN_EXE_intutic-proxy"))
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        // Windows opens no socket without it.
        .env(
            "SystemRoot",
            std::env::var("SystemRoot").unwrap_or_default(),
        )
        .env(intutic_proxy::paths::HOME_VAR, &home)
        .env("CONFIG_PATH", home.join("none.yaml"))
        .env("INTUTIC_STANDALONE", "1")
        .env("PORT", port.to_string())
        .env("ANTHROPIC_UPSTREAM_URL", format!("http://{provider}"))
        .env(
            "INTUTIC_CHAOS_PLAN",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(plan.to_string()),
        )
        .env("INTUTIC_CHAOS_EVENTS", &events)
        .env("INTUTIC_CHAOS_STOP_ON_STDIN_CLOSE", "1")
        .stdin(std::process::Stdio::piped())
        .current_dir(&home)
        .stdout(std::process::Stdio::null())
        .stderr(std::fs::File::create(home.join("err.log")).unwrap())
        .spawn()
        .expect("the proxy binary runs");
    let said = || std::fs::read_to_string(home.join("err.log")).unwrap_or_default();

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut up = false;
    for _ in 0..240 {
        if proxy.try_wait().unwrap().is_some() {
            break;
        }
        if client
            .get(format!("http://127.0.0.1:{port}/health"))
            .send()
            .await
            .is_ok()
        {
            up = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(up, "the proxy did not come up: {}", said());

    let asked = Instant::now();
    let body = client
        .post(format!("http://127.0.0.1:{port}/v1/messages"))
        .header("x-api-key", "local-model")
        .header("anthropic-version", "2023-06-01")
        .json(&json!({
            "model": "claude-haiku-5-5",
            "max_tokens": 64,
            "stream": true,
            "messages": [{"role": "user", "content": "count"}],
        }))
        .send()
        .await
        .expect("the proxy answers")
        .text()
        .await
        .expect("the cut stream ends");
    assert!(body.contains("event: error"), "the stream was cut: {body}");
    assert!(
        asked.elapsed() < ANSWER_TAKES,
        "the client's stream ended at the cut, before the provider's did"
    );

    // What `intutic chaos run` does when the agent has finished.
    let told = Instant::now();
    let stdin = proxy.stdin.take().expect("stdin is piped");
    match how {
        Stop::StdinClosed => drop(stdin),
        #[cfg(unix)]
        Stop::Signal => {
            // stdin stays open, so only the signal asks.
            std::mem::forget(stdin);
            let stopped = std::process::Command::new("kill")
                .args(["-TERM", &proxy.id().to_string()])
                .status()
                .expect("kill runs");
            assert!(stopped.success());
        }
    }
    // Polled, not waited on: a proxy that never stops is killed, so the test
    // fails instead of hanging.
    let mut stopped = false;
    for _ in 0..200 {
        if proxy.try_wait().unwrap().is_some() {
            stopped = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !stopped {
        let _ = proxy.kill();
        let _ = proxy.wait();
    }
    assert!(
        stopped,
        "the proxy stops once the call is on record: {}",
        said()
    );
    assert!(
        told.elapsed() < ANSWER_TAKES / 2,
        "it did not wait for the rest of the provider's answer: {:?}",
        told.elapsed()
    );

    let lines: Vec<Value> = std::fs::read_to_string(&events)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    let usage: Vec<&Value> = lines.iter().filter(|e| e["type"] == "llm_usage").collect();
    assert_eq!(
        usage.len(),
        1,
        "the cut call's usage is in the run's events: {lines:?}\n{}",
        said()
    );
    assert_eq!(usage[0]["inputTokens"], 9);
    let _ = std::fs::remove_dir_all(&home);
}
