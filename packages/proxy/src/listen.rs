//! listen.rs — the addresses the proxy listens on, and whether a peer that is
//! not this machine may use it.
//!
//! A local proxy listens on loopback only. Listening on every interface made
//! it an open `CONNECT` tunnel for anyone on the same network, because the
//! egress policy is off by default and tunnels every host it does not
//! intercept. `INTUTIC_PROXY_BIND` opens it to other addresses on purpose: a
//! container image or a shared gateway, where the clients are elsewhere by
//! design.

use std::collections::{BTreeMap, BTreeSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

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

/// The client ends of the proxy's connections to itself. An intercepted tunnel
/// (`tls_mitm`) sends its decrypted requests to this proxy's own listener, so
/// they arrive from loopback. Whoever is at the far end of that tunnel may be
/// anywhere: a key holder on a shared gateway, an agent in a sandbox. Its
/// requests are not this machine's.
static INTERCEPTED_PIPES: Mutex<BTreeMap<SocketAddr, Pipe>> = Mutex::new(BTreeMap::new());

struct Pipe {
    /// The tunnel was asked for on the sandbox listener.
    sandbox: bool,
    /// When the tunnel closed; `None` while it is open.
    closed: Option<Instant>,
}

/// How long a pipe's address stays the tunnel's after the tunnel closes. The
/// listener may have read a request from it and not yet asked whose it is;
/// forgotten at once, that request was this machine's. The cost: a program on
/// this machine that is handed the same port within the second is taken for
/// the tunnel's client.
const PIPE_LINGER: Duration = Duration::from_secs(1);

/// One such pipe, known by the address it connects from. Forgotten a moment
/// after it is dropped, so the port can belong to a real local client again.
pub struct InterceptedPipe(SocketAddr);

/// Remember `local`, the address a new pipe connects from, for as long as the
/// returned value lives. `sandbox`: its tunnel was asked for on the sandbox
/// listener, so what it carries is a sandbox's (see [`FromSandbox`]).
pub fn intercepted_pipe(local: SocketAddr, sandbox: bool) -> InterceptedPipe {
    forget_closed(Instant::now());
    INTERCEPTED_PIPES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            local,
            Pipe {
                sandbox,
                closed: None,
            },
        );
    InterceptedPipe(local)
}

impl Drop for InterceptedPipe {
    fn drop(&mut self) {
        if let Some(pipe) = INTERCEPTED_PIPES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(&self.0)
        {
            pipe.closed = Some(Instant::now());
        }
    }
}

/// Whether a pipe that closed at `closed` (never, while open) still counts at
/// `now`.
fn lingers(closed: Option<Instant>, now: Instant) -> bool {
    closed.is_none_or(|at| now.saturating_duration_since(at) < PIPE_LINGER)
}

/// Drop the pipes that closed long enough before `now`, so the record grows
/// with the tunnels of the last second and not with every tunnel ever opened.
fn forget_closed(now: Instant) {
    INTERCEPTED_PIPES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, pipe| lingers(pipe.closed, now));
}

/// Whether `peer` is a pipe at `now`, and if so whether it is a sandbox's.
fn pipe_at(peer: SocketAddr, now: Instant) -> Option<bool> {
    INTERCEPTED_PIPES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&peer)
        .filter(|pipe| lingers(pipe.closed, now))
        .map(|pipe| pipe.sandbox)
}

/// Whether `peer` is the far end of an intercepted tunnel.
pub fn is_intercepted_pipe(peer: SocketAddr) -> bool {
    pipe_at(peer, Instant::now()).is_some()
}

/// Whether `peer` is the far end of an intercepted tunnel that was asked for
/// on the sandbox listener.
pub fn is_sandbox_pipe(peer: SocketAddr) -> bool {
    pipe_at(peer, Instant::now()) == Some(true)
}

/// Whether `peer` is a client on this machine: it connects from loopback and
/// is not one of the proxy's own intercepted pipes.
pub fn is_local_client(peer: SocketAddr) -> bool {
    is_loopback_peer(peer.ip()) && !is_intercepted_pipe(peer)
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
    fn an_intercepted_pipe_is_not_a_local_client_while_it_lives_or_just_after() {
        let pipe_end: SocketAddr = "127.0.0.1:50123".parse().unwrap();
        let neighbour: SocketAddr = "127.0.0.1:50124".parse().unwrap();
        assert!(is_local_client(pipe_end));
        {
            let _pipe = intercepted_pipe(pipe_end, false);
            assert!(is_intercepted_pipe(pipe_end));
            assert!(!is_local_client(pipe_end));
            assert!(!is_sandbox_pipe(pipe_end));
            // Another port on loopback is somebody else.
            assert!(is_local_client(neighbour));
        }
        // Just closed: a request it carried may not have been looked at yet.
        assert!(!is_local_client(pipe_end));
        // After that the port is anybody's: whoever gets it next is a local
        // client.
        assert!(pipe_at(pipe_end, Instant::now() + PIPE_LINGER).is_none());
        assert!(!is_local_client("192.168.1.42:50123".parse().unwrap()));
    }

    #[test]
    fn a_pipe_from_a_tunnel_opened_on_the_sandbox_listener_is_known_as_one() {
        let pipe_end: SocketAddr = "127.0.0.1:50125".parse().unwrap();
        assert!(!is_sandbox_pipe(pipe_end));
        let pipe = intercepted_pipe(pipe_end, true);
        assert!(is_sandbox_pipe(pipe_end));
        drop(pipe);
        // As for any pipe: still the sandbox's for a moment after it closes.
        assert!(is_sandbox_pipe(pipe_end));
        assert!(pipe_at(pipe_end, Instant::now() + PIPE_LINGER).is_none());
    }

    // What `forget_closed` keeps. Not run on the shared record itself: with a
    // later `now` it would drop the pipes the tests beside this one just closed.
    #[test]
    fn a_closed_pipe_counts_for_a_moment_and_an_open_one_always() {
        let now = Instant::now();
        assert!(lingers(None, now + PIPE_LINGER * 60));
        assert!(lingers(Some(now), now));
        assert!(!lingers(Some(now), now + PIPE_LINGER));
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
