//! listen.rs — the addresses the proxy listens on, and whether a peer that is
//! not this machine may use it.
//!
//! A local proxy listens on loopback only. Listening on every interface made
//! it an open `CONNECT` tunnel for anyone on the same network, because the
//! egress policy is off by default and tunnels every host it does not
//! intercept. `INTUTIC_PROXY_BIND` opens it to other addresses on purpose: a
//! container image or a shared gateway, where the clients are elsewhere by
//! design.

use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Mutex, OnceLock, RwLock};

/// The addresses to listen on, from `INTUTIC_PROXY_BIND` (`value`): a
/// comma-separated list of IP addresses. Unset or blank, a proxy with the
/// gateway front door on (`INTUTIC_GATEWAY_REQUIRE_VK`, every caller holds a
/// virtual key) listens on every interface, and any other proxy on loopback.
pub fn resolve_bind(value: Option<&str>, gateway: bool) -> Result<Vec<IpAddr>, String> {
    let value = value.map(str::trim).unwrap_or("");
    if value.is_empty() {
        let ip = if gateway {
            Ipv4Addr::UNSPECIFIED
        } else {
            Ipv4Addr::LOCALHOST
        };
        return Ok(vec![IpAddr::V4(ip)]);
    }
    let mut addrs = Vec::new();
    for part in value.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let ip: IpAddr = part.parse().map_err(|_| {
            format!(
                "INTUTIC_PROXY_BIND: `{part}` is not an IP address. Give one or more, \
                 comma-separated: 127.0.0.1 (this machine only), 0.0.0.0 (every interface), \
                 or a specific interface's address"
            )
        })?;
        if !addrs.contains(&ip) {
            addrs.push(ip);
        }
    }
    if addrs.is_empty() {
        return Err("INTUTIC_PROXY_BIND names no address".to_string());
    }
    Ok(addrs)
}

/// Why the proxy could not listen on `addr`, named in `setting`, for whoever
/// started it. `bound` is what this proxy already listens on. When the port
/// is in use, one of those has the same port and one of the two covers the
/// other ([`covers`]), the list is the cause and the message says so: the
/// system's "address already in use" alone reads as another program having
/// the port. Any other failure, such as an address this machine does not
/// hold, is not the list's doing.
pub fn cannot_listen(
    setting: &str,
    addr: SocketAddr,
    error: &std::io::Error,
    bound: &[SocketAddr],
) -> String {
    let own = bound.iter().find(|other| {
        error.kind() == std::io::ErrorKind::AddrInUse
            && addr.port() != 0
            && other.port() == addr.port()
            && (covers(other.ip(), addr.ip()) || covers(addr.ip(), other.ip()))
    });
    match own {
        Some(other) => format!(
            "{setting}: cannot listen on {addr}: {error}. This proxy already listens on \
             {other}, from the same list of addresses, and one of the two covers the other: \
             name an every-interface address alone"
        ),
        None => format!("{setting}: cannot listen on {addr}: {error}"),
    }
}

/// Whether a listener on `any` already answers for `other`: an
/// every-interface address does for the addresses of its own family, and
/// `::` for IPv4 too wherever a listener on it is not IPv6-only by default,
/// which is everywhere but Windows.
pub fn covers(any: IpAddr, other: IpAddr) -> bool {
    match (any, other) {
        (IpAddr::V4(any), IpAddr::V4(_)) => any.is_unspecified(),
        (IpAddr::V6(any), IpAddr::V6(_)) => any.is_unspecified(),
        (IpAddr::V6(any), IpAddr::V4(_)) => any.is_unspecified() && !cfg!(windows),
        (IpAddr::V4(_), IpAddr::V6(_)) => false,
    }
}

/// Whether listening on `addrs` lets peers other than this machine connect.
pub fn is_open(addrs: &[IpAddr]) -> bool {
    addrs.iter().any(|ip| !ip.is_loopback())
}

static LISTENER_OPEN: OnceLock<bool> = OnceLock::new();

/// Record, once at startup, whether the listener was opened beyond loopback.
pub fn set_listener_open(open: bool) {
    let _ = LISTENER_OPEN.set(open);
}

/// Whether the listener was opened beyond loopback. `false` until
/// [`set_listener_open`] runs, so a proxy that never set it treats every
/// non-loopback peer as unexpected.
pub fn listener_open() -> bool {
    LISTENER_OPEN.get().copied().unwrap_or(false)
}

/// Marks a request that arrived on the sandbox listener
/// (`INTUTIC_SANDBOX_LISTEN`).
///
/// A sandboxed agent reaches the proxy through the host gateway, and Docker
/// Desktop delivers that from loopback, so by its address it is a program on
/// this machine. Where it arrives tells them apart: the sandbox's firewall
/// lets it reach this listener's port and no other. A request that carries
/// this mark gets a tunnel only to a host on the egress allow list, whatever
/// the egress mode, and none of the routes that are for this machine only.
#[derive(Clone, Copy, Debug)]
pub struct FromSandbox;

/// Where to listen for sandboxes, from `INTUTIC_SANDBOX_LISTEN` (`value`): a
/// comma-separated list of `ip:port`. Unset or blank, nowhere.
pub fn resolve_sandbox_listen(value: Option<&str>) -> Result<Vec<SocketAddr>, String> {
    let value = value.map(str::trim).unwrap_or("");
    let mut addrs = Vec::new();
    for part in value.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let addr: SocketAddr = part.parse().map_err(|_| {
            format!(
                "INTUTIC_SANDBOX_LISTEN: `{part}` is not an address and a port. Give one or \
                 more, comma-separated, such as 127.0.0.1:4001"
            )
        })?;
        if !addrs.contains(&addr) {
            addrs.push(addr);
        }
    }
    if addrs.is_empty() && !value.is_empty() {
        return Err("INTUTIC_SANDBOX_LISTEN names no address".to_string());
    }
    Ok(addrs)
}

/// Whether something already accepts connections on `addr`, asked before the
/// proxy listens there. macOS lets a second program listen on one address of
/// a port another holds on every interface, and then hands it that program's
/// connections to that address; Linux refuses the bind. An every-interface
/// address names no one listener to ask, and binding it does not take another
/// program's port on either system.
pub async fn is_answered(addr: SocketAddr) -> bool {
    if addr.ip().is_unspecified() || addr.port() == 0 {
        return false;
    }
    let connect = tokio::net::TcpStream::connect(addr);
    matches!(
        tokio::time::timeout(std::time::Duration::from_millis(250), connect).await,
        Ok(Ok(_))
    )
}

static SANDBOX_PORT: OnceLock<u16> = OnceLock::new();

/// Record, once at startup, the port of the sandbox listener.
pub fn set_sandbox_port(port: u16) {
    let _ = SANDBOX_PORT.set(port);
}

/// The port of the sandbox listener, for whoever launches a sandbox
/// (`GET /intutic/egress`). `None` for a proxy that has no such listener.
pub fn sandbox_port() -> Option<u16> {
    SANDBOX_PORT.get().copied()
}

/// The ports this proxy listens on: its own, and the one for sandboxes.
static OWN_PORTS: Mutex<BTreeSet<u16>> = Mutex::new(BTreeSet::new());

/// Record that this proxy listens on `port`.
pub fn serving(port: u16) {
    OWN_PORTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(port);
}

/// Whether this proxy listens on `port`. A tunnel to it on this machine would
/// bring its client back in from loopback, as a program on this machine.
pub fn is_own_port(port: u16) -> bool {
    OWN_PORTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&port)
}

/// Whether `peer` is this machine. An IPv4 peer on a dual-stack `::` listener
/// arrives as `::ffff:127.0.0.1`, which is loopback too.
pub fn is_loopback_peer(peer: IpAddr) -> bool {
    peer.to_canonical().is_loopback()
}

/// Marks a request that came through one of this proxy's own intercepted
/// tunnels (`tls_mitm`).
///
/// An intercepted tunnel hands its decrypted requests back to this proxy over
/// loopback, so by their address they are a program on this machine. Whoever
/// is at the far end of the tunnel may be anywhere: a key holder on a shared
/// gateway, an agent in a sandbox. Its requests are not this machine's.
///
/// They arrive on a listener of their own ([`pipe_port`]), and every request
/// on a connection accepted there carries this mark for as long as the
/// connection lives. Telling them by the address they connected from did not
/// hold: the address was forgotten when the tunnel closed, while a request
/// already read from it could still be waiting its turn.
#[derive(Clone, Copy, Debug)]
pub struct ViaTunnel;

/// The ports of the two listeners intercepted tunnels hand their requests to:
/// for a tunnel asked for on the proxy's own listener, and for one asked for
/// on the sandbox listener, whose requests are a sandbox's ([`FromSandbox`]).
static PIPE_PORTS: RwLock<Option<(u16, u16)>> = RwLock::new(None);

/// Record the ports of the listeners for intercepted tunnels.
pub fn set_pipe_ports(own: u16, sandbox: u16) {
    *PIPE_PORTS.write().unwrap_or_else(|e| e.into_inner()) = Some((own, sandbox));
}

/// Where an intercepted tunnel hands its requests: `sandbox` for a tunnel
/// asked for on the sandbox listener. `None` until the listeners are up.
pub fn pipe_port(sandbox: bool) -> Option<u16> {
    let ports = *PIPE_PORTS.read().unwrap_or_else(|e| e.into_inner());
    ports.map(|(own, for_sandbox)| if sandbox { for_sandbox } else { own })
}

/// Whether a request is a program on this machine's: it connects from
/// loopback and did not come through an intercepted tunnel.
pub fn is_local_client(peer: SocketAddr, via_tunnel: bool) -> bool {
    !via_tunnel && is_loopback_peer(peer.ip())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ips(list: &[&str]) -> Vec<IpAddr> {
        list.iter().map(|s| s.parse().unwrap()).collect()
    }

    #[test]
    fn a_local_proxy_listens_on_loopback_by_default() {
        assert_eq!(resolve_bind(None, false).unwrap(), ips(&["127.0.0.1"]));
        assert_eq!(
            resolve_bind(Some("  "), false).unwrap(),
            ips(&["127.0.0.1"])
        );
        assert!(!is_open(&resolve_bind(None, false).unwrap()));
    }

    #[test]
    fn a_gateway_listens_on_every_interface_by_default() {
        assert_eq!(resolve_bind(None, true).unwrap(), ips(&["0.0.0.0"]));
        assert!(is_open(&resolve_bind(None, true).unwrap()));
    }

    #[test]
    fn an_every_interface_listener_covers_the_addresses_it_answers_for() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(covers(ip("0.0.0.0"), ip("127.0.0.1")));
        assert!(covers(ip("::"), ip("::1")));
        // A listener on `::` takes IPv4 connections too, except on Windows.
        assert_eq!(covers(ip("::"), ip("127.0.0.1")), !cfg!(windows));
        assert_eq!(covers(ip("::"), ip("0.0.0.0")), !cfg!(windows));
        // The other way round, and a specific address, cover nothing.
        assert!(!covers(ip("0.0.0.0"), ip("::1")));
        assert!(!covers(ip("127.0.0.1"), ip("127.0.0.1")));
        assert!(!covers(ip("::1"), ip("::1")));
    }

    #[test]
    fn a_failed_listen_says_when_the_proxys_own_list_is_the_cause() {
        let sock = |s: &str| s.parse::<SocketAddr>().unwrap();
        let in_use = std::io::Error::from(std::io::ErrorKind::AddrInUse);
        let bound = [sock("0.0.0.0:4000")];
        // An every-interface address already listed, in either order.
        let said = cannot_listen("PORT", sock("127.0.0.1:4000"), &in_use, &bound);
        assert!(
            said.starts_with("PORT: cannot listen on 127.0.0.1:4000"),
            "{said}"
        );
        assert!(said.contains("already listens on 0.0.0.0:4000"), "{said}");
        let said = cannot_listen(
            "PORT",
            sock("0.0.0.0:4000"),
            &in_use,
            &[sock("127.0.0.1:4000")],
        );
        assert!(said.contains("already listens on 127.0.0.1:4000"), "{said}");
        // Another port or another family: someone else has it.
        for addr in ["127.0.0.1:4001", "[::1]:4000"] {
            let said = cannot_listen("INTUTIC_SANDBOX_LISTEN", sock(addr), &in_use, &bound);
            assert!(!said.contains("already listens"), "{said}");
            assert!(
                said.starts_with("INTUTIC_SANDBOX_LISTEN: cannot listen on"),
                "{said}"
            );
        }
        // Any port: each listener gets its own, so no two are the same.
        let any_port = [sock("0.0.0.0:0")];
        let said = cannot_listen("PORT", sock("127.0.0.1:0"), &in_use, &any_port);
        assert!(!said.contains("already listens"), "{said}");
        // An address this machine does not hold is not the list's doing.
        let absent = std::io::Error::from(std::io::ErrorKind::AddrNotAvailable);
        let said = cannot_listen("PORT", sock("172.17.0.1:4000"), &absent, &bound);
        assert!(!said.contains("already listens"), "{said}");
    }

    #[test]
    fn the_variable_wins_and_takes_a_list() {
        assert_eq!(
            resolve_bind(Some("127.0.0.1, 172.17.0.1"), false).unwrap(),
            ips(&["127.0.0.1", "172.17.0.1"])
        );
        assert_eq!(
            resolve_bind(Some("127.0.0.1"), true).unwrap(),
            ips(&["127.0.0.1"])
        );
        assert_eq!(resolve_bind(Some("::1,::1"), false).unwrap(), ips(&["::1"]));
        assert!(is_open(&ips(&["127.0.0.1", "172.17.0.1"])));
        assert!(!is_open(&ips(&["127.0.0.1", "::1"])));
    }

    #[test]
    fn an_address_that_does_not_parse_is_refused() {
        let err = resolve_bind(Some("localhost"), false).unwrap_err();
        assert!(err.contains("`localhost`"), "{err}");
        assert!(resolve_bind(Some("0.0.0.0:4000"), false).is_err());
        assert!(resolve_bind(Some(","), false).is_err());
    }

    #[test]
    fn the_sandbox_listener_is_a_list_of_addresses_with_ports() {
        assert!(resolve_sandbox_listen(None).unwrap().is_empty());
        assert!(resolve_sandbox_listen(Some("  ")).unwrap().is_empty());
        let both: Vec<SocketAddr> = vec![
            "127.0.0.1:4001".parse().unwrap(),
            "172.17.0.1:4001".parse().unwrap(),
        ];
        assert_eq!(
            resolve_sandbox_listen(Some("127.0.0.1:4001, 172.17.0.1:4001,127.0.0.1:4001")).unwrap(),
            both
        );
        // A port alone, a name, or only separators: said, not guessed at.
        let err = resolve_sandbox_listen(Some("4001")).unwrap_err();
        assert!(err.contains("`4001`"), "{err}");
        assert!(resolve_sandbox_listen(Some("localhost:4001")).is_err());
        assert!(resolve_sandbox_listen(Some("127.0.0.1")).is_err());
        assert!(resolve_sandbox_listen(Some(",")).is_err());
    }

    #[tokio::test]
    async fn an_address_is_answered_while_something_listens_there() {
        // Held on every interface, asked for on loopback: the case macOS lets
        // a second listener into.
        let held = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
        let port = held.local_addr().unwrap().port();
        let loopback: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
        assert!(is_answered(loopback).await);
        drop(held);
        assert!(!is_answered(loopback).await);
        // Nothing to ask: any port, or every interface.
        assert!(!is_answered("127.0.0.1:0".parse().unwrap()).await);
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = held.local_addr().unwrap().port();
        assert!(!is_answered(format!("0.0.0.0:{port}").parse().unwrap()).await);
    }

    #[test]
    fn a_request_through_a_tunnel_is_not_a_local_clients_even_from_loopback() {
        let loopback: SocketAddr = "127.0.0.1:50123".parse().unwrap();
        assert!(is_local_client(loopback, false));
        // The proxy pipes a tunnel's requests to itself over loopback.
        assert!(!is_local_client(loopback, true));
        assert!(!is_local_client(
            "192.168.1.42:50123".parse().unwrap(),
            false
        ));
    }

    #[test]
    fn a_tunnel_asked_for_on_the_sandbox_listener_has_a_pipe_of_its_own() {
        set_pipe_ports(40001, 40002);
        assert_eq!(pipe_port(false), Some(40001));
        assert_eq!(pipe_port(true), Some(40002));
    }

    #[test]
    fn loopback_peers_include_mapped_ipv4() {
        assert!(is_loopback_peer("127.0.0.1".parse().unwrap()));
        assert!(is_loopback_peer("::1".parse().unwrap()));
        assert!(is_loopback_peer("::ffff:127.0.0.1".parse().unwrap()));
        assert!(!is_loopback_peer("192.168.1.42".parse().unwrap()));
        assert!(!is_loopback_peer("::ffff:10.0.0.5".parse().unwrap()));
    }
}
