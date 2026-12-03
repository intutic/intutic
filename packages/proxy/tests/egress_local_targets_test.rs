//! A tunnel to this machine, on the real router and a real socket.
//!
//! A service that listens on loopback trusts that only this machine reaches
//! it, and a cloud's metadata service trusts the same of a link-local address.
//! A `CONNECT` names its own target, so a proxy that opened whatever it was
//! asked for would hand both to any client it admits: a sandboxed agent, or a
//! key holder on a shared gateway. These tests pin that it does not, with the
//! egress policy off, and that an address the operator lists still works.
//!
//! The egress policy is process-global, so the tests here run one at a time.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use intutic_proxy::egress_policy::{denied_count, swap_global_policy, EgressMode, EgressPolicy};

/// The egress policy is process-global, so the tests take turns.
static POLICY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn build_app() -> SocketAddr {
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
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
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

/// A server only this machine can reach. Counts the connections it gets.
async fn loopback_only_server() -> (u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let accepted = Arc::new(AtomicUsize::new(0));
    let count = accepted.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            let _ = stream.write_all(b"only-this-machine").await;
        }
    });
    (port, accepted)
}

/// Ask the proxy for a tunnel. Returns the status line, the rest of the
/// refusal (or nothing for a 200), and the open stream.
async fn connect(proxy: SocketAddr, authority: &str) -> (String, String, BufReader<TcpStream>) {
    let mut stream = TcpStream::connect(proxy).await.expect("connects");
    stream
        .write_all(format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n").as_bytes())
        .await
        .expect("request writes");
    let mut reader = BufReader::new(stream);
    let mut status = String::new();
    reader.read_line(&mut status).await.expect("status line");
    let status = status.trim_end().to_string();
    let mut rest = String::new();
    if !status.contains(" 200 ") {
        let mut buf = vec![0u8; 2048];
        if let Ok(Ok(n)) =
            tokio::time::timeout(Duration::from_millis(500), reader.read(&mut buf)).await
        {
            rest = String::from_utf8_lossy(&buf[..n]).into_owned();
        }
    }
    (status, rest, reader)
}

#[tokio::test]
async fn a_tunnel_to_this_machine_is_refused_unless_its_address_is_listed() {
    let _guard = POLICY.lock().await;
    swap_global_policy(EgressPolicy::from_entries(
        EgressMode::Off,
        std::iter::empty(),
    ));
    let proxy = build_app().await;
    let (port, accepted) = loopback_only_server().await;

    // ── The policy as it starts: off ────────────────────────────────────────
    let before = denied_count();
    let local_targets = [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
        format!("[::ffff:127.0.0.1]:{port}"),
        format!("0.0.0.0:{port}"),
        "169.254.169.254:80".to_string(),
    ];
    for target in &local_targets {
        let (status, rest, _) = connect(proxy, target).await;
        assert_eq!(status, "HTTP/1.1 403 Forbidden", "{target}");
        assert!(
            rest.contains("INTUTIC_EGRESS_ALLOW"),
            "{target}: the refusal says how to allow it: {rest}"
        );
    }
    assert_eq!(denied_count(), before + local_targets.len() as u64);

    // An address elsewhere is not refused. (A documentation address: nothing
    // is there, so this pins the answer, not a working tunnel.)
    let (status, _, _) = connect(proxy, "192.0.2.7:443").await;
    assert_eq!(status, "HTTP/1.1 200 OK");

    // The proxy resolves a name before it answers, so a name that goes
    // nowhere is told so, and a name that would be refused gets its 403
    // instead of a 200 and a closed connection.
    let (status, _, _) = connect(proxy, "nothing.invalid:443").await;
    assert_eq!(status, "HTTP/1.1 502 Bad Gateway");

    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        accepted.load(Ordering::SeqCst),
        0,
        "nothing reached the loopback-only server"
    );

    // ── A host entry does not open a local address ──────────────────────────
    swap_global_policy(EgressPolicy::from_entries(
        EgressMode::Enforce,
        ["localhost".to_string()],
    ));
    let (status, _, _) = connect(proxy, &format!("localhost:{port}")).await;
    assert_eq!(status, "HTTP/1.1 403 Forbidden");

    // ── An address the operator lists does ──────────────────────────────────
    swap_global_policy(EgressPolicy::from_entries(
        EgressMode::Off,
        ["127.0.0.1".to_string()],
    ));
    let (status, _, mut tunnel) = connect(proxy, &format!("127.0.0.1:{port}")).await;
    assert_eq!(status, "HTTP/1.1 200 OK");
    // Skip the rest of the proxy's response head, then read through the tunnel.
    let mut line = String::new();
    while tunnel.read_line(&mut line).await.expect("head") > 0 && line != "\r\n" {
        line.clear();
    }
    let mut greeting = vec![0u8; 17];
    tokio::time::timeout(Duration::from_secs(5), tunnel.read_exact(&mut greeting))
        .await
        .expect("the tunnel answers in time")
        .expect("the tunnel reads");
    assert_eq!(greeting, b"only-this-machine");
    assert_eq!(accepted.load(Ordering::SeqCst), 1);

    // Its neighbour was not listed.
    let (status, _, _) = connect(proxy, &format!("[::1]:{port}")).await;
    assert_eq!(status, "HTTP/1.1 403 Forbidden");

    // ── A name is held to what it resolves to ───────────────────────────────
    // With only `::1` listed, `localhost` is not refused up front: it may
    // resolve there. It also resolves to 127.0.0.1, where the server listens
    // and which is not listed. The tunnel must not fall back to it.
    swap_global_policy(EgressPolicy::from_entries(
        EgressMode::Off,
        ["::1".to_string()],
    ));
    // Only where `localhost` has an IPv6 address: where it resolves to
    // 127.0.0.1 alone, nothing it resolves to is listed and the answer is a
    // 403, which the cases above already cover.
    let has_v6 = tokio::net::lookup_host("localhost:0")
        .await
        .map(|mut found| found.any(|addr| addr.is_ipv6()))
        .unwrap_or(false);
    if has_v6 {
        let (status, _, mut tunnel) = connect(proxy, &format!("localhost:{port}")).await;
        assert_eq!(status, "HTTP/1.1 200 OK");
        let mut through = Vec::new();
        let _ =
            tokio::time::timeout(Duration::from_secs(5), tunnel.read_to_end(&mut through)).await;
        assert!(
            !String::from_utf8_lossy(&through).contains("only-this-machine"),
            "the tunnel reached an address that was not listed"
        );
    } else {
        eprintln!("localhost has no IPv6 address here; the ::1-only case is not checked");
    }
    assert_eq!(accepted.load(Ordering::SeqCst), 1, "no new connection");

    // ── This machine by another of its addresses ────────────────────────────
    swap_global_policy(EgressPolicy::from_entries(
        EgressMode::Off,
        std::iter::empty(),
    ));
    let everywhere = TcpListener::bind("0.0.0.0:0").await.expect("bind");
    let open_port = everywhere.local_addr().expect("addr").port();
    let reached = Arc::new(AtomicUsize::new(0));
    let count = reached.clone();
    tokio::spawn(async move {
        while everywhere.accept().await.is_ok() {
            count.fetch_add(1, Ordering::SeqCst);
        }
    });
    match own_address() {
        Some(own) => {
            let (status, rest, _) = connect(proxy, &format!("{own}:{open_port}")).await;
            assert_eq!(status, "HTTP/1.1 403 Forbidden", "{own}");
            assert!(rest.contains("INTUTIC_EGRESS_ALLOW"), "{rest}");
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!(reached.load(Ordering::SeqCst), 0);
        }
        None => eprintln!("no network interface besides loopback; own-address case not run"),
    }
}

/// A `CONNECT` as the handler sees it from a client at `peer`. The router
/// admits a client on another machine only with a key; this is what reaches
/// the handler once it has.
fn connect_from(peer: &str, authority: &str) -> axum::http::Request<axum::body::Body> {
    let mut req = axum::http::Request::builder()
        .method(axum::http::Method::CONNECT)
        .uri(authority.parse::<axum::http::Uri>().expect("authority"))
        .body(axum::body::Body::empty())
        .expect("request builds");
    req.extensions_mut().insert(axum::extract::ConnectInfo(
        peer.parse::<SocketAddr>().expect("peer"),
    ));
    req
}

// A key holder on a shared gateway is a client on another machine. The proxy
// sits beside a database, a cache and a control plane on a private network,
// and must not be that client's way in. This machine's own clients keep what
// they had: a local proxy fronts internal hosts on purpose.
#[tokio::test]
async fn a_client_on_another_machine_gets_no_tunnel_into_the_private_network() {
    use axum::http::StatusCode;
    use intutic_proxy::tls_mitm::handle_connect;
    let _guard = POLICY.lock().await;
    swap_global_policy(EgressPolicy::from_entries(
        EgressMode::Off,
        std::iter::empty(),
    ));
    let elsewhere = "203.0.113.9:40000";
    let here = "127.0.0.1:40000";

    for target in [
        "10.1.2.3:5432",
        "192.168.7.7:6379",
        "172.20.0.4:8080",
        "[fd12:3456::1]:443",
    ] {
        // A machine that holds one of these itself refuses it for everyone,
        // as its own address: not what is asked here.
        let ip = target.parse::<SocketAddr>().expect("target").ip();
        if intutic_proxy::egress_policy::is_local_address(ip) {
            eprintln!("{ip} is this machine's; skipped");
            continue;
        }
        let refused = handle_connect(connect_from(elsewhere, target)).await;
        assert_eq!(
            refused.status(),
            StatusCode::FORBIDDEN,
            "{target} from another machine"
        );
        let allowed = handle_connect(connect_from(here, target)).await;
        assert_eq!(
            allowed.status(),
            StatusCode::OK,
            "{target} from this machine"
        );
    }
    // The internet is still the mode's business, and the mode is off.
    let public = handle_connect(connect_from(elsewhere, "192.0.2.7:443")).await;
    assert_eq!(public.status(), StatusCode::OK);
    // This machine stays closed to both.
    for peer in [elsewhere, here] {
        let own = handle_connect(connect_from(peer, "127.0.0.1:5432")).await;
        assert_eq!(own.status(), StatusCode::FORBIDDEN, "127.0.0.1 from {peer}");
    }

    // The operator names the network the gateway may front.
    swap_global_policy(EgressPolicy::from_entries(
        EgressMode::Off,
        ["10.0.0.0/8".to_string()],
    ));
    let listed = handle_connect(connect_from(elsewhere, "10.1.2.3:5432")).await;
    assert_eq!(listed.status(), StatusCode::OK);
    let other = handle_connect(connect_from(elsewhere, "192.168.7.7:6379")).await;
    assert_eq!(other.status(), StatusCode::FORBIDDEN);
}

/// The address this machine uses to reach the network, if it has one.
/// Connecting a UDP socket sends nothing; it only picks the route.
fn own_address() -> Option<std::net::IpAddr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}
