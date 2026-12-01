//! tls_mitm.rs — HTTP CONNECT tunnel handler with selective TLS interception.
//!
//! When the proxy receives an HTTP CONNECT request:
//!   - AI provider hostname → TLS MITM (terminate, inspect via governance pipeline, re-encrypt)
//!   - All other hosts     → transparent TCP tunnel (no inspection)
//!
//! Safety invariant: we NEVER inspect non-AI traffic. The hostname_filter
//! module defines the strict allowlist. Fail-closed: if MITM setup fails,
//! we return 502 Bad Gateway.

use anyhow::Result;
use axum::{
    body::Body,
    http::{Request, Response, StatusCode},
};
use hyper_util::rt::TokioIo;
use std::sync::Arc;
use tokio::net::TcpStream;
use tokio_rustls::TlsAcceptor;
use tracing::{debug, error, info};

use crate::ca_manager::{ensure_ca_exists, sign_cert_for_host};
use crate::credential::{RequestCredential, VirtualKey};
use crate::egress_policy::{
    global_policy, record_denied, record_would_deny, EgressDecision, EgressPolicy,
};
use crate::listen::{
    intercepted_pipe, is_intercepted_pipe, is_local_client, is_loopback_peer, listener_open,
};
use crate::proxy::{authenticate_virtual_key, AppState, KeyCheck};

/// Whether a `CONNECT` may open a tunnel, before its key (if any) is checked.
#[derive(Debug, PartialEq, Eq)]
pub enum ConnectAdmission {
    /// From this machine.
    Allow,
    /// From another machine, on a listener opened to it, carrying this key:
    /// admitted once the key authenticates.
    Authenticate(VirtualKey),
    /// Refused with this status and message.
    Refuse(StatusCode, &'static str),
}

/// Who may open a `CONNECT` tunnel. With the egress policy off (the default)
/// a tunnel reaches any host, so an unauthenticated tunnel for any peer that
/// can reach the port is an open proxy.
///
/// - `peer` unknown: refused, since nothing says it is this machine.
/// - This machine: allowed, as before.
/// - Another machine: refused unless the listener was opened beyond loopback
///   (`INTUTIC_PROXY_BIND`, or a gateway) AND the request carries an Intutic
///   key in `Proxy-Authorization` (`Bearer vk_…`, or Basic with the key as
///   user name or password), which the caller then authenticates as a gateway
///   request is.
/// - A chaos repetition's own sandbox, which is another machine to a proxy on
///   a Linux host: allowed when it presents `run_token`, the token the runner
///   gave this proxy and that sandbox ([`crate::chaos::Chaos::tunnel_token`]).
///   `None` outside a chaos run, so nothing but an Intutic key is accepted.
pub fn connect_admission(
    peer: Option<std::net::IpAddr>,
    listener_open: bool,
    proxy_authorization: Option<&str>,
    run_token: Option<&str>,
) -> ConnectAdmission {
    let Some(peer) = peer else {
        return ConnectAdmission::Refuse(StatusCode::FORBIDDEN, "peer address unknown");
    };
    if is_loopback_peer(peer) {
        return ConnectAdmission::Allow;
    }
    if !listener_open {
        return ConnectAdmission::Refuse(
            StatusCode::FORBIDDEN,
            "CONNECT is accepted only from this machine",
        );
    }
    let presented = proxy_authorization
        .map(proxy_credentials)
        .unwrap_or_default();
    if let Some(token) = run_token {
        let matches =
            |c: &String| crate::store::valkey::constant_time_eq(c.as_bytes(), token.as_bytes());
        if presented.iter().any(matches) {
            return ConnectAdmission::Allow;
        }
    }
    let key = presented
        .iter()
        .find_map(|c| RequestCredential::classify(c).virtual_key().cloned());
    match key {
        Some(key) => ConnectAdmission::Authenticate(key),
        None => ConnectAdmission::Refuse(
            StatusCode::PROXY_AUTHENTICATION_REQUIRED,
            "CONNECT from another machine needs an Intutic key in Proxy-Authorization",
        ),
    }
}

/// The credentials in a `Proxy-Authorization` value: the token of `Bearer …`,
/// or the user name and password of `Basic` (what a client builds from a
/// proxy URL such as `http://vk_…@host:4000`). Empty for anything else.
fn proxy_credentials(header: &str) -> Vec<String> {
    use base64::Engine;
    let Some((scheme, value)) = header.trim().split_once(' ') else {
        return Vec::new();
    };
    let value = value.trim();
    if scheme.eq_ignore_ascii_case("bearer") {
        return vec![value.to_string()];
    }
    if !scheme.eq_ignore_ascii_case("basic") {
        return Vec::new();
    }
    let decoded = base64::engine::general_purpose::STANDARD.decode(value);
    let Some(text) = decoded.ok().and_then(|bytes| String::from_utf8(bytes).ok()) else {
        return Vec::new();
    };
    let (user, pass) = text.split_once(':').unwrap_or((text.as_str(), ""));
    vec![user.to_string(), pass.to_string()]
}

/// Apply [`connect_admission`] to a `CONNECT`, authenticating its key when it
/// carries one. `None` admits it; `Some` is the refusal to send.
pub fn admit_connect<'a>(
    state: &'a AppState,
    req: &Request<Body>,
) -> impl std::future::Future<Output = Option<Response<Body>>> + Send + 'a {
    // Read out before the future: the request body is not `Sync`, so the
    // future must not hold the request.
    let peer = req
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0);
    let auth = req
        .headers()
        .get("proxy-authorization")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    async move { admit(state, peer, auth.as_deref()).await }
}

async fn admit(
    state: &AppState,
    peer: Option<std::net::SocketAddr>,
    auth: Option<&str>,
) -> Option<Response<Body>> {
    let refuse = |status: StatusCode, msg: &str| {
        tracing::warn!(peer = ?peer, %status, "CONNECT refused: {msg}");
        let mut response = Response::builder().status(status);
        if status == StatusCode::PROXY_AUTHENTICATION_REQUIRED {
            response = response.header("proxy-authenticate", "Basic realm=\"intutic\"");
        }
        Some(
            response
                .body(Body::from(format!("{status}: {msg}")))
                .unwrap(),
        )
    };
    // A `CONNECT` sent inside an intercepted tunnel reaches this listener from
    // loopback, through the proxy's own pipe. It is not this machine asking,
    // and a provider's API has no use for a tunnel.
    if peer.is_some_and(is_intercepted_pipe) {
        return refuse(
            StatusCode::FORBIDDEN,
            "CONNECT is not accepted inside an intercepted tunnel",
        );
    }
    let run_token = crate::chaos::active().and_then(|chaos| chaos.tunnel_token());
    let peer = peer.map(|addr| addr.ip());
    match connect_admission(peer, listener_open(), auth, run_token) {
        ConnectAdmission::Allow => None,
        ConnectAdmission::Refuse(status, msg) => refuse(status, msg),
        ConnectAdmission::Authenticate(key) => match authenticate_virtual_key(state, &key).await {
            KeyCheck::Valid => None,
            KeyCheck::Invalid => refuse(
                StatusCode::PROXY_AUTHENTICATION_REQUIRED,
                "the Intutic key in Proxy-Authorization is invalid, expired or revoked",
            ),
            KeyCheck::Unverifiable => refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "the Intutic key could not be checked against the control plane; retry shortly",
            ),
        },
    }
}

/// Handle an HTTP CONNECT request.
///
/// Upgrades the connection to a raw TCP tunnel. If the target hostname
/// is an AI provider, performs TLS MITM to inspect the request.
/// Otherwise, acts as a transparent passthrough.
pub async fn handle_connect(mut req: Request<Body>) -> Response<Body> {
    let (host, port) = match req.uri().authority() {
        Some(a) => {
            let host = a.host().to_string();
            let port = a.port_u16().unwrap_or(443);
            (host, port)
        }
        None => {
            error!("CONNECT request missing authority");
            return bad_gateway("Missing authority in CONNECT request");
        }
    };

    let target = format!("{}:{}", host, port);

    // L1 egress decision. AI hosts → MITM (unchanged); allowed
    // hosts → tunnel; denied hosts (Enforce) → 403 with no tunnel opened.
    // A client on another machine: admitted by its key, or a chaos run's
    // sandbox by its token. With no peer on the request the router did not
    // route it, and it is treated as this machine's.
    let remote = req
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .is_some_and(|info| !is_local_client(info.0));

    // One snapshot of the policy, and one answer to where the client is, for
    // the decision and for both address checks below.
    let rules = TunnelRules {
        policy: global_policy(),
        remote,
    };
    let decision = rules.policy.decide(&host, port);
    let should_mitm = matches!(decision, EgressDecision::Mitm);

    match decision {
        EgressDecision::Mitm => {
            info!(host = %host, "MITM: intercepting AI provider TLS connection");
        }
        EgressDecision::Allow => {
            debug!(host = %host, "Passthrough: transparent TCP tunnel");
        }
        EgressDecision::WouldDeny => {
            // Monitor mode: let it through, but make the blast radius visible.
            record_would_deny();
            tracing::warn!(
                action = "egress_would_deny",
                host = %host,
                port = %port,
                "Egress MONITOR: connection would be denied under Enforce — tunnelling and logging"
            );
        }
        EgressDecision::Deny => {
            record_denied();
            tracing::warn!(
                action = "egress_denied",
                host = %host,
                port = %port,
                "Egress ENFORCE: connection denied — host not on the allow policy"
            );
            return forbidden(&host);
        }
    }

    // A tunnel to this machine or its link is refused in every mode, and so
    // is one into the private network for a client on another machine,
    // unless the operator listed the address. Answered here when the target
    // says so itself; a name is checked once resolved, in the tunnel below.
    // An intercepted host is not a target the proxy connects to.
    if !should_mitm && rules.refused_before_lookup(&host) {
        record_denied();
        tracing::warn!(
            action = "egress_denied_local",
            host = %host,
            port = %port,
            remote,
            "Egress: tunnel refused — the target is this machine, its link, or a private network a remote client may not reach"
        );
        return forbidden_local(&host);
    }

    // Chaos egress faults, only on a CONNECT the policy above let through: a
    // denied host was answered already and never reaches a fault. See
    // `Chaos::apply_connect` for why a credential fault on an opaque tunnel
    // refuses the CONNECT instead of answering inside it.
    if let Some(chaos) = crate::chaos::active() {
        if let Some(refusal) = chaos.apply_connect(&host, should_mitm) {
            return refusal;
        }
    }

    // Take the upgrade before answering: hyper hands the connection over once
    // the 200 below is written, to whoever holds this.
    let on_upgrade = hyper::upgrade::on(&mut req);
    drop(req);

    // Send 200 Connection Established to the client.
    //
    // Not `Body::empty()`. axum's router adds `content-length` to every
    // response whose body has an exact size, `0` for an empty one, and hyper
    // refuses a 2xx answer to CONNECT that carries one (RFC 9110 §9.3.6): it
    // drops the connection without writing anything, and the upgrade above is
    // cancelled. A body of unknown size gets no `content-length`; it ends at
    // once, so nothing follows the status line.
    let response = Response::builder()
        .status(StatusCode::OK)
        .body(Body::from_stream(futures_util::stream::empty::<
            Result<axum::body::Bytes, std::io::Error>,
        >()))
        .unwrap();

    // Spawn the tunnel in the background using hyper's upgrade mechanism
    tokio::spawn(async move {
        match on_upgrade.await {
            Ok(upgraded) => {
                let client_io = TokioIo::new(upgraded);
                if should_mitm {
                    if let Err(e) = run_mitm_tunnel(client_io, &host).await {
                        tracing::warn!(host = %host, err = %e, "MITM tunnel error");
                    }
                } else {
                    // Connect to the upstream server for transparent passthrough,
                    // at the addresses that were checked and no others.
                    let resolved: Vec<std::net::SocketAddr> = match tokio::net::lookup_host(&target)
                        .await
                    {
                        Ok(addrs) => addrs.collect(),
                        Err(e) => {
                            error!(target = %target, err = %e, "Failed to resolve upstream during passthrough");
                            return;
                        }
                    };
                    let addrs = rules.addrs(resolved.iter().copied());
                    if addrs.is_empty() && !resolved.is_empty() {
                        record_denied();
                        tracing::warn!(
                            action = "egress_denied_local",
                            host = %host,
                            port = %port,
                            remote,
                            "Egress: tunnel closed — the host resolves to this machine, its link, or a private network a remote client may not reach"
                        );
                        return;
                    }
                    match TcpStream::connect(&addrs[..]).await {
                        Ok(upstream) => {
                            let (mut client_read, mut client_write) = tokio::io::split(client_io);
                            let (mut upstream_read, mut upstream_write) =
                                tokio::io::split(upstream);
                            let client_to_upstream =
                                tokio::io::copy(&mut client_read, &mut upstream_write);
                            let upstream_to_client =
                                tokio::io::copy(&mut upstream_read, &mut client_write);
                            let _ = tokio::try_join!(client_to_upstream, upstream_to_client);
                        }
                        Err(e) => {
                            error!(target = %target, err = %e, "Failed to connect to upstream during passthrough");
                        }
                    }
                }
            }
            Err(e) => {
                error!("Failed to upgrade CONNECT request: {}", e);
            }
        }
    });

    response
}

/// Perform TLS MITM for an AI provider connection.
///
/// Terminates the client's TLS, signs a fresh cert for the hostname,
/// and pipes the decrypted connection to the local proxy HTTP listener.
async fn run_mitm_tunnel(
    client_io: TokioIo<hyper::upgrade::Upgraded>,
    hostname: &str,
) -> Result<()> {
    // 1. Load CA keypair
    let ca = ensure_ca_exists().await?;

    // 2. Sign a leaf cert for this hostname
    let signed = sign_cert_for_host(&ca, hostname)?;

    // 3. Parse certificate and private key from PEM bytes
    let mut cert_reader = std::io::Cursor::new(signed.cert_pem.as_bytes());
    let certs = rustls_pemfile::certs(&mut cert_reader).collect::<Result<Vec<_>, _>>()?;

    let mut key_reader = std::io::Cursor::new(signed.key_pem.as_bytes());
    let key = rustls_pemfile::private_key(&mut key_reader)?
        .ok_or_else(|| anyhow::anyhow!("No private key found"))?;

    // 4. Build ServerConfig using rustls 0.23 (requires default crypto provider)
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();

    let server_config = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)?;

    let acceptor = TlsAcceptor::from(Arc::new(server_config));

    // 5. Accept TLS connection from client (upgraded socket)
    let client_tls = acceptor.accept(client_io).await?;

    // 6. Connect to our local HTTP server loopback address
    let local_port = std::env::var("PORT")
        .unwrap_or_else(|_| "4000".to_string())
        .parse::<u16>()
        .unwrap_or(4000);
    let local_addr = format!("127.0.0.1:{}", local_port);
    let local_stream = TcpStream::connect(local_addr).await?;
    // Known before a byte goes through: what arrives from this address is the
    // tunnel's client, not this machine. Forgotten when the tunnel ends.
    let _pipe = intercepted_pipe(local_stream.local_addr()?);

    // 7. Pipe decrypted client_tls and local_stream bidirectionally
    let (mut client_read, mut client_write) = tokio::io::split(client_tls);
    let (mut local_read, mut local_write) = tokio::io::split(local_stream);

    let client_to_local = tokio::io::copy(&mut client_read, &mut local_write);
    let local_to_client = tokio::io::copy(&mut local_read, &mut client_write);

    tokio::select! {
        res = client_to_local => {
            if let Err(e) = res {
                debug!("MITM client-to-local closed with error: {}", e);
            }
        }
        res = local_to_client => {
            if let Err(e) = res {
                debug!("MITM local-to-client closed with error: {}", e);
            }
        }
    }

    info!(
        hostname = %hostname,
        "TLS MITM: intercepted AI provider request — governance pipeline applied"
    );

    Ok(())
}

fn bad_gateway(msg: &str) -> Response<Body> {
    Response::builder()
        .status(StatusCode::BAD_GATEWAY)
        .body(Body::from(format!("502 Bad Gateway: {}", msg)))
        .unwrap()
}

/// Refuse a CONNECT whose target the egress policy denies. 403 rather than a
/// silent tunnel close, so the client sees a governance decision, not a network
/// error it might retry around.
/// The addresses a `CONNECT` host names without any lookup: an IP literal, or
/// both loopback addresses for `localhost` and its subdomains, which are
/// loopback by definition (RFC 6761). Empty for every other name.
fn named_addresses(host: &str) -> Vec<std::net::IpAddr> {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse() {
        return vec![ip];
    }
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    if name == "localhost" || name.ends_with(".localhost") {
        return vec![
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ];
    }
    Vec::new()
}

/// What a passthrough tunnel may reach: the egress policy, and whether the
/// client is on another machine. One value for the check made before the
/// lookup and the one made after it, so the two cannot be asked differently.
struct TunnelRules {
    policy: Arc<EgressPolicy>,
    remote: bool,
}

impl TunnelRules {
    /// Whether the target is refused before any lookup: it names its
    /// addresses itself and the policy refuses every one. A `localhost` with
    /// one loopback address listed goes on to the lookup, which holds it to
    /// that address.
    fn refused_before_lookup(&self, host: &str) -> bool {
        let named = named_addresses(host);
        !named.is_empty()
            && named
                .iter()
                .all(|ip| self.policy.refuses_target(*ip, self.remote))
    }

    /// The addresses the tunnel may connect to: those of `resolved` the
    /// policy does not refuse. The tunnel connects to these and no others, so
    /// a name pointed at a refused address does not get past a check made on
    /// the name.
    fn addrs(
        &self,
        resolved: impl Iterator<Item = std::net::SocketAddr>,
    ) -> Vec<std::net::SocketAddr> {
        resolved
            .filter(|addr| !self.policy.refuses_target(addr.ip(), self.remote))
            .collect()
    }
}

fn forbidden_local(host: &str) -> Response<Body> {
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .body(Body::from(format!(
            "403 Forbidden: a tunnel to {host} is refused, because it is this machine, a \
             link-local address, or a private network address asked for from another machine. \
             To allow it, add the address to INTUTIC_EGRESS_ALLOW"
        )))
        .unwrap()
}

fn forbidden(host: &str) -> Response<Body> {
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .body(Body::from(format!(
            "403 Forbidden: egress to {host} is denied by Intutic egress policy"
        )))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::{connect_admission, ConnectAdmission};
    use crate::hostname_filter::is_ai_provider_host;
    use axum::http::StatusCode;
    use base64::Engine;

    fn ip(s: &str) -> Option<std::net::IpAddr> {
        Some(s.parse().unwrap())
    }

    fn vk() -> String {
        ["vk_", "0123456789abcdef0123456789abcdef"].concat()
    }

    fn refused_with(a: ConnectAdmission) -> StatusCode {
        match a {
            ConnectAdmission::Refuse(status, _) => status,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn connect_from_this_machine_is_allowed() {
        for peer in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            assert_eq!(
                connect_admission(ip(peer), false, None, None),
                ConnectAdmission::Allow
            );
            assert_eq!(
                connect_admission(ip(peer), true, None, None),
                ConnectAdmission::Allow
            );
        }
    }

    #[test]
    fn connect_from_the_network_is_refused_on_a_listener_not_opened() {
        let bearer = format!("Bearer {}", vk());
        let status = refused_with(connect_admission(
            ip("192.168.1.42"),
            false,
            Some(&bearer),
            None,
        ));
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[test]
    fn connect_from_the_network_without_a_key_is_refused_on_an_opened_listener() {
        assert_eq!(
            refused_with(connect_admission(ip("10.0.0.5"), true, None, None)),
            StatusCode::PROXY_AUTHENTICATION_REQUIRED
        );
        let provider = ["Bearer sk-ant-", "api03-", "fixture"].concat();
        assert_eq!(
            refused_with(connect_admission(
                ip("10.0.0.5"),
                true,
                Some(&provider),
                None
            )),
            StatusCode::PROXY_AUTHENTICATION_REQUIRED
        );
    }

    #[test]
    fn connect_from_the_network_with_a_key_on_an_opened_listener_is_authenticated() {
        let bearer = format!("Bearer {}", vk());
        let basic_user = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("{}:", vk()))
        );
        let basic_pass = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("me:{}", vk()))
        );
        for header in [bearer, basic_user, basic_pass] {
            match connect_admission(ip("10.0.0.5"), true, Some(&header), None) {
                ConnectAdmission::Authenticate(key) => assert_eq!(key.as_str(), vk()),
                other => panic!("{header}: expected Authenticate, got {other:?}"),
            }
        }
    }

    // On a Linux host a chaos repetition's sandbox reaches its proxy over the
    // Docker bridge, so it is not a loopback peer, and a standalone proxy has
    // nothing to check an Intutic key against. The runner gives the proxy and
    // the sandbox one token for that repetition.
    #[test]
    fn a_chaos_run_admits_its_own_sandbox_by_the_run_token() {
        // Thirty-two of one letter: long enough, and nothing like a credential.
        let token = "t".repeat(32);
        let token = token.as_str();
        let basic = |user: &str, pass: &str| {
            format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}"))
            )
        };
        let sandbox = ip("172.17.0.2");
        assert_eq!(
            connect_admission(sandbox, true, Some(&basic("chaos", token)), Some(token)),
            ConnectAdmission::Allow
        );

        // Another token, none at all, or a token when no chaos run is active.
        // The same length, one character off.
        let other = format!("{}X", &token[..31]);
        let other = other.as_str();
        for (auth, run_token) in [
            (Some(basic("chaos", other)), Some(token)),
            (None, Some(token)),
            (Some(basic("chaos", token)), None),
        ] {
            assert_eq!(
                refused_with(connect_admission(sandbox, true, auth.as_deref(), run_token)),
                StatusCode::PROXY_AUTHENTICATION_REQUIRED
            );
        }
        // And never on a listener that was not opened to other machines.
        assert_eq!(
            refused_with(connect_admission(
                sandbox,
                false,
                Some(&basic("chaos", token)),
                Some(token)
            )),
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn a_run_token_does_not_stop_an_intutic_key_from_being_checked() {
        let bearer = format!("Bearer {}", vk());
        match connect_admission(
            ip("10.0.0.5"),
            true,
            Some(&bearer),
            Some("t".repeat(32).as_str()),
        ) {
            ConnectAdmission::Authenticate(key) => assert_eq!(key.as_str(), vk()),
            other => panic!("expected Authenticate, got {other:?}"),
        }
    }

    #[test]
    fn connect_with_no_known_peer_is_refused() {
        assert_eq!(
            refused_with(connect_admission(None, true, None, None)),
            StatusCode::FORBIDDEN
        );
    }

    // `localhost` is whichever loopback address it resolves to. With one of
    // the two listed it is not refused here: the lookup decides, per address.
    #[test]
    fn a_target_is_refused_before_lookup_only_when_every_address_it_names_is() {
        use crate::egress_policy::{EgressMode, EgressPolicy};
        let rules = |entries: &[&str], remote| super::TunnelRules {
            policy: std::sync::Arc::new(EgressPolicy::from_entries(
                EgressMode::Off,
                entries.iter().map(|e| e.to_string()),
            )),
            remote,
        };
        let off = rules(&[], false);
        for host in [
            "127.0.0.1",
            "[::1]",
            "localhost",
            "app.localhost",
            "LOCALHOST.",
            "169.254.169.254",
        ] {
            assert!(off.refused_before_lookup(host), "{host}");
        }
        for host in ["example.com", "localhost.example.com", "192.0.2.1"] {
            assert!(!off.refused_before_lookup(host), "{host}");
        }

        let v6_only = rules(&["::1"], false);
        assert!(!v6_only.refused_before_lookup("localhost"));
        assert!(!v6_only.refused_before_lookup("[::1]"));
        assert!(v6_only.refused_before_lookup("127.0.0.1"));
    }

    // The check is made on what a name resolves to, and the tunnel connects
    // to what was checked: a name pointed at a refused address gets nowhere.
    #[test]
    fn a_tunnel_connects_only_to_addresses_the_policy_does_not_refuse() {
        use crate::egress_policy::{EgressMode, EgressPolicy};
        let addr = |s: &str| s.parse::<std::net::SocketAddr>().unwrap();
        let rules = |entries: &[&str], remote| super::TunnelRules {
            policy: std::sync::Arc::new(EgressPolicy::from_entries(
                EgressMode::Off,
                entries.iter().map(|e| e.to_string()),
            )),
            remote,
        };
        let here = rules(&[], false);

        let public = vec![addr("93.184.216.34:443"), addr("[2606:2800:220:1::1]:443")];
        assert_eq!(here.addrs(public.iter().copied()), public);

        // A name with one record here and one elsewhere reaches only elsewhere.
        let mixed = [addr("127.0.0.1:443"), addr("93.184.216.34:443")];
        assert_eq!(
            here.addrs(mixed.into_iter()),
            vec![addr("93.184.216.34:443")]
        );
        let local = [
            addr("127.0.0.1:8080"),
            addr("[::1]:8080"),
            addr("169.254.169.254:80"),
        ];
        assert!(here.addrs(local.into_iter()).is_empty());
        assert_eq!(
            rules(&["127.0.0.1"], false).addrs(local.into_iter()),
            vec![addr("127.0.0.1:8080")]
        );

        // A name that resolves into the private network reaches nothing there
        // for a client on another machine, and what it always did for one here.
        let neighbours = [addr("10.1.2.3:5432"), addr("93.184.216.34:443")];
        let elsewhere = rules(&[], true);
        assert_eq!(
            elsewhere.addrs(neighbours.into_iter()),
            vec![addr("93.184.216.34:443")]
        );
        assert_eq!(here.addrs(neighbours.into_iter()), neighbours.to_vec());
        assert!(elsewhere.refused_before_lookup("10.1.2.3"));
        assert!(!here.refused_before_lookup("10.1.2.3"));
        // The same range, once the operator has named it.
        assert_eq!(
            rules(&["10.0.0.0/8"], true).addrs(neighbours.into_iter()),
            neighbours.to_vec()
        );
    }

    #[test]
    fn test_ai_host_gets_mitm() {
        assert!(is_ai_provider_host("api.anthropic.com"));
        assert!(is_ai_provider_host("api.openai.com"));
        assert!(is_ai_provider_host("api2.cursor.sh"));
    }

    #[test]
    fn test_non_ai_host_passes_through() {
        assert!(!is_ai_provider_host("google.com"));
        assert!(!is_ai_provider_host("github.com"));
    }
}
