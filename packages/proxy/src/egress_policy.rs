//! egress_policy.rs — the L1 enforcement layer.
//!
//! Today the proxy TLS-MITMs AI-provider hosts and tunnels everything else
//! through untouched (`tls_mitm::handle_connect`). That is mediation, not
//! control: it can inspect an AI call, but it cannot *deny* a connection to
//! anywhere. This module adds the decision that turns the proxy into an egress
//! chokepoint — for the traffic that reaches it. Layers L2 (host firewall) and
//! L3 (sandbox) are what make reaching it non-optional.
//!
//! ## The three modes
//!
//! - `Off`     — AI hosts are intercepted, every other host is tunnelled. The
//!               allow list denies nothing. This is the default. What is
//!               refused in every mode is below (`refuses_target`): a tunnel
//!               to the proxy's own machine, and from a client on another
//!               machine into a private network.
//! - `Monitor` — same connectivity as `Off` (the allow list denies nothing), but every
//!               connection that *would* be denied under `Enforce` is logged as
//!               `egress_would_deny`. This lets an operator measure blast radius
//!               before committing to enforcement.
//! - `Enforce` — AI hosts are intercepted; hosts on the allow policy are
//!               tunnelled; **everything else is denied** (the CONNECT gets a
//!               403 and no tunnel is opened).
//!
//! ## The allow policy
//!
//! A host is allowed when it is a built-in AI provider (`hostname_filter`), or
//! it matches an operator allow entry. Allow entries come from config
//! (`intutic_settings.egress.allow`) and the `INTUTIC_EGRESS_ALLOW` env var
//! (comma-separated; merged with config). Three entry forms:
//!
//! - exact host      — `api.internal.corp` matches that host and its subdomains
//!                      (`x.api.internal.corp`), mirroring `hostname_filter`.
//! - leading-dot     — `.internal.corp` matches any host ending in that suffix.
//! - CIDR / bare IP  — `10.0.0.0/8`, `192.168.1.5` match an **IP-literal**
//!                      CONNECT target inside the range.
//!
//! Whether the mode lets a target through (`decide`) is matched as the target
//! is written: a name against the name entries, an IP literal against the
//! address entries. A name is not resolved for that. The rules for this
//! machine and for private networks (`refuses_target`) are about addresses:
//! the tunnel (`tls_mitm`) resolves a name once, holds each address it got to
//! those rules, where an address entry is what opens one, and connects to
//! the addresses that passed and no others.

use std::collections::BTreeSet;
use std::net::IpAddr;
use std::path::Path;
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::hostname_filter::is_ai_provider_host;
use crate::paths::intutic_dir;

/// How aggressively the proxy enforces egress. Defaults to `Off` so an existing
/// config keeps its exact behaviour (no connection is ever denied).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum EgressMode {
    #[default]
    Off,
    Monitor,
    Enforce,
}

impl EgressMode {
    /// Parse the `INTUTIC_EGRESS_MODE` value (case and surrounding space
    /// ignored). An unknown value is an error naming the valid ones: it used to
    /// mean `off`, so a typo in `enforce` turned egress control off without a
    /// word. The config file's `mode` key gets the same refusal from serde.
    pub fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "off" => Ok(EgressMode::Off),
            "monitor" => Ok(EgressMode::Monitor),
            "enforce" => Ok(EgressMode::Enforce),
            _ => Err(format!(
                "INTUTIC_EGRESS_MODE={:?} is not an egress mode; use off, monitor or enforce",
                s.trim()
            )),
        }
    }
}

/// What to do with one CONNECT target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EgressDecision {
    /// AI provider host — terminate TLS and run the governance pipeline.
    Mitm,
    /// Permitted — open the transparent tunnel.
    Allow,
    /// Blocked (`Enforce` only) — refuse the CONNECT, open no tunnel.
    Deny,
    /// Would be blocked under `Enforce`, but `Monitor` mode lets it through.
    /// The caller opens the tunnel *and* logs it, so blast radius is visible.
    WouldDeny,
}

/// Azure's platform endpoint (WireServer). A public-range address that only
/// the virtual machine itself can reach, like a metadata service.
const AZURE_PLATFORM_ENDPOINT: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(168, 63, 129, 16));

/// `ip` as the address it stands for: an IPv4 address written in IPv6, mapped
/// (`::ffff:a.b.c.d`) or inside the NAT64 prefix (`64:ff9b::/96`), is that
/// IPv4 address.
fn standing_for(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) if v6.segments()[..6] == [0x64, 0xff9b, 0, 0, 0, 0] => {
            let [.., hi, lo] = v6.segments();
            IpAddr::V4(std::net::Ipv4Addr::from(((hi as u32) << 16) | lo as u32))
        }
        other => other,
    }
}

/// Whether `ip` is this machine or its link: loopback, the unspecified address
/// (which reaches loopback), an address the machine holds on any interface
/// (its LAN address, or the Docker bridge gateway a container knows it by), a
/// link-local address, or a cloud metadata or platform service. What listens
/// there trusts that it is not reached from just anywhere. A `CONNECT` names
/// its own target, so a proxy that opened whatever it was asked for would
/// hand those services to every client it admits: a sandboxed agent, or a key
/// holder on a shared gateway.
pub fn is_local_address(ip: IpAddr) -> bool {
    let ip = standing_for(ip);
    crate::cloud::auth::METADATA_IPS.contains(&ip)
        || ip == AZURE_PLATFORM_ENDPOINT
        || match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_link_local() || v4.octets()[0] == 0,
            IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified() || v6.is_unicast_link_local(),
        }
        || holds_address(ip)
}

/// Whether `ip` is on a private network: RFC 1918, carrier-grade NAT, or an
/// IPv6 unique local address. That is where the proxy's neighbours live (a
/// database, a cache, a control plane): machines the proxy reaches and the
/// internet does not.
pub fn is_private_network(ip: IpAddr) -> bool {
    match standing_for(ip) {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            v4.is_private() || (a == 100 && (b & 0xc0) == 64)
        }
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// Whether this machine holds `ip` on one of its interfaces. The kernel
/// answers: a socket binds only to an address the machine has.
fn holds_address(ip: IpAddr) -> bool {
    let bind = |ip: IpAddr| std::net::UdpSocket::bind(std::net::SocketAddr::new(ip, 0));
    match bind(ip) {
        // Bound. On a host set to bind to anything (`ip_nonlocal_bind`, as
        // some load balancers are) that proves nothing, and saying yes would
        // refuse every tunnel there: a documentation address that no machine
        // holds tells the two apart.
        Ok(_) => {
            let nobody: IpAddr = match ip {
                IpAddr::V4(_) => IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 1)),
                IpAddr::V6(_) => "2001:db8::1".parse().expect("a literal address"),
            };
            bind(nobody).is_err()
        }
        // The kernel could not be asked: out of descriptors or memory. Refuse
        // rather than guess that the address is someone else's.
        Err(e) if could_not_ask(&e) => true,
        // Not this machine's, or not an address a socket binds to at all.
        Err(_) => false,
    }
}

/// What a bind fails with when the system is out of descriptors or memory.
/// Windows reports its own codes, not the C library's: `WSAEMFILE`,
/// `WSAENOBUFS`, `ERROR_NOT_ENOUGH_MEMORY` and `ERROR_OUTOFMEMORY`. Matched
/// against the C library's there, such a failure read as "not this machine's".
#[cfg(not(windows))]
const OUT_OF_RESOURCES: [i32; 4] = [libc::EMFILE, libc::ENFILE, libc::ENOBUFS, libc::ENOMEM];
#[cfg(windows)]
const OUT_OF_RESOURCES: [i32; 4] = [10024, 10055, 8, 14];

/// Whether a bind failed for want of descriptors or memory, which says
/// nothing about whose address it was.
fn could_not_ask(e: &std::io::Error) -> bool {
    e.raw_os_error()
        .is_some_and(|code| OUT_OF_RESOURCES.contains(&code))
}

/// Deserialized config block: `intutic_settings.egress`.
#[derive(Debug, Deserialize, Clone, Default)]
pub struct EgressConfig {
    #[serde(default)]
    pub mode: EgressMode,
    /// Allow entries (exact host, `.suffix`, or CIDR/bare-IP). Merged with
    /// `INTUTIC_EGRESS_ALLOW`.
    #[serde(default)]
    pub allow: Vec<String>,
}

/// One CIDR block, family-tagged, stored as the masked network + prefix length.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cidr {
    V4 { net: u32, prefix: u8 },
    V6 { net: u128, prefix: u8 },
}

impl Cidr {
    /// Parse `"10.0.0.0/8"`, `"::1/128"`, or a bare IP (treated as a /32 or
    /// /128). Returns `None` for anything that is not an IP or CIDR — those
    /// entries are treated as host/domain rules instead.
    fn parse(entry: &str) -> Option<Cidr> {
        let (addr_part, prefix_part) = match entry.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (entry, None),
        };
        let ip = IpAddr::from_str(addr_part.trim()).ok()?;
        match ip {
            IpAddr::V4(v4) => {
                let prefix = match prefix_part {
                    Some(p) => p.trim().parse::<u8>().ok().filter(|&n| n <= 32)?,
                    None => 32,
                };
                let bits = u32::from(v4);
                Some(Cidr::V4 {
                    net: mask_u32(bits, prefix),
                    prefix,
                })
            }
            IpAddr::V6(v6) => {
                let prefix = match prefix_part {
                    Some(p) => p.trim().parse::<u8>().ok().filter(|&n| n <= 128)?,
                    None => 128,
                };
                let bits = u128::from(v6);
                Some(Cidr::V6 {
                    net: mask_u128(bits, prefix),
                    prefix,
                })
            }
        }
    }

    fn contains(&self, ip: &IpAddr) -> bool {
        match (self, ip) {
            (Cidr::V4 { net, prefix }, IpAddr::V4(v4)) => mask_u32(u32::from(*v4), *prefix) == *net,
            (Cidr::V6 { net, prefix }, IpAddr::V6(v6)) => {
                mask_u128(u128::from(*v6), *prefix) == *net
            }
            _ => false, // cross-family never matches
        }
    }
}

/// Strip a trailing `:port` from a CONNECT authority *without* mangling an
/// IPv6 literal. A naive `split(':')` truncates `2001:db8::1` to `2001`, so we
/// handle the three forms the authority can take: bracketed (`[::1]:443`), a
/// bare IPv6 literal (more than one colon, no port), and the ordinary
/// `host:port` / plain-host case. Returns a lower-cased host.
fn normalize_host(h: &str) -> String {
    let h = h.trim();
    // Bracketed IPv6, with or without a port: [::1] or [2001:db8::1]:443
    if let Some(rest) = h.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            return rest[..end].to_ascii_lowercase();
        }
    }
    // A bare IPv6 literal has more than one colon and no port suffix we can
    // safely strip — use it as-is.
    if h.matches(':').count() > 1 {
        return h.to_ascii_lowercase();
    }
    // Ordinary host:port or plain host.
    h.split(':').next().unwrap_or(h).to_ascii_lowercase()
}

fn mask_u32(bits: u32, prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        let mask = u32::MAX << (32 - prefix as u32);
        bits & mask
    }
}

fn mask_u128(bits: u128, prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        let mask = u128::MAX << (128 - prefix as u32);
        bits & mask
    }
}

/// The compiled egress policy. Built once at startup from config + env, then
/// consulted by `handle_connect` on every CONNECT.
#[derive(Debug, Clone, Default)]
pub struct EgressPolicy {
    mode: EgressMode,
    /// Exact-host and `.suffix` allow entries, lower-cased.
    host_rules: Vec<String>,
    cidr_rules: Vec<Cidr>,
}

impl EgressPolicy {
    /// Build from a config block plus the `INTUTIC_EGRESS_MODE` /
    /// `INTUTIC_EGRESS_ALLOW` env vars. Env mode overrides config mode; env
    /// allow entries are added to (not replacing) config ones. Fails on an
    /// `INTUTIC_EGRESS_MODE` that is not a mode.
    pub fn from_config_and_env(cfg: &EgressConfig) -> anyhow::Result<EgressPolicy> {
        let env_mode = std::env::var("INTUTIC_EGRESS_MODE").ok();
        let mode = Self::resolve_mode(cfg.mode, env_mode.as_deref()).map_err(anyhow::Error::msg)?;

        let mut entries: BTreeSet<String> = BTreeSet::new();
        for e in &cfg.allow {
            let t = e.trim();
            if !t.is_empty() {
                entries.insert(t.to_string());
            }
        }
        if let Ok(env_allow) = std::env::var("INTUTIC_EGRESS_ALLOW") {
            for e in env_allow.split(',') {
                let t = e.trim();
                if !t.is_empty() {
                    entries.insert(t.to_string());
                }
            }
        }

        Ok(Self::from_entries(mode, entries))
    }

    /// The env mode when set and non-empty, else the config mode.
    fn resolve_mode(config: EgressMode, env: Option<&str>) -> Result<EgressMode, String> {
        match env {
            Some(v) if !v.trim().is_empty() => EgressMode::parse(v),
            _ => Ok(config),
        }
    }

    /// Core constructor, split out so tests can build a policy without touching
    /// process env.
    pub fn from_entries<I: IntoIterator<Item = String>>(
        mode: EgressMode,
        entries: I,
    ) -> EgressPolicy {
        let mut host_rules = Vec::new();
        let mut cidr_rules = Vec::new();
        for e in entries {
            let e = e.trim();
            if e.is_empty() {
                continue;
            }
            if let Some(c) = Cidr::parse(e) {
                cidr_rules.push(c);
            } else {
                host_rules.push(e.to_ascii_lowercase());
            }
        }
        EgressPolicy {
            mode,
            host_rules,
            cidr_rules,
        }
    }

    /// Whether a tunnel to `ip` is refused whatever the mode, for a client
    /// that is on another machine (`remote`) or on this one:
    ///
    /// - a local address ([`is_local_address`]), for every client;
    /// - a private network address ([`is_private_network`]), for a client on
    ///   another machine. A key holder on a shared gateway must not use it to
    ///   reach the gateway's neighbours. This machine's own clients may: a
    ///   local proxy fronts internal hosts on purpose, and those clients
    ///   reach them without it anyway.
    ///
    /// Unless an address entry on the allow list covers it. A host entry does
    /// not open one, since a name can be made to resolve anywhere; the
    /// operator has to name the address or the range.
    pub fn refuses_target(&self, ip: IpAddr, remote: bool) -> bool {
        // An entry may be written in the IPv4-mapped form or the plain one.
        let canonical = standing_for(ip);
        (is_local_address(canonical) || (remote && is_private_network(canonical)))
            && !self
                .cidr_rules
                .iter()
                .any(|c| c.contains(&ip) || c.contains(&canonical))
    }

    /// [`Self::refuses_target`] for a client on this machine.
    pub fn refuses_local(&self, ip: IpAddr) -> bool {
        self.refuses_target(ip, false)
    }

    pub fn mode(&self) -> EgressMode {
        self.mode
    }

    /// Return a copy of this policy with a central (control-plane) policy layered
    /// on top. The central `mode`, when present, is authoritative;
    /// the central allow entries are **unioned** with the local ones, so a
    /// developer's local infra allowances are never dropped by a central list.
    /// A central `mode` of `None` (central management not configured) leaves the
    /// local mode untouched.
    pub fn with_central(
        &self,
        central_mode: Option<EgressMode>,
        central_allow: &[String],
    ) -> EgressPolicy {
        let mut host_rules = self.host_rules.clone();
        let mut cidr_rules = self.cidr_rules.clone();
        for e in central_allow {
            let e = e.trim();
            if e.is_empty() {
                continue;
            }
            if let Some(c) = Cidr::parse(e) {
                if !cidr_rules.contains(&c) {
                    cidr_rules.push(c);
                }
            } else {
                let lower = e.to_ascii_lowercase();
                if !host_rules.contains(&lower) {
                    host_rules.push(lower);
                }
            }
        }
        EgressPolicy {
            mode: central_mode.unwrap_or(self.mode),
            host_rules,
            cidr_rules,
        }
    }

    /// True if `host` matches an operator allow entry (host/domain rules only;
    /// CIDR rules are checked separately against IP-literal targets).
    fn host_allowed(&self, host: &str) -> bool {
        let host = normalize_host(host);
        self.host_rules.iter().any(|rule| {
            if let Some(suffix) = rule.strip_prefix('.') {
                // ".internal.corp" → matches host ending in ".internal.corp"
                // and the bare "internal.corp" itself.
                host == suffix || host.ends_with(&format!(".{suffix}"))
            } else {
                // "example.com" → matches "example.com" and "*.example.com",
                // never "notexample.com" (mirrors hostname_filter).
                host == *rule || host.ends_with(&format!(".{rule}"))
            }
        })
    }

    fn ip_allowed(&self, host: &str) -> bool {
        let host = normalize_host(host);
        match IpAddr::from_str(&host) {
            Ok(ip) => self.cidr_rules.iter().any(|c| c.contains(&ip)),
            Err(_) => false, // not an IP literal — CIDR rules do not apply
        }
    }

    /// The decision for one CONNECT target. AI-provider hosts are always
    /// `Mitm` regardless of mode — governance of AI traffic is the point, and
    /// intercepting is stricter than tunnelling, never looser.
    pub fn decide(&self, host: &str, _port: u16) -> EgressDecision {
        match (self.decide_listed(host), self.mode) {
            (EgressDecision::Deny, EgressMode::Off) => EgressDecision::Allow,
            (EgressDecision::Deny, EgressMode::Monitor) => EgressDecision::WouldDeny,
            (decision, _) => decision,
        }
    }

    /// [`Self::decide`] as `Enforce` decides it, whatever the mode: for a
    /// client that is held to the allow list even when the policy is off or
    /// only watching, which is a sandbox (`listen::FromSandbox`).
    pub fn decide_listed(&self, host: &str) -> EgressDecision {
        if is_ai_provider_host(host) {
            EgressDecision::Mitm
        } else if self.host_allowed(host) || self.ip_allowed(host) {
            EgressDecision::Allow
        } else {
            EgressDecision::Deny
        }
    }

    /// [`Self::decide`] for the host of an upstream URL the proxy itself
    /// calls (decision traffic). `None` for a URL with no host, which the
    /// caller refuses rather than calls.
    pub fn decide_url(&self, url: &str) -> Option<EgressDecision> {
        let parsed = reqwest::Url::parse(url).ok()?;
        let host = parsed.host_str()?;
        Some(self.decide(host, parsed.port_or_known_default().unwrap_or(443)))
    }
}

/// One central egress policy as read from the daemon-written file: the
/// authoritative mode (or `None` = central management not configured) and the
/// allow entries to union with local config.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CentralEgressPolicy {
    pub mode: Option<EgressMode>,
    pub allow: Vec<String>,
}

/// Default location of the daemon-written central egress policy:
/// `~/.intutic/hooks/egress-policy.json` (same directory as the policy
/// snapshot). Overridable with `INTUTIC_EGRESS_POLICY_FILE` (tests, non-default
/// homes).
pub fn default_egress_policy_path() -> std::path::PathBuf {
    if let Ok(p) = std::env::var("INTUTIC_EGRESS_POLICY_FILE") {
        if !p.trim().is_empty() {
            return std::path::PathBuf::from(p);
        }
    }
    intutic_dir().join("hooks").join("egress-policy.json")
}

/// Parse a daemon-written `egress-policy.json`, verifying its
/// digest and — when a workspace id is known — its workspace. Returns the
/// central policy it declares, or `None` on any error / mismatch. Fail-closed
/// toward local config: a corrupt, foreign, or unparseable file degrades to
/// "keep the config-derived policy", never to weaker enforcement than the
/// operator configured.
pub fn load_local_egress_file(
    path: &Path,
    expected_workspace: Option<&str>,
) -> Option<CentralEgressPolicy> {
    let text = std::fs::read_to_string(path).ok()?;
    let doc: serde_json::Value = serde_json::from_str(&text).ok()?;

    let workspace = doc.get("workspace")?.as_str()?;
    if let Some(expected) = expected_workspace {
        if workspace != expected {
            return None; // a file written for a different workspace
        }
    }
    let file_digest = doc.get("digest")?.as_str()?;

    // `mode` is a string (off/monitor/enforce) or JSON null (central management
    // not configured). An unknown string is rejected rather than guessed.
    let mode_str = doc.get("mode").and_then(|m| m.as_str());
    let mode = match mode_str {
        Some("off") => Some(EgressMode::Off),
        Some("monitor") => Some(EgressMode::Monitor),
        Some("enforce") => Some(EgressMode::Enforce),
        None => None,
        Some(_) => return None,
    };
    let allow: Vec<String> = doc
        .get("allow")?
        .as_array()?
        .iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect();

    // Recompute the digest over the SAME canonical string the daemon used:
    // `mode-or-empty` then each allow entry, newline-joined (see egressPolicy.ts
    // `egressDigestInput`). A mismatch means truncation or tampering.
    let canonical: String = std::iter::once(mode_str.unwrap_or("").to_string())
        .chain(allow.iter().cloned())
        .collect::<Vec<_>>()
        .join("\n");
    let mut h = Sha256::new();
    h.update(canonical.as_bytes());
    let computed = format!("{:x}", h.finalize());
    if computed.get(..32) != Some(file_digest) {
        return None;
    }

    Some(CentralEgressPolicy { mode, allow })
}

// ── Process-global policy ────────────────────────────────────────────────
//
// `handle_connect` is a free handler with no access to `AppState`, so the
// policy lives in a process-global cell initialised from `main` after config
// load. It is swappable behind an `RwLock<Arc<..>>` so the daemon-distributed
// central policy can be **hot-reloaded** into a running proxy
// without a restart. Uninitialised (unit tests, embedders) it reads as a
// default `Off` policy, so nothing is ever denied by an uninitialised policy.

static GLOBAL_POLICY: OnceLock<RwLock<Arc<EgressPolicy>>> = OnceLock::new();

static DENIED_COUNT: AtomicU64 = AtomicU64::new(0);
static WOULD_DENY_COUNT: AtomicU64 = AtomicU64::new(0);

fn policy_cell() -> &'static RwLock<Arc<EgressPolicy>> {
    GLOBAL_POLICY.get_or_init(|| RwLock::new(Arc::new(EgressPolicy::default())))
}

/// Install the process-wide policy. Call from `main` after config load. Unlike
/// the previous set-once version this replaces the current policy, because the
/// same cell is later hot-reloaded by `swap_global_policy`.
pub fn init_global_policy(policy: EgressPolicy) -> EgressMode {
    swap_global_policy(policy)
}

/// Atomically replace the process-wide policy (hot reload). Returns the new
/// mode so the caller can log a transition.
pub fn swap_global_policy(policy: EgressPolicy) -> EgressMode {
    let mode = policy.mode;
    *policy_cell().write().unwrap() = Arc::new(policy);
    mode
}

/// A snapshot of the current policy. Returns an owned `Arc` so the read lock is
/// released immediately; the caller decides against the snapshot even if a
/// reload swaps the global a moment later.
pub fn global_policy() -> Arc<EgressPolicy> {
    policy_cell().read().unwrap().clone()
}

/// Record that a connection was denied (`Enforce`). Kept as a counter so an
/// operator can see enforcement is live at `GET /intutic/egress`, never silent.
pub fn record_denied() {
    DENIED_COUNT.fetch_add(1, Ordering::Relaxed);
}

/// Record a `Monitor`-mode would-deny.
pub fn record_would_deny() {
    WOULD_DENY_COUNT.fetch_add(1, Ordering::Relaxed);
}

pub fn denied_count() -> u64 {
    DENIED_COUNT.load(Ordering::Relaxed)
}

pub fn would_deny_count() -> u64 {
    WOULD_DENY_COUNT.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enforce(entries: &[&str]) -> EgressPolicy {
        EgressPolicy::from_entries(EgressMode::Enforce, entries.iter().map(|s| s.to_string()))
    }

    #[test]
    fn off_allows_everything_but_still_mitms_ai() {
        let p = EgressPolicy::from_entries(EgressMode::Off, std::iter::empty());
        assert_eq!(p.decide("api.anthropic.com", 443), EgressDecision::Mitm);
        assert_eq!(p.decide("github.com", 443), EgressDecision::Allow);
        assert_eq!(p.decide("evil.example.com", 443), EgressDecision::Allow);
    }

    #[test]
    fn enforce_denies_unlisted_and_mitms_ai() {
        let p = enforce(&["github.com"]);
        assert_eq!(p.decide("api.openai.com", 443), EgressDecision::Mitm);
        assert_eq!(p.decide("github.com", 443), EgressDecision::Allow);
        assert_eq!(p.decide("exfil.evil.com", 443), EgressDecision::Deny);
    }

    /// Cloud model endpoints are reached through the proxy's own `bedrock/`,
    /// `vertex/` and `azure/` routes, not intercepted: a Bedrock request's
    /// SigV4 signature covers its body, so a redacted copy could not be
    /// forwarded under the agent's signature. A direct connection is therefore
    /// an ordinary host — refused under `enforce` unless allowed — never a
    /// tunnel that skips governance.
    #[test]
    fn cloud_model_endpoints_are_governed_routes_not_intercepted_hosts() {
        let p = enforce(&[]);
        for host in [
            "bedrock-runtime.us-east-1.amazonaws.com",
            "bedrock-mantle.us-east-1.api.aws",
            "us-east5-aiplatform.googleapis.com",
            "aiplatform.googleapis.com",
            "my-resource.openai.azure.com",
        ] {
            assert_eq!(p.decide(host, 443), EgressDecision::Deny, "{host}");
        }
        let allowed = enforce(&[".amazonaws.com"]);
        assert_eq!(
            allowed.decide("bedrock-runtime.us-east-1.amazonaws.com", 443),
            EgressDecision::Allow
        );
    }

    #[test]
    fn enforce_subdomain_and_suffix_rules() {
        let p = enforce(&["github.com", ".internal.corp"]);
        // bare-domain rule matches the domain and its subdomains
        assert_eq!(p.decide("github.com", 443), EgressDecision::Allow);
        assert_eq!(p.decide("codeload.github.com", 443), EgressDecision::Allow);
        // ".internal.corp" suffix rule
        assert_eq!(p.decide("db.internal.corp", 443), EgressDecision::Allow);
        assert_eq!(p.decide("internal.corp", 443), EgressDecision::Allow);
        // a suffix-attack host must NOT match the bare-domain rule
        assert_eq!(p.decide("notgithub.com", 443), EgressDecision::Deny);
    }

    #[test]
    fn enforce_cidr_matches_ip_literals_only() {
        let p = enforce(&["10.0.0.0/8", "192.168.1.5"]);
        assert_eq!(p.decide("10.4.5.6", 443), EgressDecision::Allow);
        assert_eq!(p.decide("192.168.1.5", 443), EgressDecision::Allow);
        // outside the range
        assert_eq!(p.decide("11.0.0.1", 443), EgressDecision::Deny);
        // a DNS name is never matched by a CIDR rule, even if it might resolve
        // into the range — we do not resolve in the decision path.
        assert_eq!(p.decide("host.example.com", 443), EgressDecision::Deny);
    }

    #[test]
    fn cidr_boundary_and_v6() {
        let p = enforce(&["203.0.113.0/24", "2001:db8::/32"]);
        assert_eq!(p.decide("203.0.113.255", 443), EgressDecision::Allow);
        assert_eq!(p.decide("203.0.114.0", 443), EgressDecision::Deny);
        assert_eq!(
            p.decide("2001:db8:dead:beef::1", 443),
            EgressDecision::Allow
        );
        assert_eq!(p.decide("2001:dead::1", 443), EgressDecision::Deny);
    }

    #[test]
    fn zero_prefix_matches_all_in_family() {
        let p = enforce(&["0.0.0.0/0"]);
        assert_eq!(p.decide("8.8.8.8", 443), EgressDecision::Allow);
        // but not a name (CIDR only matches IP literals)
        assert_eq!(p.decide("example.com", 443), EgressDecision::Deny);
    }

    #[test]
    fn monitor_never_denies_but_flags() {
        let p = EgressPolicy::from_entries(EgressMode::Monitor, ["github.com".to_string()]);
        assert_eq!(p.decide("api.anthropic.com", 443), EgressDecision::Mitm);
        assert_eq!(p.decide("github.com", 443), EgressDecision::Allow);
        // would be denied under Enforce, but Monitor lets it through + flags
        assert_eq!(p.decide("exfil.evil.com", 443), EgressDecision::WouldDeny);
    }

    #[test]
    fn a_sandbox_is_held_to_the_list_in_every_mode() {
        for mode in [EgressMode::Off, EgressMode::Monitor, EgressMode::Enforce] {
            let p = EgressPolicy::from_entries(mode, ["github.com".to_string()]);
            assert_eq!(p.decide_listed("api.anthropic.com"), EgressDecision::Mitm);
            assert_eq!(p.decide_listed("github.com"), EgressDecision::Allow);
            assert_eq!(p.decide_listed("exfil.evil.com"), EgressDecision::Deny);
        }
        // The mode still decides for everyone else.
        let off = EgressPolicy::from_entries(EgressMode::Off, std::iter::empty());
        assert_eq!(off.decide("exfil.evil.com", 443), EgressDecision::Allow);
    }

    #[test]
    fn ipv6_literals_are_not_mangled_by_port_stripping() {
        let p = enforce(&["2001:db8::/32"]);
        // bare IPv6 literal (the form that a naive split(':') breaks)
        assert_eq!(
            p.decide("2001:db8:dead:beef::1", 443),
            EgressDecision::Allow
        );
        // bracketed, no port
        assert_eq!(p.decide("[2001:db8::5]", 443), EgressDecision::Allow);
        // bracketed, with a port suffix that must be stripped
        assert_eq!(p.decide("[2001:db8::5]:8443", 443), EgressDecision::Allow);
        // outside the range, bracketed
        assert_eq!(p.decide("[2001:dead::1]:443", 443), EgressDecision::Deny);
    }

    #[test]
    fn ipv4_host_port_is_stripped() {
        let p = enforce(&["10.0.0.0/8"]);
        assert_eq!(p.decide("10.1.2.3:443", 443), EgressDecision::Allow);
    }

    #[test]
    fn host_matching_is_case_insensitive() {
        let p = enforce(&["GitHub.com"]);
        assert_eq!(p.decide("API.GITHUB.COM", 443), EgressDecision::Allow);
    }

    #[test]
    fn mode_parse_accepts_the_three_modes() {
        assert_eq!(EgressMode::parse("enforce"), Ok(EgressMode::Enforce));
        assert_eq!(EgressMode::parse("  Monitor "), Ok(EgressMode::Monitor));
        assert_eq!(EgressMode::parse("off"), Ok(EgressMode::Off));
    }

    #[test]
    fn an_unknown_mode_is_an_error_naming_the_valid_ones() {
        // A typo used to mean Off: egress control silently disabled.
        let err = EgressMode::parse("enfroce").unwrap_err();
        assert!(err.contains("\"enfroce\""), "{err}");
        assert!(err.contains("off, monitor or enforce"), "{err}");
        assert!(EgressMode::parse("on").is_err());
    }

    #[test]
    fn an_empty_env_mode_defers_to_config_and_a_bad_one_fails() {
        assert_eq!(
            EgressPolicy::resolve_mode(EgressMode::Monitor, None),
            Ok(EgressMode::Monitor)
        );
        assert_eq!(
            EgressPolicy::resolve_mode(EgressMode::Monitor, Some("  ")),
            Ok(EgressMode::Monitor)
        );
        assert_eq!(
            EgressPolicy::resolve_mode(EgressMode::Off, Some("enforce")),
            Ok(EgressMode::Enforce)
        );
        assert!(EgressPolicy::resolve_mode(EgressMode::Enforce, Some("enforced")).is_err());
    }

    #[test]
    fn an_unknown_config_mode_is_refused_with_the_valid_ones() {
        let err = serde_yaml::from_str::<EgressConfig>("mode: enfroce\n")
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("off") && err.contains("monitor") && err.contains("enforce"),
            "{err}"
        );
    }

    // ── Central policy distribution ───────────────────────────────────────

    fn write_egress_file(
        dir: &std::path::Path,
        workspace: &str,
        mode_json: &str,
        allow: &[&str],
        digest_over: &str,
    ) -> std::path::PathBuf {
        let digest = {
            let mut h = Sha256::new();
            h.update(digest_over.as_bytes());
            format!("{:x}", h.finalize())[..32].to_string()
        };
        let allow_json = allow
            .iter()
            .map(|a| format!("\"{a}\""))
            .collect::<Vec<_>>()
            .join(",");
        let text = format!(
            "{{\"workspace\":\"{workspace}\",\"digest\":\"{digest}\",\"mode\":{mode_json},\"allow\":[{allow_json}]}}"
        );
        let path = dir.join(format!("egress-{}.json", digest));
        std::fs::write(&path, text).unwrap();
        path
    }

    // A service bound to these trusts that only this machine reaches it. A
    // tunnel opened on a client's word would break that, whatever the mode.
    #[test]
    fn this_machine_link_local_and_metadata_addresses_are_local() {
        for ip in [
            "127.0.0.1",
            "127.8.9.10",
            "0.0.0.0",
            "::1",
            "::",
            "::ffff:127.0.0.1",
            "169.254.169.254",
            "169.254.170.2",
            "fe80::1",
            "fd00:ec2::254",
        ] {
            assert!(is_local_address(ip.parse().unwrap()), "{ip} is local");
        }
        // Addresses that are certainly some other machine: the documentation
        // ranges and public hosts. (A private address may be this machine's
        // own on the host that runs the test, so none is named here.)
        for ip in [
            "192.0.2.1",
            "198.51.100.7",
            "203.0.113.9",
            "8.8.8.8",
            "2606:4700::1111",
            "2001:db8::1",
        ] {
            assert!(!is_local_address(ip.parse().unwrap()), "{ip} is not local");
        }
    }

    /// The address this machine uses to reach the network, if it has one.
    /// Connecting a UDP socket sends nothing; it only picks the route.
    fn own_address() -> Option<IpAddr> {
        let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
        socket.connect("192.0.2.1:9").ok()?;
        let ip = socket.local_addr().ok()?.ip();
        (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
    }

    // The machine is reached by any address it holds, not only by loopback:
    // its LAN address, or the Docker bridge gateway a container knows it by.
    #[test]
    fn an_address_this_machine_holds_is_local() {
        let Some(own) = own_address() else {
            eprintln!("no network interface besides loopback; nothing to check");
            return;
        };
        assert!(is_local_address(own), "{own} is this machine");
        let off = EgressPolicy::from_entries(EgressMode::Off, std::iter::empty());
        assert!(off.refuses_local(own));
        let listed = EgressPolicy::from_entries(EgressMode::Off, [own.to_string()]);
        assert!(!listed.refuses_local(own));
    }

    // A bind that fails for want of descriptors or memory says nothing about
    // whose address it was, so the address is refused; one that fails because
    // the machine does not hold the address is the answer "not mine".
    #[cfg(unix)]
    #[test]
    fn a_bind_that_ran_out_of_resources_is_not_an_answer() {
        for code in [libc::EMFILE, libc::ENFILE, libc::ENOBUFS, libc::ENOMEM] {
            assert!(could_not_ask(&std::io::Error::from_raw_os_error(code)));
        }
        let not_mine = std::io::Error::from_raw_os_error(libc::EADDRNOTAVAIL);
        assert!(!could_not_ask(&not_mine));
        assert!(!could_not_ask(&std::io::Error::other("no code")));
    }

    // The proxy's neighbours: a database, a cache, a control plane. The
    // internet cannot reach them; the proxy can.
    #[test]
    fn private_network_addresses_are_recognised() {
        for ip in [
            "10.0.0.5",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.42",
            "100.64.0.1",
            "100.127.255.254",
            "fd12:3456::1",
            "::ffff:10.0.0.5",
        ] {
            assert!(is_private_network(ip.parse().unwrap()), "{ip} is private");
        }
        for ip in [
            "8.8.8.8",
            "172.32.0.1",
            "100.128.0.1",
            "192.0.2.1",
            "2606:4700::1111",
        ] {
            assert!(
                !is_private_network(ip.parse().unwrap()),
                "{ip} is not private"
            );
        }
    }

    // A client on another machine (a key holder on a shared gateway) must not
    // use the proxy to reach the proxy's private network. This machine's own
    // clients may, as before: a local proxy fronts internal hosts on purpose.
    #[test]
    fn a_private_address_is_refused_for_a_client_on_another_machine_only() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        for mode in [EgressMode::Off, EgressMode::Monitor, EgressMode::Enforce] {
            let policy = EgressPolicy::from_entries(mode, ["db.internal".to_string()]);
            assert!(policy.refuses_target(ip("10.0.0.5"), true), "{mode:?}");
            assert!(!policy.refuses_target(ip("10.0.0.5"), false), "{mode:?}");
            // A public address is the mode's business either way.
            assert!(!policy.refuses_target(ip("8.8.8.8"), true), "{mode:?}");
            // This machine is refused whoever asks.
            assert!(policy.refuses_target(ip("127.0.0.1"), true), "{mode:?}");
            assert!(policy.refuses_target(ip("127.0.0.1"), false), "{mode:?}");

            let listed = EgressPolicy::from_entries(mode, ["10.0.0.0/8".to_string()]);
            assert!(!listed.refuses_target(ip("10.0.0.5"), true), "{mode:?}");
            assert!(listed.refuses_target(ip("192.168.1.42"), true), "{mode:?}");
        }
    }

    // Two addresses that look public and are not: Azure's platform endpoint,
    // which only the VM itself reaches, and an IPv4 address carried inside
    // the NAT64 prefix, which is that IPv4 address.
    #[test]
    fn a_platform_endpoint_and_a_nat64_address_are_what_they_point_at() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(is_local_address(ip("168.63.129.16")));
        assert!(
            is_local_address(ip("64:ff9b::7f00:1")),
            "127.0.0.1 in NAT64"
        );
        assert!(
            is_local_address(ip("64:ff9b::a9fe:a9fe")),
            "169.254.169.254 in NAT64"
        );
        assert!(
            is_private_network(ip("64:ff9b::a00:5")),
            "10.0.0.5 in NAT64"
        );
        assert!(
            !is_private_network(ip("64:ff9b::808:808")),
            "8.8.8.8 in NAT64"
        );
        assert!(!is_local_address(ip("64:ff9b::808:808")));

        let off = EgressPolicy::from_entries(EgressMode::Off, std::iter::empty());
        assert!(off.refuses_target(ip("64:ff9b::a00:5"), true));
        let listed = EgressPolicy::from_entries(EgressMode::Off, ["10.0.0.0/8".to_string()]);
        assert!(!listed.refuses_target(ip("64:ff9b::a00:5"), true));
    }

    // An address listed in its IPv4-mapped form is that same address.
    #[test]
    fn a_mapped_address_on_the_allow_list_opens_the_mapped_target() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let mapped = EgressPolicy::from_entries(EgressMode::Off, ["::ffff:127.0.0.1".to_string()]);
        assert!(!mapped.refuses_local(ip("::ffff:127.0.0.1")));
        assert!(mapped.refuses_local(ip("::ffff:127.0.0.2")));
        assert!(mapped.refuses_local(ip("::1")));
    }

    #[test]
    fn a_local_address_is_refused_in_every_mode_unless_its_address_is_listed() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        for mode in [EgressMode::Off, EgressMode::Monitor, EgressMode::Enforce] {
            // A host entry does not open it: a name can resolve anywhere.
            let by_name = EgressPolicy::from_entries(
                mode,
                ["localhost".to_string(), "example.com".to_string()],
            );
            assert!(by_name.refuses_local(ip("127.0.0.1")), "{mode:?}");
            assert!(by_name.refuses_local(ip("169.254.169.254")), "{mode:?}");
            assert!(!by_name.refuses_local(ip("10.0.0.5")), "{mode:?}");

            let by_address = EgressPolicy::from_entries(
                mode,
                ["127.0.0.1".to_string(), "169.254.0.0/16".to_string()],
            );
            assert!(!by_address.refuses_local(ip("127.0.0.1")), "{mode:?}");
            assert!(
                !by_address.refuses_local(ip("::ffff:127.0.0.1")),
                "{mode:?}"
            );
            assert!(!by_address.refuses_local(ip("169.254.169.254")), "{mode:?}");
            assert!(by_address.refuses_local(ip("::1")), "{mode:?}");
            assert!(by_address.refuses_local(ip("127.0.0.2")), "{mode:?}");
        }
    }

    #[test]
    fn central_file_loads_and_verifies_digest() {
        let dir = std::env::temp_dir();
        // canonical = "enforce\ngithub.com\n10.0.0.0/8"
        let p = write_egress_file(
            &dir,
            "wk_1",
            "\"enforce\"",
            &["github.com", "10.0.0.0/8"],
            "enforce\ngithub.com\n10.0.0.0/8",
        );
        let central = load_local_egress_file(&p, Some("wk_1")).expect("valid file loads");
        assert_eq!(central.mode, Some(EgressMode::Enforce));
        assert_eq!(
            central.allow,
            vec!["github.com".to_string(), "10.0.0.0/8".to_string()]
        );
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn central_file_null_mode_means_unconfigured() {
        let dir = std::env::temp_dir();
        let p = write_egress_file(&dir, "wk_1", "null", &[], "");
        let central = load_local_egress_file(&p, Some("wk_1")).expect("loads");
        assert_eq!(central.mode, None); // central management not configured
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn central_file_rejected_on_digest_mismatch() {
        let dir = std::env::temp_dir();
        // digest computed over the WRONG canonical → must be rejected (tamper/truncation)
        let p = write_egress_file(
            &dir,
            "wk_1",
            "\"enforce\"",
            &["github.com"],
            "enforce\nWRONG",
        );
        assert!(load_local_egress_file(&p, Some("wk_1")).is_none());
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn central_file_rejected_for_foreign_workspace() {
        let dir = std::env::temp_dir();
        let p = write_egress_file(&dir, "wk_OTHER", "\"enforce\"", &[], "enforce");
        // proxy expects wk_1 but the file is for wk_OTHER → refuse
        assert!(load_local_egress_file(&p, Some("wk_1")).is_none());
        // with no expected workspace, it is accepted (trusts the protected-path file)
        assert!(load_local_egress_file(&p, None).is_some());
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn with_central_mode_authoritative_allow_unioned() {
        let base = enforce(&["local.corp"]); // Enforce, allow local.corp
                                             // central: monitor + allow github.com
        let merged = base.with_central(Some(EgressMode::Monitor), &["github.com".to_string()]);
        assert_eq!(merged.mode(), EgressMode::Monitor); // central mode wins
                                                        // both local and central allow entries survive
        assert_eq!(merged.decide("local.corp", 443), EgressDecision::Allow);
        assert_eq!(merged.decide("github.com", 443), EgressDecision::Allow);
        // central mode None leaves local mode untouched
        let merged2 = base.with_central(None, &["github.com".to_string()]);
        assert_eq!(merged2.mode(), EgressMode::Enforce);
        assert_eq!(merged2.decide("github.com", 443), EgressDecision::Allow);
    }

    #[test]
    fn uninitialised_global_is_off() {
        // Without init_global_policy(), the accessor must behave as Off so an
        // uninitialised policy never denies.
        assert_eq!(global_policy().mode(), EgressMode::Off);
        assert_eq!(
            global_policy().decide("anything.com", 443),
            EgressDecision::Allow
        );
    }
}
