//! The sandbox listener, on the real router and real sockets.
//!
//! A sandboxed agent reaches the proxy through the host gateway, and Docker
//! Desktop delivers that from loopback: by its address it is a program on
//! this machine. The proxy tells it apart by where it arrives. These tests
//! serve one app on two listeners, as `main` does, and pin what differs on
//! the one for sandboxes: a tunnel is held to the allow list whatever the
//! egress mode, and the routes for this machine are refused.
//!
//! The egress policy is process-global, so the tests here run one at a time.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use intutic_proxy::egress_policy::{denied_count, swap_global_policy, EgressMode, EgressPolicy};

/// The egress policy is process-global, so the tests take turns.
static POLICY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A documentation address (RFC 5737): nothing answers there, and the proxy
/// answers a `CONNECT` before it connects.
const ELSEWHERE: &str = "192.0.2.7:443";

async fn serve(app: axum::Router) -> SocketAddr {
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

/// One app on two listeners: the proxy's own, and the one for sandboxes.
async fn build_listeners() -> (SocketAddr, SocketAddr) {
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
    let own = serve(app.clone()).await;
    let sandbox = serve(intutic_proxy::router::for_sandbox(app)).await;
    (own, sandbox)
}

/// Ask for a tunnel. Returns the status line and the body of a refusal.
async fn connect(proxy: SocketAddr, authority: &str) -> (String, String) {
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
    (status, rest)
}

/// `GET path`: the status code and the JSON body.
async fn get(proxy: SocketAddr, path: &str) -> (u16, serde_json::Value) {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .get(format!("http://{proxy}{path}"))
        .send()
        .await
        .expect("the proxy answers");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or_default())
}

fn policy(mode: EgressMode, entries: &[&str]) {
    swap_global_policy(EgressPolicy::from_entries(
        mode,
        entries.iter().map(|e| e.to_string()),
    ));
}

#[tokio::test]
async fn a_tunnel_asked_for_on_the_sandbox_listener_is_held_to_the_allow_list() {
    let _guard = POLICY.lock().await;
    let (own, sandbox) = build_listeners().await;

    // ── The policy as it starts: off, nothing listed ────────────────────────
    policy(EgressMode::Off, &[]);

    // A program on this machine gets its tunnel, as before.
    let (status, _) = connect(own, ELSEWHERE).await;
    assert!(
        status.contains(" 200 "),
        "own listener, policy off: {status}"
    );

    // The same request from the same address, on the sandbox listener, does not.
    let denied_before = denied_count();
    let (status, body) = connect(sandbox, ELSEWHERE).await;
    assert!(
        status.contains(" 403 "),
        "sandbox listener, policy off: {status}"
    );
    assert!(body.contains("denied by Intutic egress policy"), "{body}");
    // The mode is off, so the refusal says which list a sandbox is held to.
    assert!(body.contains("INTUTIC_EGRESS_ALLOW"), "{body}");
    assert_eq!(denied_count(), denied_before + 1, "the refusal is counted");

    // ── Monitor lets a program on this machine through. Not a sandbox. ──────
    policy(EgressMode::Monitor, &[]);
    let (status, _) = connect(own, ELSEWHERE).await;
    assert!(status.contains(" 200 "), "own listener, monitor: {status}");
    let (status, _) = connect(sandbox, ELSEWHERE).await;
    assert!(
        status.contains(" 403 "),
        "sandbox listener, monitor: {status}"
    );

    // ── What the operator lists, the sandbox reaches, in any mode ───────────
    policy(EgressMode::Off, &["192.0.2.0/24"]);
    let (status, _) = connect(sandbox, ELSEWHERE).await;
    assert!(
        status.contains(" 200 "),
        "sandbox listener, address listed: {status}"
    );

    // ── This machine stays out of reach, as on the other listener ───────────
    let (status, _) = connect(sandbox, "127.0.0.1:9").await;
    assert!(status.contains(" 403 "), "sandbox to loopback: {status}");
    // For a program on this machine too, with the way to open it.
    let (status, body) = connect(own, "127.0.0.1:9").await;
    assert!(
        status.contains(" 403 "),
        "own listener to loopback: {status}"
    );
    assert!(body.contains("INTUTIC_EGRESS_ALLOW"), "{body}");
    assert!(!body.contains("own port"), "{body}");
}

#[tokio::test]
async fn the_sandbox_listener_refuses_the_routes_for_this_machine() {
    let _guard = POLICY.lock().await;
    policy(EgressMode::Off, &[]);
    let (own, sandbox) = build_listeners().await;

    for path in ["/intutic/spend", "/intutic/instance", "/intutic/probes"] {
        // `/intutic/probes` answers 503 until the first scheduled run, which
        // this process never makes. It is not a refusal.
        let (status, _) = get(own, path).await;
        assert_ne!(status, 403, "{path} for this machine");
        let (status, body) = get(sandbox, path).await;
        assert_eq!(status, 403, "{path} for a sandbox");
        assert_eq!(body["error"], "loopback only", "{path}");
    }

    // What a sandbox does need still answers.
    let (status, body) = get(sandbox, "/health").await;
    assert_eq!(status, 200);
    assert_eq!(body["service"], "intutic-proxy");

    // The CLI asks the proxy where its sandbox listener is.
    let (_, body) = get(own, "/intutic/egress").await;
    assert!(body["sandbox_port"].is_null(), "none recorded yet: {body}");
    intutic_proxy::listen::set_sandbox_port(sandbox.port());
    let (status, body) = get(own, "/intutic/egress").await;
    assert_eq!(status, 200);
    assert_eq!(body["sandbox_port"], sandbox.port());
    assert_eq!(body["mode"], "off");
}

/// A local service that answers a connection, and nothing more.
async fn local_service() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let _ = stream.write_all(b"a local service").await;
        }
    });
    port
}

/// An operator who tunnels to a local service on purpose lists loopback. That
/// must not make the proxy's own port a target: a request that comes back in
/// through a tunnel arrives from loopback, as this machine's, with every
/// right the sandbox listener withholds.
#[tokio::test]
async fn a_listed_loopback_address_does_not_open_the_proxy_itself() {
    let _guard = POLICY.lock().await;
    let (own, sandbox) = build_listeners().await;
    intutic_proxy::listen::serving(own.port());
    intutic_proxy::listen::serving(sandbox.port());
    // The address, and the name too: a sandbox is held to the list by name.
    policy(EgressMode::Off, &["127.0.0.1", "localhost"]);

    // What the operator opened, the sandbox reaches.
    let service = local_service().await;
    let (status, _) = connect(sandbox, &format!("127.0.0.1:{service}")).await;
    assert!(status.contains(" 200 "), "a listed local service: {status}");

    // The proxy's own listeners, by address or by name, from either listener.
    for (from, label) in [(sandbox, "the sandbox listener"), (own, "the proxy's own")] {
        for target in [
            format!("127.0.0.1:{}", own.port()),
            format!("localhost:{}", own.port()),
            format!("127.0.0.1:{}", sandbox.port()),
        ] {
            let (status, body) = connect(from, &target).await;
            assert!(
                status.contains(" 403 "),
                "{target} asked for on {label}: {status}"
            );
            assert!(body.contains("own port"), "{body}");
            // The address is listed already: saying to list it would not help.
            assert!(!body.contains("INTUTIC_EGRESS_ALLOW"), "{body}");
        }
    }
}

/// Kills the proxy it holds when the test ends, however it ends.
struct Running(std::process::Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The built proxy, started the way `intutic start` starts it, in a home of
/// its own (`name`). Its stderr goes to `err.log` there.
fn built_proxy(name: &str, port: u16, sandbox_listen: &str) -> (Running, std::path::PathBuf) {
    built_proxy_on(name, port, sandbox_listen, None)
}

/// The same, listening on the addresses in `bind` (`INTUTIC_PROXY_BIND`).
fn built_proxy_on(
    name: &str,
    port: u16,
    sandbox_listen: &str,
    bind: Option<&str>,
) -> (Running, std::path::PathBuf) {
    let home = std::env::temp_dir().join(format!("intutic-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_intutic-proxy"));
    command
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
        .env("INTUTIC_SANDBOX_LISTEN", sandbox_listen)
        // An operator who tunnels to a local service lists loopback. Then
        // only the proxy's record of its own ports keeps a tunnel off them.
        .env("INTUTIC_EGRESS_ALLOW", "127.0.0.1")
        .current_dir(&home)
        .stdout(std::process::Stdio::null())
        .stderr(std::fs::File::create(home.join("err.log")).unwrap());
    if let Some(bind) = bind {
        command.env("INTUTIC_PROXY_BIND", bind);
    }
    let child = command.spawn().expect("the proxy binary runs");
    (Running(child), home)
}

/// A port nothing listens on: taken for a moment, then let go.
fn free_port() -> u16 {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    probe.local_addr().unwrap().port()
}

/// Whether the proxy stopped because the port from `free_port` was gone:
/// another process can take it before the proxy binds it. No test here is
/// about that, so a start that ended this way is made again on another port.
fn lost_its_own_port(said: &str) -> bool {
    !said.contains("INTUTIC_SANDBOX_LISTEN")
        && (said.contains("PORT: something already answers")
            || said.contains("Address already in use"))
}

/// The sandbox listener is wired in `main`, which no test above runs.
#[tokio::test]
async fn the_built_proxy_serves_sandboxes_on_their_own_port() {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut started = None;
    'start: for attempt in 0..3 {
        let port = free_port();
        let name = format!("sandbox-listen-{attempt}");
        // Port 0: the proxy has to report the port it got, not the one asked for.
        let (mut running, home) = built_proxy(&name, port, "127.0.0.1:0");
        let own: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
        for _ in 0..240 {
            if running.0.try_wait().unwrap().is_some() {
                break;
            }
            if client
                .get(format!("http://{own}/health"))
                .send()
                .await
                .is_ok()
            {
                started = Some((running, home, port, own));
                break 'start;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let said = std::fs::read_to_string(home.join("err.log")).unwrap_or_default();
        assert!(
            lost_its_own_port(&said),
            "the proxy did not come up on {own}: {said}"
        );
        let _ = std::fs::remove_dir_all(&home);
    }
    let (running, home, port, own) = started.expect("no port for the proxy in three tries");

    let (_, status) = get(own, "/intutic/egress").await;
    let sandbox_port = status["sandbox_port"].as_u64().expect("a sandbox port");
    assert!(
        sandbox_port > 0 && sandbox_port != u64::from(port),
        "{status}"
    );
    let sandbox: SocketAddr = format!("127.0.0.1:{sandbox_port}").parse().unwrap();

    let (status, _) = get(own, "/intutic/spend").await;
    assert_eq!(status, 200, "/intutic/spend for this machine");
    let (status, _) = get(sandbox, "/intutic/spend").await;
    assert_eq!(status, 403, "/intutic/spend for a sandbox");
    let (status, _) = connect(sandbox, ELSEWHERE).await;
    assert!(status.contains(" 403 "), "a sandbox's tunnel: {status}");

    // Loopback is listed, so this is `main` recording the ports it serves:
    // without that record, each of these opens a tunnel into the proxy.
    for from in [own, sandbox] {
        for target in [u64::from(port), sandbox_port] {
            let (status, body) = connect(from, &format!("127.0.0.1:{target}")).await;
            assert!(
                status.contains(" 403 "),
                "the proxy's port {target} asked for on {from}: {status}"
            );
            assert!(body.contains("own port"), "{body}");
        }
    }

    drop(running);
    let _ = std::fs::remove_dir_all(&home);
}

/// How the built proxy ended, and what it said on stderr; `None` while it is
/// still running a minute on.
async fn ended(
    running: &mut Running,
    home: &std::path::Path,
) -> (Option<std::process::ExitStatus>, String) {
    let mut exit = None;
    for _ in 0..240 {
        exit = running.0.try_wait().unwrap();
        if exit.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let said = std::fs::read_to_string(home.join("err.log")).unwrap_or_default();
    (exit, said)
}

/// macOS lets a second program listen on 127.0.0.1 of a port another holds on
/// every interface, and then hands it that program's loopback connections.
/// Linux refuses the bind. Either way the proxy stops and says why: in the
/// words of its own check, which on Linux is all that tells the check from
/// the refused bind.
#[tokio::test]
async fn the_built_proxy_does_not_take_a_sandbox_port_another_program_answers_on() {
    let holder = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
    let taken = holder.local_addr().unwrap().port();
    let mut last = None;
    for attempt in 0..3 {
        let name = format!("sandbox-taken-{attempt}");
        let (mut running, home) = built_proxy(&name, free_port(), &format!("127.0.0.1:{taken}"));
        let (exit, said) = ended(&mut running, &home).await;
        drop(running);
        let _ = std::fs::remove_dir_all(&home);
        let again = lost_its_own_port(&said);
        last = Some((exit, said));
        if !again {
            break;
        }
    }
    let (exit, said) = last.unwrap();
    let exit = exit.expect("the proxy went on to serve on a port another program holds");
    assert!(!exit.success(), "{exit}");
    assert!(
        said.contains("INTUTIC_SANDBOX_LISTEN: something already answers"),
        "{said}"
    );

    drop(holder);
}

/// The same for the proxy's own port: every harness on this machine sends its
/// model calls there, and they would stop reaching the program that had it.
#[tokio::test]
async fn the_built_proxy_does_not_take_its_own_port_from_another_program() {
    let holder = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
    let taken = holder.local_addr().unwrap().port();
    let (mut running, home) = built_proxy("own-taken", taken, "127.0.0.1:0");

    let (exit, said) = ended(&mut running, &home).await;
    let exit = exit.expect("the proxy went on to serve on a port another program holds");
    assert!(!exit.success(), "{exit}");
    assert!(said.contains("already answers"), "{said}");

    drop(holder);
    let _ = std::fs::remove_dir_all(&home);
}

/// On every interface the sandbox listener can share a port with the proxy's
/// own on loopback (macOS allows it), and a sandbox that arrives from
/// loopback would then land on the proxy's own listener, unmarked.
#[tokio::test]
async fn the_built_proxy_does_not_put_the_sandbox_listener_on_its_own_port() {
    let port = free_port();
    let (mut running, home) = built_proxy("sandbox-own-port", port, &format!("0.0.0.0:{port}"));

    let (exit, said) = ended(&mut running, &home).await;
    let exit = exit.expect("the proxy went on to serve sandboxes on its own port");
    assert!(!exit.success(), "{exit}");
    assert!(said.contains("is the proxy's own port"), "{said}");

    drop(running);
    let _ = std::fs::remove_dir_all(&home);
}

/// Every address is asked before any is bound. Asked one at a time as they
/// were opened, loopback after `::` was answered by the proxy's own listener
/// and so was not asked at all: with another program on every IPv4 interface
/// of the port, macOS then gave the proxy that program's loopback connections.
#[tokio::test]
async fn the_built_proxy_asks_every_address_before_it_listens_on_any() {
    let holder = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
    let taken = holder.local_addr().unwrap().port();
    let (mut running, home) = built_proxy_on(
        "bind-list-taken",
        taken,
        "127.0.0.1:0",
        Some("::,127.0.0.1"),
    );

    let (exit, said) = ended(&mut running, &home).await;
    let exit = exit.expect("the proxy went on to serve on a port another program holds");
    assert!(!exit.success(), "{exit}");
    assert!(
        said.contains(&format!(
            "PORT: something already answers on 127.0.0.1:{taken}"
        )),
        "{said}"
    );

    drop(holder);
    drop(running);
    let _ = std::fs::remove_dir_all(&home);
}
