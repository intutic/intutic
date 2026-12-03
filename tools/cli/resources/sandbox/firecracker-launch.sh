#!/bin/bash
# Firecracker microVM launch.
#
# This is the boot sequence validated on a real KVM host (GCE nested-virt,
# Intel): it sets up the tap link, installs a host-side default-deny egress
# firewall scoped to the guest so the microVM's only route out is the proxy,
# boots the microVM via the Firecracker API, runs the agent command inside the
# guest, and tears everything down.
#
# Verification status: PROVEN end-to-end on a GCE nested-virt Intel host — the
# microVM boots to userspace, an agent runs inside it over ssh, and the
# host-side firewall below blocks its egress to everything except the proxy
# (reached the proxy stand-in = 200; external 1.1.1.1 = blocked).
#
# The kernel+rootfs are operator-supplied (the rootfs must contain the agent and
# an sshd), but a matched pair matters: the Firecracker CI `vmlinux-6.1.102`
# does NOT enumerate the virtio-blk root device under Firecracker (the guest
# panics "Cannot open root device vda" despite CONFIG_VIRTIO_BLK=y — an
# ACPI/MMIO discovery quirk), while `vmlinux-5.10.223` + `ubuntu-22.04.ext4`
# from the same CI bucket boot cleanly. Defaulted below; override with
# --kernel/--rootfs.
#
#   kernel: https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.10/x86_64/vmlinux-5.10.223
#   rootfs: https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.10/x86_64/ubuntu-22.04.ext4
#
# Privileged: tap + nft + firecracker need root.
set -uo pipefail

KERNEL="" ROOTFS="" TAP="tap-intutic" GUEST_IP="172.16.0.2" HOST_IP="172.16.0.1"
PREFIX="30" VCPUS="1" MEM="512" ALLOW="" GUEST_KEY="${INTUTIC_FC_GUEST_KEY:-}"
PROXY_PORT="4000"
CMD=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --kernel) KERNEL="$2"; shift 2;;
    --rootfs) ROOTFS="$2"; shift 2;;
    --tap) TAP="$2"; shift 2;;
    --guest-ip) GUEST_IP="$2"; shift 2;;
    --host-ip) HOST_IP="$2"; shift 2;;
    --prefix) PREFIX="$2"; shift 2;;
    --vcpus) VCPUS="$2"; shift 2;;
    --mem) MEM="$2"; shift 2;;
    --allow) ALLOW="$2"; shift 2;;
    --proxy-port) PROXY_PORT="$2"; shift 2;;
    --) shift; CMD=("$@"); break;;
    *) echo "firecracker-launch: unknown arg '$1'" >&2; exit 2;;
  esac
done
[ -n "$KERNEL" ] && [ -n "$ROOTFS" ] || { echo "firecracker-launch: --kernel and --rootfs are required" >&2; exit 2; }
# It goes into a firewall rule below, so it has to be a port and nothing else.
# Not one with a leading zero either: nft reads `010` as octal, port 8.
case "$PROXY_PORT" in
  ''|0*|*[!0-9]*) echo "firecracker-launch: --proxy-port '$PROXY_PORT' is not a port" >&2; exit 2;;
esac
if [ "${#PROXY_PORT}" -gt 5 ] || [ "$PROXY_PORT" -lt 1 ] || [ "$PROXY_PORT" -gt 65535 ]; then
  echo "firecracker-launch: --proxy-port '$PROXY_PORT' is not a port" >&2; exit 2
fi
# The agent runs in the guest over ssh, so without the guest key nothing would
# run. Refuse before touching the host, rather than boot the VM and exit 0.
if [ -z "$GUEST_KEY" ]; then
  echo "firecracker-launch: INTUTIC_FC_GUEST_KEY is not set. It must be the path to the private ssh key the rootfs's sshd accepts for root; the agent runs in the guest over ssh." >&2
  exit 2
fi
[ -r "$GUEST_KEY" ] || { echo "firecracker-launch: INTUTIC_FC_GUEST_KEY ($GUEST_KEY) is not a readable file" >&2; exit 2; }

NFT="$(command -v nft || echo /usr/sbin/nft)"
# A table per tap: two guests on their own taps run side by side, and one
# table for both had the second guest's start delete the first one's rules.
# Only the letters and digits of the tap's name go into the rule file.
TABLE="intutic_vm_egress_$(printf %s "$TAP" | LC_ALL=C tr -c 'A-Za-z0-9' '_')"
SOCK="$(mktemp -u /tmp/intutic-fc-XXXX.sock)"
CONSOLE="$(mktemp /tmp/intutic-fc-console-XXXX.log)"
FCPID=""

cleanup() {
  [ -n "$FCPID" ] && sudo kill "$FCPID" 2>/dev/null
  sudo ip link del "$TAP" 2>/dev/null || true
  sudo "$NFT" delete table inet "$TABLE" 2>/dev/null || true
  rm -f "$SOCK"
}
trap cleanup EXIT

echo "firecracker-launch: tap $TAP ($HOST_IP/$PREFIX) + host-side default-deny egress for guest $GUEST_IP"
sudo ip link del "$TAP" 2>/dev/null || true
sudo ip tuntap add "$TAP" mode tap
sudo ip addr add "${HOST_IP}/${PREFIX}" dev "$TAP"
sudo ip link set "$TAP" up
sudo sysctl -w net.ipv4.ip_forward=1 >/dev/null

# Host-side default-deny egress for the guest: allow the proxy (host) + DNS +
# operator --allow CIDRs and established return traffic; drop the rest. The
# agent inside the guest cannot alter this — it lives on the host.
#
# Two chains, because the guest's packets take two paths. One addressed to the
# host itself is delivered there (input) and never passes forward, so the
# forward chain alone left every port the host listens on open to the guest,
# with no proxy in between. The input chain lets the guest's link reach the
# proxy's port and DNS on the host, and the replies to what the host opened
# (the ssh session the agent runs over).
EXTRA=""
if [ -n "$ALLOW" ]; then
  OLDIFS="$IFS"; IFS=','
  for c in $ALLOW; do [ -n "$c" ] && EXTRA="$EXTRA
    ip saddr ${GUEST_IP} ip daddr ${c} accept"; done
  IFS="$OLDIFS"
fi
# A run that was killed leaves its table behind. Loading onto it appends
# these rules after the old `drop`, so the port given now would never open.
sudo "$NFT" delete table inet "$TABLE" 2>/dev/null || true
sudo "$NFT" -f - <<EOF
table inet ${TABLE} {
  chain input {
    type filter hook input priority 0; policy accept;
    iifname "${TAP}" ct state established,related accept
    iifname "${TAP}" tcp dport ${PROXY_PORT} accept
    iifname "${TAP}" meta l4proto { tcp, udp } th dport 53 accept
    iifname "${TAP}" drop
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    ip saddr ${GUEST_IP} ct state established,related accept
    ip saddr ${GUEST_IP} ip daddr ${HOST_IP} accept
    ip saddr ${GUEST_IP} udp dport 53 accept
    ip saddr ${GUEST_IP} tcp dport 53 accept$EXTRA
    ip saddr ${GUEST_IP} drop
  }
}
EOF
# The honesty rule of the container backend: a guest with no firewall is worse
# than no guest, because the caller believes it is contained. Both chains load
# as one, so a rule the host's nft refuses leaves neither.
if [ "$?" -ne 0 ]; then
  echo "firecracker-launch: FAILED to apply the guest's egress firewall; refusing to boot it ungoverned" >&2
  exit 90
fi

NETMASK="$(python3 -c "import ipaddress;print(ipaddress.IPv4Network('0.0.0.0/${PREFIX}').netmask)" 2>/dev/null || echo 255.255.255.252)"
BOOT_ARGS="console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw ip=${GUEST_IP}::${HOST_IP}:${NETMASK}::eth0:off"

echo "firecracker-launch: booting microVM (${VCPUS} vcpu, ${MEM} MiB)"
sudo firecracker --api-sock "$SOCK" >"$CONSOLE" 2>&1 &
FCPID=$!
sleep 1
api() { sudo curl -s --unix-socket "$SOCK" -X PUT "http://localhost/$1" -H 'Content-Type: application/json' -d "$2" >/dev/null; }
api "boot-source" "{\"kernel_image_path\":\"${KERNEL}\",\"boot_args\":\"${BOOT_ARGS}\"}"
api "drives/rootfs" "{\"drive_id\":\"rootfs\",\"path_on_host\":\"${ROOTFS}\",\"is_root_device\":true,\"is_read_only\":false}"
api "network-interfaces/eth0" "{\"iface_id\":\"eth0\",\"host_dev_name\":\"${TAP}\"}"
api "machine-config" "{\"vcpu_count\":${VCPUS},\"mem_size_mib\":${MEM}}"
api "actions" '{"action_type":"InstanceStart"}'

# Wait for the guest to reach sshd, then run the agent command inside it. This
# requires an sshd-enabled rootfs and INTUTIC_FC_GUEST_KEY (checked above).
SSH="ssh -i ${GUEST_KEY} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=8"
for _ in $(seq 1 20); do
  if $SSH "root@${GUEST_IP}" true 2>/dev/null; then break; fi
  sleep 1
done
$SSH "root@${GUEST_IP}" -- "${CMD[@]}"
exit $?
