#!/bin/sh
# Intutic sandbox entrypoint.
#
# The container starts as root with NET_ADMIN so this script can install a
# firewall; the agent must NOT keep that power. So, in order:
#   1. Resolve the governing proxy's address (written into /etc/hosts by the
#      launcher via --add-host).
#   2. Apply a default-DROP egress firewall permitting outbound only to the
#      proxy's port on its host, DNS to this container's own resolvers,
#      loopback, and established return traffic
#      — the same shape as the host-level L2 rules, scoped to this container's
#      network namespace.
#   3. Drop NET_ADMIN/NET_RAW and switch to the unprivileged `sandbox` user, so
#      the agent cannot alter or remove the firewall it now runs behind.
#   4. exec the agent command.
#
# Honesty rule: if the firewall cannot be applied, we refuse to run
# rather than run ungoverned. A sandbox that silently fails open is worse than
# no sandbox, because the caller believes it is protected.
set -eu

PROXY_HOST="${INTUTIC_SANDBOX_PROXY_HOST:-host.docker.internal}"

# The one port the sandbox may reach on that host. The proxy's address is the
# host itself: on Docker Desktop every port of it forwards to the host's
# loopback, and on Linux it is the bridge gateway, where anything the host
# binds to all interfaces answers. Allowing the address alone would hand the
# agent every service on the host, with no proxy in between.
# Not a value with a leading zero: nft reads `010` as octal, port 8.
PROXY_PORT="${INTUTIC_SANDBOX_PROXY_PORT:-4000}"
case "$PROXY_PORT" in
  ''|0*|*[!0-9]*)
    echo "intutic-sandbox: INTUTIC_SANDBOX_PROXY_PORT '$PROXY_PORT' is not a port — refusing to run ungoverned" >&2
    exit 92
    ;;
esac

# Resolve the proxy host. --add-host writes it to /etc/hosts, which is the most
# reliable source inside a minimal image (busybox has no getent).
PROXY_IP="$(awk -v h="$PROXY_HOST" '$2==h || $3==h {print $1; exit}' /etc/hosts 2>/dev/null || true)"
if [ -z "$PROXY_IP" ]; then
  PROXY_IP="$(getent hosts "$PROXY_HOST" 2>/dev/null | awk '{print $1; exit}' || true)"
fi
if [ -z "$PROXY_IP" ]; then
  echo "intutic-sandbox: cannot resolve proxy host '$PROXY_HOST' — refusing to run ungoverned" >&2
  exit 91
fi

# DNS goes to the resolvers this container was given, and to nothing else.
# Port 53 open to every address would leave the host's own port 53, and any
# other machine's, reachable with no proxy in between. Only the characters an
# address is written in reach a rule. nft refuses what is still not an
# address, and then the sandbox does not start.
DNS_RULES=""
for ns in $(awk '$1 == "nameserver" { print $2 }' /etc/resolv.conf 2>/dev/null); do
  case "$ns" in
    *[!0-9a-fA-F:.]*) continue ;;
    *:*) DNS_RULES="$DNS_RULES
    ip6 daddr $ns meta l4proto { tcp, udp } th dport 53 accept" ;;
    *[!0-9.]*) continue ;;
    *.*.*.*) DNS_RULES="$DNS_RULES
    ip daddr $ns meta l4proto { tcp, udp } th dport 53 accept" ;;
  esac
done

# Extra operator-allowed destinations (comma-separated CIDRs), e.g. a package
# registry the build step needs. Rendered as additional accept rules.
EXTRA_RULES=""
if [ -n "${INTUTIC_SANDBOX_ALLOW:-}" ]; then
  OLDIFS="$IFS"; IFS=','
  for cidr in $INTUTIC_SANDBOX_ALLOW; do
    [ -z "$cidr" ] && continue
    case "$cidr" in
      *:*) EXTRA_RULES="$EXTRA_RULES
    ip6 daddr $cidr accept" ;;
      *)   EXTRA_RULES="$EXTRA_RULES
    ip daddr $cidr accept" ;;
    esac
  done
  IFS="$OLDIFS"
fi

if ! nft -f - <<EOF
table inet intutic_egress {
  chain output {
    type filter hook output priority 0; policy drop;
    oif "lo" accept
    ct state established,related accept$DNS_RULES
    ip daddr $PROXY_IP tcp dport $PROXY_PORT accept$EXTRA_RULES
  }
}
EOF
then
  echo "intutic-sandbox: FAILED to apply egress firewall — refusing to run ungoverned" >&2
  exit 90
fi

# Strip the `--` separator the launcher inserts before the command.
if [ "${1:-}" = "--" ]; then shift; fi
if [ "$#" -eq 0 ]; then
  echo "intutic-sandbox: no command given" >&2
  exit 2
fi

# Drop every capability we needed as root — the network-admin caps used for the
# firewall, and the setpcap/setuid/setgid caps used for this very transition —
# from the bounding set, then run as the unprivileged sandbox user. capsh still
# holds these in its permitted set long enough to perform the user switch; the
# bounding-set drop only stops them being *re-acquired*, so the agent process
# ends up with an empty capability set and no path back to any of them. The
# firewall above is therefore immutable from inside the sandbox.
#
# Attest, then exec — in that order, inside the SAME post-drop shell, so the
# attestation call itself only has the locked-down firewall to route through.
# Before this, `executionMode: 'SANDBOX'` on a session
# was set entirely by the host-side `intutic exec` CLI, before this container
# even started — a claim with nothing behind it. This callback can only
# succeed from a process that got this far: firewall installed, capabilities
# dropped. It does NOT prove entrypoint.sh itself ran unmodified — a
# `--sandbox-image` deliberately built to skip the firewall/capsh steps above
# but still make this call would still attest; closing that needs
# measured/attested boot, which nothing here has. Best-effort like
# openSandboxSession/closeSandboxSession on the host side: a failed call is
# logged and the agent runs anyway — attestation adds visibility, it is not
# itself a new gate (that's what sandboxRequirement='require' is for,
# enforced client-side before this container is even launched).
export PROXY_IP
exec capsh \
  --drop=cap_net_admin,cap_net_raw,cap_setpcap,cap_setuid,cap_setgid \
  --user=sandbox -- -c '
    if [ -n "${INTUTIC_SESSION_ID:-}" ] && [ -n "${INTUTIC_API_KEY:-}" ]; then
      curl -sf -m 3 -X POST "http://'"$PROXY_IP"':'"$PROXY_PORT"'/intutic/attest-sandbox" \
        -H "Authorization: Bearer ${INTUTIC_API_KEY}" \
        -H "Content-Type: application/json" \
        -d "{\"sessionId\":\"${INTUTIC_SESSION_ID}\"}" \
        >/dev/null 2>&1 \
      || echo "intutic-sandbox: attestation call failed (non-fatal, session stays unattested)" >&2
    fi
    exec "$@"
  ' intutic-sandbox "$@"
