//! What the proxy does when Valkey is replaced.
//!
//! An upgrade of a Kubernetes deployment starts a new Valkey pod. For a moment
//! connections still go to the old pod's address, where nothing answers. The
//! client waited there without a limit, so requests hung for more than a minute
//! after the new pod was up.
//!
//! The last test needs a real Valkey: a runtime skip without `VALKEY_URL`.

use futures_util::StreamExt;
use intutic_proxy::store::{LocalStore, ValkeyStore};
use intutic_proxy::telemetry::connect_valkey;
use redis::AsyncCommands;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// The client names itself and its version before a connection counts.
const SETUP: usize = 2;

/// Answers `commands` commands and hands the connection back, still open.
async fn serve(mut socket: TcpStream, mut commands: usize) -> TcpStream {
    let mut buf = [0u8; 1024];
    while commands > 0 {
        let n = socket.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        // One `*` starts each command; no argument used here has one.
        let sent = buf[..n].iter().filter(|b| **b == b'*').count();
        let _ = socket.write_all("+hi\r\n".repeat(sent).as_bytes()).await;
        commands = commands.saturating_sub(sent);
    }
    socket
}

async fn listen() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let port = listener.local_addr().expect("its address").port();
    (listener, format!("redis://127.0.0.1:{port}"))
}

#[tokio::test]
async fn a_connection_nobody_answers_is_given_up_for_a_new_one() {
    let (listener, url) = listen().await;
    tokio::spawn(async move {
        let next = async || listener.accept().await.expect("a connection").0;
        // The old Valkey: one answer, then it stops.
        drop(serve(next().await, SETUP + 1).await);
        let _unanswered = next().await;
        loop {
            tokio::spawn(serve(next().await, 100));
        }
    });
    let mut conn = connect_valkey(&url)
        .await
        .expect("connects")
        .as_ref()
        .clone();
    let first: String = conn.get("k").await.expect("the first Valkey answers");
    assert_eq!(first, "hi");

    let started = Instant::now();
    let after = tokio::time::timeout(Duration::from_secs(10), async {
        // The command that finds the connection gone fails; a later one waits
        // for the new connection.
        loop {
            if let Ok(v) = conn.get::<_, String>("k").await {
                return v;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("still waiting for the address nobody answers at");
    assert_eq!(after, "hi");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn a_command_valkey_does_not_answer_fails() {
    let (listener, url) = listen().await;
    tokio::spawn(async move {
        let mut open = Vec::new();
        loop {
            let (socket, _) = listener.accept().await.expect("a connection");
            open.push(serve(socket, SETUP).await);
        }
    });
    let mut conn = connect_valkey(&url)
        .await
        .expect("connects")
        .as_ref()
        .clone();
    let answer = tokio::time::timeout(Duration::from_secs(10), conn.get::<_, String>("k"))
        .await
        .expect("still waiting for an answer");
    assert!(answer.is_err());
}

/// The control plane needs a moment longer than the proxy to find the new
/// Valkey. What the proxy publishes in between reached nobody, and was lost.
#[tokio::test]
async fn a_message_published_while_nobody_listens_arrives_once_somebody_does() {
    let Ok(url) = std::env::var("VALKEY_URL") else {
        eprintln!("note: VALKEY_URL not set; skipped");
        return;
    };
    let store = ValkeyStore::new(connect_valkey(&url).await.expect("connects"));
    let ws = format!("ws_{}", nanoid::nanoid!(12, &nanoid::alphabet::SAFE[12..]));

    let started = Instant::now();
    store.publish_system_anomaly(&ws, "a finding").await;
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "the caller does not wait for a listener"
    );

    let client = redis::Client::open(url).expect("a URL");
    let mut listener = client.get_async_pubsub().await.expect("connects");
    listener
        .subscribe("intutic:system_anomalies")
        .await
        .expect("subscribed");
    let mut messages = listener.on_message();
    let mut arrived = 0;
    // Longer than the proxy keeps trying: it must arrive, and only once.
    let _ = tokio::time::timeout(Duration::from_secs(7), async {
        while let Some(message) = messages.next().await {
            let text: String = message.get_payload().expect("text");
            arrived += usize::from(text.contains(&ws));
        }
    })
    .await;
    assert_eq!(arrived, 1);
}
