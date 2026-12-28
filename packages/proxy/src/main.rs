//! Intutic Proxy Gateway
//!
//! Single entry point. Loads config, selects a storage backend (Valkey when
//! reachable, in-memory otherwise), initializes the WASM plugin chain, and
//! starts the axum HTTP server.
//!
//! Architecture: See docs/lld/02-proxy-gateway.lld.md

use intutic_proxy::{
    chaos, config, dlp, egress_policy, firewall, gateway, listen, proxy, router, routing, sops,
    store, telemetry, wasm,
};
#[cfg(feature = "control-plane")]
use intutic_proxy::{heartbeat, reports};

use std::net::SocketAddr;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

/// The uid `enforce` exempts when `--uid` is not given: the account that runs
/// `intutic start`. That is the current user, except under `sudo`, where the
/// process runs as root but the proxy runs as the invoking user, whose uid
/// sudo exports as `SUDO_UID`. Exempting root there would leave the user's
/// proxy denied egress.
#[cfg(any(unix, test))]
fn default_proxy_uid(current_uid: u32, sudo_uid: Option<&str>) -> u32 {
    if current_uid == 0 {
        if let Some(uid) = sudo_uid.and_then(|s| s.trim().parse::<u32>().ok()) {
            return uid;
        }
    }
    current_uid
}

/// Build an `EgressEnforceConfig` from `enforce` subcommand flags. Defaults the
/// proxy uid on unix to [`default_proxy_uid`] — the user who runs both
/// `intutic start` and `sudo intutic enforce apply`; override with `--uid`
/// when the proxy runs as a different account.
fn egress_enforce_config_from_flags(
    flags: &[String],
) -> anyhow::Result<firewall::EgressEnforceConfig> {
    let mut cfg = firewall::EgressEnforceConfig::default();
    #[cfg(unix)]
    if cfg.proxy_uid.is_none() {
        let sudo_uid = std::env::var("SUDO_UID").ok();
        cfg.proxy_uid = Some(default_proxy_uid(
            unsafe { libc::getuid() },
            sudo_uid.as_deref(),
        ));
    }
    let mut i = 0;
    while i < flags.len() {
        match flags[i].as_str() {
            "--port" => {
                i += 1;
                cfg.proxy_port = flags
                    .get(i)
                    .ok_or_else(|| anyhow::anyhow!("--port needs a value"))?
                    .parse()?;
            }
            "--uid" => {
                i += 1;
                cfg.proxy_uid = Some(
                    flags
                        .get(i)
                        .ok_or_else(|| anyhow::anyhow!("--uid needs a value"))?
                        .parse()?,
                );
            }
            "--allow" => {
                i += 1;
                let v = flags
                    .get(i)
                    .ok_or_else(|| anyhow::anyhow!("--allow needs a comma-separated value"))?;
                cfg.allow_cidrs.extend(
                    v.split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                );
            }
            "--no-dns" => cfg.allow_dns = false,
            "--no-uid" => cfg.proxy_uid = None,
            "--platform" => {
                i += 1;
                cfg.platform = match flags
                    .get(i)
                    .ok_or_else(|| anyhow::anyhow!("--platform needs linux|macos|windows"))?
                    .as_str()
                {
                    "linux" => firewall::Platform::Linux,
                    "macos" | "darwin" => firewall::Platform::MacOs,
                    "windows" => firewall::Platform::Windows,
                    other => anyhow::bail!("unknown platform '{other}'"),
                };
            }
            other => anyhow::bail!("unknown flag '{other}' for enforce"),
        }
        i += 1;
    }
    Ok(cfg)
}

/// `intutic-proxy enforce <generate|apply|remove|status>` — the L2 host
/// firewall. `generate` prints the ruleset (no privilege);
/// `apply`/`remove` change the host firewall (privileged); `status` reports.
fn handle_enforce(args: &[String]) -> anyhow::Result<()> {
    let sub = args.first().map(String::as_str).unwrap_or("status");
    let cfg = egress_enforce_config_from_flags(args.get(1..).unwrap_or(&[]))?;
    match sub {
        "generate" => {
            // The generated ruleset is what the operator asked to see, on
            // stdout, to review before `apply`. The "uid" in it is the
            // numeric OS user the proxy runs as (`--uid`, default the current
            // user, or the invoking user under sudo) — an exemption in a firewall rule, not a credential.
            print!("{}", firewall::generate_egress_enforcement(&cfg)); // codeql[rust/cleartext-logging]
            Ok(())
        }
        "apply" => {
            let st = firewall::apply_egress_enforcement(&cfg)?;
            println!(
                "egress enforcement applied — backend={} active={} ({})",
                st.backend, st.active, st.detail
            );
            Ok(())
        }
        "remove" => {
            firewall::remove_egress_enforcement(cfg.platform)?;
            println!("egress enforcement removed");
            Ok(())
        }
        "status" => {
            let st = firewall::status_egress_enforcement(cfg.platform);
            println!(
                "{}",
                serde_json::json!({
                    "backend": st.backend,
                    "active": st.active,
                    "detail": st.detail,
                })
            );
            Ok(())
        }
        other => {
            anyhow::bail!("unknown enforce subcommand '{other}' (generate|apply|remove|status)")
        }
    }
}

/// How long a chaos run's proxy, told to stop, waits for its streamed calls to
/// be recorded. A call a fault cut is recorded when the provider's next chunk
/// shows its stream's task that the client has gone, which for a model still
/// generating is a moment; one the provider sends nothing more on within this
/// is left out of the run's cost. `intutic chaos run` waits longer than
/// this before it kills the proxy (`startProxy` in the CLI's chaos command).
const STOP_RECORDS_WITHIN: std::time::Duration = std::time::Duration::from_secs(10);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Subcommand dispatch. `intutic-proxy enforce ...` manages the L2
    // default-deny egress firewall and exits, rather than starting the server.
    // Hand-rolled to avoid pulling clap into a binary that otherwise takes no
    // arguments.
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.first().map(String::as_str) == Some("enforce") {
        return handle_enforce(argv.get(1..).unwrap_or(&[]));
    }

    #[cfg(windows)]
    intutic_proxy::paths::move_from_appdata();

    // Read OTEL endpoint
    let otel_endpoint = std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT")
        .unwrap_or_else(|_| "http://127.0.0.1:4317".to_string());
    let service_name =
        std::env::var("OTEL_SERVICE_NAME").unwrap_or_else(|_| "intutic-proxy".to_string());

    // Register the W3C trace-context + baggage propagators as the global
    // default. Must run unconditionally (not just inside the
    // `OTEL_EXPORTER_OTLP_ENDPOINT` branch below) so header extraction in
    // `handle_proxy` and W3C `baggage`-based graph identity (see graph.rs)
    // work even when span export itself is off. See otel_propagation.rs for
    // why this exists.
    intutic_proxy::otel_propagation::install_default_propagator();

    // Initialize OpenTelemetry tracer.
    //
    // opentelemetry 0.32 removed the `new_pipeline()` builder chain in favour of
    // constructing the exporter and provider explicitly. The provider is kept
    // rather than discarded so shutdown can flush pending spans — the old
    // `global::shutdown_tracer_provider()` no longer exists.
    let (otel_layer, tracer_provider, meter_provider) =
        if std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT").is_ok() {
            use opentelemetry::trace::TracerProvider;
            use opentelemetry_otlp::{MetricExporter, SpanExporter, WithExportConfig};
            use opentelemetry_sdk::metrics::SdkMeterProvider;
            use opentelemetry_sdk::trace::{Sampler, SdkTracerProvider};
            use opentelemetry_sdk::Resource;

            let resource = Resource::builder().with_service_name(service_name).build();

            let exporter = SpanExporter::builder()
                .with_tonic()
                .with_endpoint(otel_endpoint.clone())
                .build()
                .expect("Failed to build OTLP span exporter");

            let provider = SdkTracerProvider::builder()
                .with_batch_exporter(exporter)
                .with_sampler(Sampler::AlwaysOn)
                .with_resource(resource.clone())
                .build();

            let tracer = provider.tracer("intutic-proxy");
            let layer = tracing_opentelemetry::layer().with_tracer(tracer);

            // Metrics: same endpoint, same gate, mirror of the tracer pattern.
            // Push over OTLP — see metrics.rs for why there is no
            // /metrics pull endpoint. Installed as the global provider BEFORE any
            // instrument is first used: metrics.rs's LazyLock instruments bind
            // whichever provider is global at first deref, and the first deref is
            // either register_observables() below or a per-request record, both
            // after this line.
            let metric_exporter = MetricExporter::builder()
                .with_tonic()
                .with_endpoint(otel_endpoint.clone())
                .build()
                .expect("Failed to build OTLP metric exporter");

            let meters = SdkMeterProvider::builder()
                .with_periodic_exporter(metric_exporter)
                .with_resource(resource)
                .build();
            opentelemetry::global::set_meter_provider(meters.clone());

            (Some(layer), Some(provider), Some(meters))
        } else {
            (None, None, None)
        };

    // Bridge the egress atomics as observable counters. A no-op when no
    // meter provider was installed above.
    let _egress_observables = intutic_proxy::metrics::register_observables();

    // Initialize tracing registry
    let registry = tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "intutic_proxy=info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer());

    if let Some(otel_layer) = otel_layer {
        registry.with(otel_layer).init();
        tracing::info!(
            "OpenTelemetry tracing initialized targeting {}",
            otel_endpoint
        );
    } else {
        registry.init();
        tracing::info!("Stdout-only tracing initialized");
    }

    tracing::info!("Intutic Proxy Gateway starting...");

    // Minted here rather than on the first request, so the id is in the boot log
    // next to everything else about this process. Every trace published from now
    // on carries it as `proxy_instance_id`.
    tracing::info!(
        proxy_instance_id = proxy::proxy_instance_id(),
        "Proxy instance id minted for this process"
    );

    // Resolve the SOP set now, so an empty one is reported at boot rather than
    // silently at whichever request happens to arrive first.
    sops::report_at_startup();

    // A chaos plan, when the chaos runner started this process for one
    // repetition. A set but invalid plan refuses the boot: running with the
    // plan silently ignored would score the agent against faults that never
    // fired.
    match chaos::init_from_env() {
        Ok(Some(c)) => tracing::warn!(
            run_id = %c.plan().run_id,
            repetition = c.plan().repetition,
            faults = c.plan().faults.len(),
            "Chaos plan loaded — this proxy injects faults into allowed requests"
        ),
        Ok(None) => {}
        Err(e) => {
            tracing::error!(error = %e, "Chaos: refusing to start");
            anyhow::bail!(e);
        }
    }

    // A chaos run stops this proxy when the agent has finished. A call a
    // stream fault cut may not be on record yet: stop after it is, not at the
    // request. The run asks by closing this proxy's stdin, which works on
    // every platform (Windows has no SIGTERM: a process told to stop there is
    // ended at once), and on Unix also by SIGTERM, which a proxy from before
    // the stdin request understands. Without a plan both are left as they were.
    if chaos::active().is_some() && std::env::var_os("INTUTIC_CHAOS_STOP_ON_STDIN_CLOSE").is_some()
    {
        tokio::spawn(async move {
            // Ends at end of file or on a read error; either is the request.
            let _ = tokio::io::copy(&mut tokio::io::stdin(), &mut tokio::io::sink()).await;
            chaos::finish_recording(STOP_RECORDS_WITHIN).await;
            std::process::exit(0);
        });
    }
    #[cfg(unix)]
    if chaos::active().is_some() {
        let mut stop = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::spawn(async move {
            stop.recv().await;
            chaos::finish_recording(STOP_RECORDS_WITHIN).await;
            std::process::exit(0);
        });
    }

    // Load configuration
    let config_path = std::env::var("CONFIG_PATH").unwrap_or_else(|_| "config.yaml".to_string());
    let config = config::load_config(&config_path)?;
    tracing::info!("Config loaded from {}", config_path);
    // A proxy built without the control-plane clients cannot be managed, and
    // running on regardless would serve a deployment its operator believes is
    // authenticated and budgeted with neither.
    #[cfg(not(feature = "control-plane"))]
    if config
        .intutic_settings
        .policy
        .control_plane_url
        .as_deref()
        .is_some_and(|u| !u.trim().is_empty())
    {
        anyhow::bail!(
            "A control plane is configured (CONTROL_PLANE_URL or \
             intutic_settings.policy.control_plane_url), but this proxy was built without the \
             `control-plane` feature and has no code to talk to one. Unset it to run \
             standalone, or use a build made with `--features control-plane`."
        );
    }
    // `model_list` entries that name a cloud model (`bedrock/…`, `vertex/…`,
    // `azure/…`) become aliases the router resolves (`cloud::resolve`).
    intutic_proxy::cloud::install_aliases(&config.model_list);

    // Install the L1 egress policy before the first request. The
    // mode is logged at boot so an operator running in Enforce sees it in the
    // first lines of log, not after the first denied connection.
    //
    // The config/env policy is the base; a central policy the sync-daemon
    // distributed to `~/.intutic/hooks/egress-policy.json` is layered on top
    // (mode authoritative, allow-lists unioned) so an admin can manage
    // enforcement centrally. The file is re-read on a timer below, so a mid-
    // session policy change reaches this running proxy without a restart.
    let base_egress =
        egress_policy::EgressPolicy::from_config_and_env(&config.intutic_settings.egress)?;
    let egress_file = egress_policy::default_egress_policy_path();
    let expected_ws = std::env::var("INTUTIC_WORKSPACE_ID")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let initial_egress =
        match egress_policy::load_local_egress_file(&egress_file, expected_ws.as_deref()) {
            Some(central) => {
                tracing::info!(
                    ?central.mode,
                    count = central.allow.len(),
                    "Egress: central policy loaded from {}",
                    egress_file.display()
                );
                base_egress.with_central(central.mode, &central.allow)
            }
            None => base_egress.clone(),
        };
    let egress_mode = egress_policy::init_global_policy(initial_egress);

    // Hot-reload the central policy on a timer, so an admin flipping the
    // workspace to enforce/monitor reaches a running proxy this cycle. Absent or
    // invalid file → keep the current policy (fail toward the stricter side; a
    // stopped daemon must not relax enforcement).
    {
        let base = base_egress.clone();
        let path = egress_file.clone();
        let ws = expected_ws.clone();
        let reload_secs = std::env::var("INTUTIC_EGRESS_RELOAD_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&s| s > 0)
            .unwrap_or(30);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(reload_secs));
            interval.tick().await; // the immediate first tick is the startup load above
            loop {
                interval.tick().await;
                if let Some(central) = egress_policy::load_local_egress_file(&path, ws.as_deref()) {
                    let merged = base.with_central(central.mode, &central.allow);
                    egress_policy::swap_global_policy(merged);
                }
            }
        });
    }

    match egress_mode {
        egress_policy::EgressMode::Off => tracing::info!(
            "Egress policy: OFF — every non-AI host is tunnelled (no egress control). \
             Set intutic_settings.egress.mode or INTUTIC_EGRESS_MODE to monitor/enforce."
        ),
        egress_policy::EgressMode::Monitor => tracing::info!(
            "Egress policy: MONITOR — nothing is denied; connections that would be denied \
             under enforce are logged as egress_would_deny. Visible at GET /intutic/egress."
        ),
        egress_policy::EgressMode::Enforce => tracing::warn!(
            "Egress policy: ENFORCE — non-AI hosts are denied unless on the allow policy. \
             Denials are logged and counted at GET /intutic/egress."
        ),
    }

    // Install the L2 hosted-gateway front door
    // before the first request. Off by default — a single-tenant local proxy or
    // an enterprise self-hosted deployment keeps today's behaviour (any bearer
    // token accepted, opportunistic credential capture for a developer's own
    // OAuth/API key). Logged at WARN when on, since it changes what a caller
    // can authenticate with.
    let gateway_cfg = gateway::GatewayConfig::from_config_and_env(&config.intutic_settings.gateway);
    let require_vk = gateway::init_gateway_config(gateway_cfg);
    // The decide engine the SOPs' decide rules are asked on: engine.json and
    // the INTUTIC_DECIDE_* variables, read once here.
    intutic_proxy::decide::gateway::install_from_env();
    if require_vk {
        tracing::warn!(
            "Gateway front door: REQUIRE_VK — only vk_ virtual keys are accepted; every other \
             bearer token is refused with 401 before workspace resolution or credential capture."
        );
    } else {
        tracing::info!(
            "Gateway front door: off — any bearer token is accepted (today's single-tenant \
             behaviour). Set intutic_settings.gateway.require_vk or \
             INTUTIC_GATEWAY_REQUIRE_VK=true for a shared multi-tenant gateway."
        );
    }
    if gateway::requires_provisioned_key() && gateway::gateway_config().provisioned_key_paid_only {
        tracing::warn!(
            "Gateway front door: REQUIRE_PROVISIONED_KEY=paid — a workspace the \
             control plane marks byokRequired (paid plan, not in a trial, not exempt) with no \
             provisioned upstream API key is refused with 402; trials and exempt workspaces \
             ride this pod's shared provider key."
        );
    } else if gateway::requires_provisioned_key() {
        tracing::warn!(
            "Gateway front door: REQUIRE_PROVISIONED_KEY — a workspace with no \
             deliberately provisioned upstream API key is refused with 402 rather than falling \
             back to this pod's shared provider key."
        );
    } else {
        tracing::info!(
            "Gateway front door: BYO-key enforcement off — an unprovisioned workspace rides the \
             shared provider key (today's behaviour). Set \
             intutic_settings.gateway.require_provisioned_key or \
             INTUTIC_GATEWAY_REQUIRE_PROVISIONED_KEY=true (every workspace) or =paid (paying \
             workspaces only) to require a workspace provision its own key."
        );
    }

    // How a request's upstream wire is picked. Read again per request, like the
    // upstream URLs; a value that is not a mode refuses the start rather than
    // routing by model name behind a gateway the operator said serves every wire.
    let upstream_wire =
        proxy::UpstreamWire::parse(std::env::var("INTUTIC_UPSTREAM_WIRE").ok().as_deref())
            .map_err(anyhow::Error::msg)?;
    if upstream_wire == proxy::UpstreamWire::Passthrough {
        tracing::info!(
            "Upstream wire: passthrough — /v1/messages, /v1/chat/completions and /v1/responses \
             requests are forwarded in the wire they arrived in, model name unchanged, to that \
             wire's upstream (UPSTREAM_URL unless ANTHROPIC_UPSTREAM_URL or \
             OPENAI_UPSTREAM_URL is set)."
        );
        let set = |name: &str| std::env::var(name).is_ok_and(|v| !v.trim().is_empty());
        let both_wires_set = set("ANTHROPIC_UPSTREAM_URL") && set("OPENAI_UPSTREAM_URL");
        if !set("UPSTREAM_URL") && !both_wires_set {
            tracing::warn!(
                "INTUTIC_UPSTREAM_WIRE=passthrough without UPSTREAM_URL: a wire with no upstream \
                 variable goes to its provider's public API (api.anthropic.com, api.openai.com) \
                 whatever model the request names."
            );
        }
    }

    // Install operator DLP patterns before anything can serve a request.
    //
    // Fail the boot on a bad pattern rather than starting a proxy whose
    // operator believes it is enforcing rules it silently dropped. A DLP
    // scanner that is quietly missing half its patterns is worse than one that
    // refuses to start, because nothing downstream can tell the difference.
    match dlp::install_custom_patterns(&config.intutic_settings.dlp.patterns) {
        Ok(0) => {}
        Ok(n) => tracing::info!(count = n, "DLP: operator patterns installed from config"),
        Err(e) => {
            tracing::error!(error = %e, "DLP: refusing to start");
            anyhow::bail!(e);
        }
    }
    match dlp::install_pii_actions(&config.intutic_settings.dlp.detectors) {
        Ok(actions) => tracing::info!(?actions, "DLP: PII detector actions"),
        Err(e) => {
            tracing::error!(error = %e, "DLP: refusing to start");
            anyhow::bail!(e);
        }
    }

    // ── Storage backend ───────────────────────────────────────────────
    //
    // Valkey is not required. Falling back to standalone is deliberately
    // permissive so that open-core users hit zero friction — that failure was
    // exactly what left the documented install unable to reach a running proxy
    // (issue #1).
    //
    // Permissive everywhere except one case, which is a security boundary
    // rather than a preference. Standalone means `NullControlPlaneCache`, and
    // that reports every virtual key as `Unmanaged` — correct when no control
    // plane exists, an authentication bypass when one does but is merely
    // unreachable. So the rule is intent-based:
    //
    //   * `CONTROL_PLANE_URL` set → this deployment is managed. Valkey holds the
    //     auth and budget cache it depends on, so an unreachable Valkey is a
    //     hard error. Never silently degrade a managed deployment into an
    //     unauthenticated one.
    //   * otherwise → standalone on any failure, with a log line saying what is
    //     inactive.
    //
    // `INTUTIC_STANDALONE=1` forces standalone regardless, so a stray Valkey on
    // the default port cannot silently opt a deployment back in.
    let standalone_forced = std::env::var("INTUTIC_STANDALONE")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let managed = std::env::var("CONTROL_PLANE_URL")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let valkey_url =
        std::env::var("VALKEY_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379".to_string());
    // What the log lines below name: the URL can carry the Valkey password.
    let valkey_url_shown = telemetry::redact_url(&valkey_url);

    if standalone_forced && managed {
        return Err(anyhow::anyhow!(
            "INTUTIC_STANDALONE and CONTROL_PLANE_URL are both set, which ask for \
             opposite things: standalone has no control plane. Unset one."
        ));
    }

    // When falling back is allowed, the probe is bounded. `ConnectionManager`
    // retries with exponential backoff, which takes ~9s even on an immediate
    // connection-refused — silent dead air on first run for precisely the
    // no-Docker user this fallback exists for. Managed deployments keep the
    // full retry budget, since there the connection is required and worth
    // waiting for.
    const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

    let valkey = if standalone_forced {
        tracing::info!("INTUTIC_STANDALONE set — running standalone, not probing for Valkey.");
        None
    } else if !managed {
        match tokio::time::timeout(PROBE_TIMEOUT, telemetry::connect_valkey(&valkey_url)).await {
            Ok(Ok(v)) => {
                tracing::info!("Connected to Valkey at {}", valkey_url_shown);
                Some(v)
            }
            Ok(Err(e)) => {
                tracing::info!(
                    "No Valkey at {} ({}). Running standalone — bandit learning persists to \
                     ~/.intutic, the response cache is in-memory, and control-plane features \
                     (auth, budgets, WASM rule distribution, auto-judge) are inactive. \
                     Connect a control plane with CONTROL_PLANE_URL to enable them.",
                    valkey_url_shown,
                    e
                );
                None
            }
            Err(_) => {
                tracing::info!(
                    "Valkey at {} did not answer within {:?}. Running standalone; \
                     set VALKEY_URL if it lives elsewhere.",
                    valkey_url_shown,
                    PROBE_TIMEOUT
                );
                None
            }
        }
    } else {
        match telemetry::connect_valkey(&valkey_url).await {
            Ok(v) => {
                tracing::info!("Connected to Valkey at {}", valkey_url_shown);
                Some(v)
            }
            Err(e) => {
                return Err(anyhow::anyhow!(
                    "Could not connect to Valkey at {valkey_url_shown}: {e}\n\n\
                     CONTROL_PLANE_URL is set, so this proxy is control-plane managed and \
                     Valkey holds the auth and budget cache it depends on. Running without \
                     it would leave requests unauthenticated, so this is fatal rather than \
                     a fallback.\n\n  \
                     docker run -d --name intutic-valkey -p 127.0.0.1:6379:6379 valkey/valkey:8-alpine\n\n\
                     Point elsewhere with VALKEY_URL=redis://host:port."
                ));
            }
        }
    };

    // Self-hosted gateway registration — INTUTIC_GATEWAY_TOKEN and
    // INTUTIC_GATEWAY_ID, both set together when the dashboard's gateway
    // registration flow provisions this deployment. Absent (the default: SaaS
    // gateway, single-tenant local proxy, or a self-hosted deployment that
    // hasn't opted in), there is no background task and no outbound call.
    #[cfg(feature = "control-plane")]
    let gateway = heartbeat::HeartbeatConfig::from_env();
    // Its Valkey is its own, which the control plane neither writes nor listens
    // on. A managed cell is registered too, but its Valkey is one the control
    // plane does.
    #[cfg(feature = "control-plane")]
    let outbox = gateway
        .as_ref()
        .filter(|_| intutic_proxy::gateway::cell_org_pin().is_none())
        .zip(valkey.as_ref())
        .map(|(gw, conn)| store::Outbox::new(conn.clone(), &gw.gateway_id));
    #[cfg(not(feature = "control-plane"))]
    let outbox: Option<store::Outbox> = None;

    let (store, control_plane): (
        std::sync::Arc<dyn store::LocalStore>,
        std::sync::Arc<dyn store::ControlPlaneCache>,
    ) = match &valkey {
        Some(conn) => {
            // Provider credentials in Valkey are sealed by the control plane
            // under ENCRYPTION_KEY (credential_crypto.rs); without it, an
            // encrypted credential is refused rather than sent upstream.
            let credential_keys = intutic_proxy::credential_crypto::CredentialKeyring::from_env();
            // Announced with or without a key: a proxy that holds none must
            // still hold the control plane back from sealing what it reads.
            store::spawn_credential_key_announcer(
                conn.clone(),
                credential_keys
                    .as_ref()
                    .map(|k| k.ids())
                    .unwrap_or_default(),
            );
            match &credential_keys {
                Some(keys) => {
                    tracing::info!(
                        key_id = keys.current_id(),
                        "provider credential encryption key loaded"
                    );
                }
                None if managed => tracing::warn!(
                    "ENCRYPTION_KEY is not set: provider credentials the control plane stored encrypted cannot be used"
                ),
                None => {}
            }
            // Not when managed: a workspace may still be served on such a key.
            if !managed {
                match store::remove_captured_credentials(conn).await {
                    Ok(0) => {}
                    Ok(n) => tracing::info!(
                        "removed {n} provider key(s) that an earlier version had stored in Valkey without encryption"
                    ),
                    Err(e) => tracing::warn!(
                        "could not look for provider keys that an earlier version stored in Valkey: {e}"
                    ),
                }
            }
            let store: std::sync::Arc<dyn store::LocalStore> = std::sync::Arc::new(
                store::ValkeyStore::new(conn.clone())
                    .with_credential_keyring(credential_keys)
                    .with_outbox(outbox.clone()),
            );
            // Upgrading from standalone must not reset the workspace to cold
            // start. Seeds only arms Valkey does not already have, so this is a
            // no-op on every boot after the first.
            match store::migrate_local_learning(&store, &store::local_snapshot_path()).await {
                Ok(0) => {}
                Ok(n) => {
                    tracing::info!("carried {} bandit arm(s) over from standalone learning", n)
                }
                Err(e) => tracing::warn!("could not carry over standalone learning: {}", e),
            }
            (
                store,
                std::sync::Arc::new(
                    store::ValkeyControlPlaneCache::new(conn.clone()).with_outbox(outbox.clone()),
                ),
            )
        }
        // Standalone learns across restarts; losing every arm on each boot
        // would mean the `>= 20 pulls` gate never opens for a per-session CLI
        // proxy, and intelligent routing would never activate.
        None => (
            std::sync::Arc::new(store::MemoryStore::durable()),
            std::sync::Arc::new(store::NullControlPlaneCache),
        ),
    };

    // Mirroring issues a SECOND, fully billed upstream call per sampled
    // request. Standalone has no control plane to publish the comparison
    // to — `NullControlPlaneCache::publish_mirror_pair` only `debug!`s the
    // result — so a workspace could be paying for mirrored calls whose
    // outcome is visible only at debug log level. `valkey.is_none()`, not a
    // separately-tracked bool: it is exactly the condition the match above
    // branches on.
    if valkey.is_none()
        && routing::mirror::mirroring_is_configured(&config.intutic_settings.routing)
    {
        tracing::warn!(
            mirror_sample_rate = config.intutic_settings.routing.mirror_sample_rate,
            "Running standalone with mirroring configured — mirrored requests are billed \
             (a second live upstream call per sampled request) but their comparison result \
             is discarded, not published anywhere. Set mirror_sample_rate to 0 to stop paying \
             for it, or connect a control plane to see the results."
        );
    }

    // Initialize WASM plugin registry (control plane + local ~/.intutic/wasm rules)
    let wasm_registry =
        wasm::registry::PluginRegistry::new(config.intutic_settings.wasm_local_dir.as_deref())
            .await?;
    tracing::info!(
        "WASM plugin registry initialized ({} plugins)",
        wasm_registry.plugin_count().await
    );

    // Build HTTP client for upstream LLM forwarding (shared, connection-pooled)
    let http_client = std::sync::Arc::new(intutic_proxy::routing::retry::upstream_client(
        intutic_proxy::routing::retry::READ_IDLE_TIMEOUT,
        intutic_proxy::routing::retry::ATTEMPT_TIMEOUT,
    ));

    // Sampled `context_snapshot` capture rate for the replay corpus. Default
    // 5%: enough to reach `MIN_REPLAY_CONTEXTS` (50) within a day of modest
    // traffic without writing a RequestContext onto every trace. What a
    // snapshot keeps is `RequestContext::stored_snapshot`'s decision: tool
    // names and argument keys, values only when the workspace opted in.
    let context_snapshot_rate = std::env::var("WASM_CONTEXT_SNAPSHOT_RATE")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|r| (0.0..=1.0).contains(r))
        .unwrap_or(0.05);

    // Build application state
    let state = proxy::AppState {
        config,
        wasm_registry,
        http_client,
        reward_engine: std::sync::Arc::new(routing::reward::RewardEngine::new()),
        store,
        control_plane,
        context_snapshot_rate,
    };

    #[cfg(feature = "control-plane")]
    match gateway {
        Some(hb_cfg) => {
            tracing::info!(
                gateway_id = %hb_cfg.gateway_id,
                interval_secs = hb_cfg.interval.as_secs(),
                "Self-hosted gateway heartbeat: ENABLED — reporting to {}",
                hb_cfg.control_plane_url,
            );
            let (id, url) = (hb_cfg.gateway_id.clone(), hb_cfg.control_plane_url.clone());
            let token = heartbeat::spawn_heartbeat_loop(state.http_client.clone(), hb_cfg);
            if let Some(outbox) = outbox {
                let client = state.http_client.clone();
                reports::spawn_report_loop(reports::Reporter::new(
                    client, &url, &id, token, outbox,
                ));
            }
        }
        None => {
            tracing::info!(
                "Self-hosted gateway heartbeat: off (INTUTIC_GATEWAY_TOKEN/INTUTIC_GATEWAY_ID \
                 not set — this proxy is not reporting to a control plane as a registered \
                 self-hosted gateway)."
            );
        }
    }

    // Ensure local CA exists for TLS MITM (generates ca.crt/ca.key if missing)
    let _ = intutic_proxy::ca_manager::ensure_ca_exists().await;

    // ── Guard-liveness probes: at startup, then every 15 minutes ──
    //
    // The suite is in-process and upstream-free (see probes.rs), so the cost
    // is microseconds. Startup is the run that matters most: a deployment
    // whose guards do not fire should say so in its first seconds of log,
    // not after its first incident. Failures log at ERROR — the operator's
    // log stream is a surface that provably reaches someone — and the same
    // verdicts are queryable at GET /intutic/probes.
    tokio::spawn(async {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(900));
        loop {
            interval.tick().await;
            let registry = intutic_proxy::plugins::anomaly::DetectorRegistry::with_defaults();
            let sops = intutic_proxy::sops::loaded_sops();
            let run = intutic_proxy::probes::run_and_record(&registry, &sops);
            let verdicts = &run.verdicts;
            let failed: Vec<_> = verdicts.iter().filter(|v| !v.passed).collect();
            if failed.is_empty() {
                tracing::info!(
                    probes = verdicts.len(),
                    "guard-liveness probes passed — every declared guard fired on its canary"
                );
            } else {
                for v in &failed {
                    tracing::error!(
                        probe = %v.probe_id,
                        guard = %v.guard,
                        detail = %v.detail,
                        "GUARD-LIVENESS PROBE FAILED — a declared control did not behave; \
                         treat as an enforcement outage"
                    );
                }
            }
        }
    });

    // Build router
    let app = router::build_router(state);

    // Start server
    let port: u16 = std::env::var("PORT")
        .unwrap_or_else(|_| "4000".to_string())
        .parse()?;
    // Loopback unless INTUTIC_PROXY_BIND (or the gateway front door) opens it:
    // see listen.rs. Read after `init_gateway_config`, so a gateway booted with
    // INTUTIC_GATEWAY_REQUIRE_VK keeps listening on every interface.
    let bind = std::env::var("INTUTIC_PROXY_BIND").ok();
    let ips = listen::resolve_bind(bind.as_deref(), gateway::requires_vk_only())
        .map_err(|e| anyhow::anyhow!(e))?;
    // Where sandboxes connect, if anywhere: see `listen::FromSandbox`. One on
    // the Docker bridge is open beyond loopback like any other listener, so a
    // sandbox there attests, and needs a key for CONNECT, as it did when it
    // shared the proxy's own port.
    let sandbox_listen =
        listen::resolve_sandbox_listen(std::env::var("INTUTIC_SANDBOX_LISTEN").ok().as_deref())
            .map_err(|e| anyhow::anyhow!(e))?;
    let open = listen::is_open(&ips) || sandbox_listen.iter().any(|a| !a.ip().is_loopback());
    listen::set_listener_open(open);
    if open {
        tracing::info!(
            "Listener open beyond loopback: CONNECT from another machine needs an Intutic key \
             in Proxy-Authorization"
        );
    }

    // `into_make_service_with_connect_info` rather than the plain
    // `into_make_service()`/bare-`app` form: the loopback-only routes
    // (`/intutic/spend`, …), CONNECT admission and sandbox attestation need the
    // real peer address (via `ConnectInfo<SocketAddr>`).
    let mut servers = tokio::task::JoinSet::new();
    // The sandbox listener is not on the proxy's own port. On every interface
    // it can share that port with the proxy's own listener on loopback
    // (macOS), and a sandbox that arrives from loopback then lands there,
    // unmarked. Asked before anything is bound, so the answer does not depend
    // on what else has the port.
    if let Some(addr) = sandbox_listen
        .iter()
        .find(|addr| addr.port() != 0 && addr.port() == port)
    {
        anyhow::bail!(
            "INTUTIC_SANDBOX_LISTEN: {addr} is the proxy's own port. Give the sandbox \
             listener a port of its own"
        );
    }
    // Not a port something answers on already: see `listen::is_answered`.
    // Every harness on this machine sends its model calls to the proxy's own
    // port. Every address is asked before any is bound: none of this proxy's
    // listeners is up yet, so whatever answers is another program. Asked one
    // at a time as they were opened, an address that an every-interface one
    // earlier in the list covers was answered by the proxy itself.
    let own: Vec<SocketAddr> = ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect();
    for addr in &own {
        if listen::is_answered(*addr).await {
            anyhow::bail!(
                "PORT: something already answers on {addr}. Stop it, or give the proxy \
                 another port"
            );
        }
    }
    for addr in &sandbox_listen {
        if listen::is_answered(*addr).await {
            anyhow::bail!(
                "INTUTIC_SANDBOX_LISTEN: something already answers on {addr}. \
                 Give the sandbox listener a port nothing else uses"
            );
        }
    }
    let mut bound: Vec<SocketAddr> = Vec::new();
    for addr in own {
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .map_err(|e| anyhow::anyhow!(listen::cannot_listen("PORT", addr, &e, &bound)))?;
        bound.push(addr);
        listen::serving(listener.local_addr()?.port());
        tracing::info!("Listening on {}", addr);
        let app = app.clone();
        servers.spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
    }
    let sandbox_app = router::for_sandbox(app.clone());
    for addr in sandbox_listen {
        let listener = tokio::net::TcpListener::bind(addr).await.map_err(|e| {
            anyhow::anyhow!(listen::cannot_listen(
                "INTUTIC_SANDBOX_LISTEN",
                addr,
                &e,
                &bound
            ))
        })?;
        bound.push(addr);
        // The port it got, which is not the one asked for when that was 0.
        // The first one is what `GET /intutic/egress` reports.
        let addr = listener.local_addr()?;
        listen::serving(addr.port());
        listen::set_sandbox_port(addr.port());
        tracing::info!("Listening for sandboxes on {}", addr);
        let app = sandbox_app.clone();
        servers.spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
    }
    // Intercepted tunnels hand their decrypted requests to listeners of their
    // own: see `listen::ViaTunnel`. Bound after the named ports: these take
    // any free port, and must not take one the proxy was told to serve.
    for (listener, app) in router::bind_tunnel_pipes(&app).await? {
        servers.spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
    }
    // The first listener to fail stops the proxy, rather than leaving it up on
    // fewer addresses than it was told to serve.
    while let Some(served) = servers.join_next().await {
        served??;
    }

    // Shutdown OpenTelemetry, flushing any spans still in the batch queue.
    if let Some(provider) = tracer_provider {
        if let Err(err) = provider.shutdown() {
            tracing::warn!("OpenTelemetry shutdown failed: {err}");
        }
    }
    // Same for metrics — flushes the periodic reader's last collection.
    if let Some(provider) = meter_provider {
        if let Err(err) = provider.shutdown() {
            tracing::warn!("OpenTelemetry metrics shutdown failed: {err}");
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::default_proxy_uid;

    #[test]
    fn default_proxy_uid_is_the_invoking_user_under_sudo() {
        assert_eq!(default_proxy_uid(0, Some("501")), 501);
    }

    #[test]
    fn default_proxy_uid_is_the_current_user_without_sudo() {
        assert_eq!(default_proxy_uid(1000, None), 1000);
        // SUDO_UID only matters when running as root.
        assert_eq!(default_proxy_uid(1000, Some("501")), 1000);
        // A root shell with no sudo, or a garbled SUDO_UID, stays root.
        assert_eq!(default_proxy_uid(0, None), 0);
        assert_eq!(default_proxy_uid(0, Some("nope")), 0);
    }
}
