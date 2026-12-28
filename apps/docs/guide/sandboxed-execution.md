---
title: Sandboxed Execution
description: Running agents inside an isolated runtime whose only egress is the governing proxy — backends, platform support, and enforcement levels.
---

# Sandboxed Execution <Badge type="tip" text="Open-Core" />

`intutic exec` normally runs an agent directly on your machine, with the
proxy environment injected. `intutic exec --sandbox` runs it inside an
isolated runtime instead — a dropped capability set, a read-only root
filesystem, resource caps, and egress locked to the proxy — so the agent
cannot reach the network except through governance, and cannot alter the
firewall it runs behind.

```bash
intutic exec --sandbox --sandbox-image my-agent-sandbox -- claude
intutic exec --sandbox=firecracker -- python my_agent.py
```

It needs no login: with [`intutic start`](/reference/cli#intutic-start)
running, the agent's own provider keys are handed into the sandbox and the
proxy passes them through.

## No silent fallback

A sandbox backend that isn't actually available is refused, never silently
swapped for a weaker one or skipped in favor of running on the bare host.
If Docker isn't running, `--sandbox` fails with an error telling you to
start it — it does **not** fall back to running the agent ungoverned.

## Backends and what they actually support today

There are exactly two backends. Nothing else — no Kubernetes-native
runtime, no spot-instance orchestration, no serverless or "stateless
agent" execution mode, no MCP-server-specific sandbox — exists in the code
today. If you run agents on one of those platforms, `intutic exec
--sandbox` still works the same way any other command does there: the OCI
backend is a `docker run`/`podman run` invocation, so it runs on any host
where one of those is installed, including inside a Kubernetes pod, a VM,
or a spot instance — but there's no platform-specific integration beyond
that.

### OCI containers (`--sandbox` or `--sandbox=oci`, the default)

Runs the agent in a Docker or Podman container (`tools/cli/src/lib/sandbox/oci.ts`).
This is the backend to reach for by default — it only needs a container
runtime, which is available almost everywhere a developer or a CI/build
agent already runs.

The isolation envelope:

| Control | What it does |
|---|---|
| `--cap-drop=ALL` + a narrow `--cap-add` | Starts from zero Linux capabilities; only what the entrypoint needs to install the firewall and drop privilege is added back — the agent itself runs with an empty capability set |
| `--security-opt=no-new-privileges` | No setuid-root escalation inside the container |
| `--read-only` rootfs + `tmpfs` scratch | The container's filesystem can't be modified; `/tmp`, `/run`, and the sandbox home are writable scratch space only, emptied when the container exits |
| The project's gates, mounted read-only | The project is writable, except `.intutic/hooks` and the settings files that register a gate or can turn hooks off (such as `.claude/settings.json` and `.codex/config.toml`), as far as they are not links. They cannot be written, replaced or moved in the sandbox, whatever program tries. One that something outside the sandbox replaces while it runs, such as your editor, is writable in it from then on. One of a harness with an installed gate that does not exist yet is there as an empty file while the sandbox runs, so `git status` can show it, and is removed afterwards. A harness in the sandbox cannot save its own settings to them, such as an answer to "always allow" |
| `--pids-limit` / `--memory` / `--cpus` | Bounds on fork-bombs and resource exhaustion |
| A default-deny egress firewall inside the container | Installed by the image's entrypoint before the agent starts; permits only the proxy (reached via `host.docker.internal`), DNS, and any CIDRs passed with `--sandbox-allow` |

The proxy listens on loopback by default, and `intutic start` and
`intutic connect` open a second port there for sandboxes: the one after the
proxy's own, `4001` by default.
`intutic exec --sandbox` asks the proxy for that port and points the sandbox
at it. A request that arrives on it gets a tunnel only to an AI provider or to
a host on the [egress allow list](/reference/configuration#egress-control),
whatever the egress mode, and none of the routes that are for this machine
only, such as `/intutic/spend`. The proxy needs the separate port to tell the
sandbox apart: on Docker Desktop a sandbox's requests arrive from loopback,
like those of any program on the machine.

On that port the sandbox is served on the key it brings. Signed in, that is
your Intutic virtual key: a proxy started by `intutic connect` checks it with
the control plane and serves the sandbox as it serves you. Not signed in, the
sandbox carries your `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`, and each goes
out with the requests the agent makes in that provider's own format. The
proxy does not add a key from its own environment, a cloud's configuration or
the token it keeps from your session, so a request only one of those could
serve gets a `403` (`sandbox_own_key`): another provider's model, a Claude
model asked for in OpenAI's format, a model on Bedrock or Vertex AI. For
those, sign in. The same `403` answers a virtual key the proxy cannot
check, which is the case when you are signed in and the proxy was started
with `intutic start`: use `intutic connect` there. The proxy's own port is not
held to this.

Docker Desktop (macOS, Windows) delivers the container's
`host.docker.internal` connections to the host's loopback, so nothing more is
needed there. With Docker on Linux, `host.docker.internal` is the address of
the `docker0` bridge on the host. `intutic start` opens the sandbox port there
when the bridge exists, which it does once Docker has started. If Docker
starts after the proxy, start the proxy again, or set the port yourself, for
example `INTUTIC_SANDBOX_LISTEN=127.0.0.1:4001,172.17.0.1:4001` (see
[`INTUTIC_SANDBOX_LISTEN`](/reference/configuration#core)). With Podman or
rootless Docker the host has no `docker0`: set the variable yourself, with the
address your containers reach the host by in place of `172.17.0.1`. With Podman
on Windows, create the machine with `podman machine init --user-mode-networking`
and set `host_containers_internal_ip = "192.168.127.254"` under `[containers]`
in the machine's `/etc/containers/containers.conf`: that address leads to
Windows' loopback, and the default one does not. The
proxy's own port stays on loopback. Pick another port than `4001` if something else is
on it, such as a LiteLLM gateway. `intutic exec --sandbox` asks the port on
the bridge before it starts a container and says so when the proxy does not
answer there. A proxy installed as a service does not open the port on the bridge:
for sandboxes on Linux, start the proxy with `intutic start`.

A proxy with no sandbox port is used on its own port: one started by an older
CLI, by hand, or by a service file written before `intutic daemon install
--proxy` set the port. Install that service again with the options you
installed it with: the command writes the service file from that run's options
alone. `intutic exec --sandbox` says so on every
run, because on Docker Desktop that proxy takes the sandbox for a program on
the machine. It also warns when that proxy's egress policy is not enforcing,
because it opens a tunnel to any host the sandboxed agent asks for. When no
proxy answers at all, the sandbox is not started: its only way out is the
proxy.

**The image** must contain `nftables` and `capsh`, which the entrypoint uses
to install the firewall and drop privilege, plus your agent. The default,
`intutic/sandbox:<CLI version>`, is built on your machine from the
Dockerfile that ships with the CLI the first time you run `--sandbox`, and
reused after that; nothing is pulled from a registry. It is a small Alpine
image with the firewall tooling, `bash` and `curl`, and no agent. To run
your agent, extend it with your toolchain and pass the result with
`--sandbox-image`:

```dockerfile
ARG INTUTIC_VERSION
FROM intutic/sandbox:${INTUTIC_VERSION}
RUN apk add --no-cache python3 py3-pip
```

```bash
intutic exec --sandbox -- true    # builds intutic/sandbox:<CLI version> once
docker build --build-arg INTUTIC_VERSION="$(intutic --version)" -t my-agent-sandbox .
intutic exec --sandbox --sandbox-image my-agent-sandbox -- python3 my_agent.py
```

Your image keeps the entrypoint, and so the firewall, of the sandbox image it
was built from. After you upgrade the CLI, run the first line again and
rebuild yours.

For an agent that runs on Node — Claude Code, Codex, Gemini CLI — start from
`intutic/sandbox:<CLI version>-node` instead: the default image plus Node.js
and npm, with the same entrypoint, firewall and capability drop. It is built
on first use the same way, from the default image:

```dockerfile
ARG INTUTIC_VERSION
FROM intutic/sandbox:${INTUTIC_VERSION}-node
RUN npm install -g @anthropic-ai/claude-code
```

```bash
intutic exec --sandbox --sandbox-image "intutic/sandbox:$(intutic --version)-node" -- node --version   # builds it once
docker build --build-arg INTUTIC_VERSION="$(intutic --version)" -t my-agent-sandbox .
intutic exec --sandbox --sandbox-image my-agent-sandbox -- claude
```

Any other image works too, as long as it has `nftables`, `capsh` and the
entrypoint's behaviour; a name other than the two built-in ones is pulled by
Docker or Podman as usual.

### Firecracker microVMs (`--sandbox=firecracker`)

Runs the agent in a Firecracker microVM instead of a container — a
separate guest kernel over KVM rather than shared-kernel namespaces, which
is a stronger isolation boundary. The egress model is the same in spirit
(the microVM's only route out is the governing proxy) but enforced
**outside the guest**, by a default-deny firewall on the host side of the
guest's tap interface — the agent inside the VM cannot reach or alter it.
On the host itself the guest reaches the proxy's port and DNS, and no other
port.

::: warning Maturity status — read before relying on this in production
The microVM genuinely **boots on real KVM** — this has been validated on
a nested-virtualization host, where Firecracker loaded and ran a guest
kernel through this backend's exact launch sequence. What has **not** been
validated end-to-end is an agent running to completion inside a
fully-booted guest. `health()` gates on KVM being available, the
`firecracker` binary, and an operator-supplied kernel + rootfs pair
(`INTUTIC_FC_KERNEL` / `INTUTIC_FC_ROOTFS` — you build these the same way
you build an OCI image for the container backend, containing your agent).
If any of that is missing, the backend refuses rather than pretending to
run — it will not fall back to the container backend for you.
:::

**Requires KVM** (so a bare-metal host or a VM host with nested
virtualization enabled — not every cloud VM size supports this) plus the
`firecracker` binary and your own kernel/rootfs images. The agent runs in
the guest over ssh, so the rootfs needs an sshd, and `INTUTIC_FC_GUEST_KEY`
must name the private key it accepts for `root`. Without that key the run
fails with exit `2` before the microVM is set up.

The guest reaches the proxy at the host's address on the tap link, which
exists only once the microVM starts, so the proxy's port for sandboxes has to
be open on every interface: `INTUTIC_SANDBOX_LISTEN=0.0.0.0:4001`. The proxy's
own port can stay on loopback. The launcher asks the proxy there before it
boots the guest, and stops with exit `93` when the proxy does not answer.

The host holds the guest's firewall: whatever arrives on the guest's link
reaches the proxy's port and DNS on the host, the host's resolvers on port
53, the CIDRs passed with `--sandbox-allow`, and nothing else. The resolvers
are read from the host (`/run/systemd/resolve/resolv.conf` when it is there,
else `/etc/resolv.conf`); `INTUTIC_FC_RESOLV_CONF` names another file to read
them from. If the host's `nft` does not load the rules, the launcher stops
with exit `90` and the guest is not booted.

## Enforcement levels

A workspace can require sandboxing rather than leaving it to each
developer to remember `--sandbox`:

| Level | Behavior |
|---|---|
| **Off** (default) | Agents run on the host as normal. Developers can still opt in with `--sandbox`. |
| **Recommend** | An un-sandboxed `intutic exec` still runs, but prints a warning nudging the developer to add `--sandbox`. |
| **Require** | An un-sandboxed `intutic exec` is refused — the developer must re-run with `--sandbox`. |

Set this from **Settings → Security → Sandboxed Execution** in the
dashboard, or resolved directly by the CLI from workspace settings
(`GET /api/v1/workspace/settings`, cached locally so an offline developer
still sees the last-known requirement rather than defaulting open).

::: warning This is a client-side, advisory layer
`intutic exec --sandbox` is what enforces this — a determined developer
can bypass the requirement entirely by not using `intutic exec` at all
and calling their agent directly. Pair it with
[Network Egress Control](/guide/policies#network-egress-control) and
`intutic enforce`'s host firewall for the layer that closes that gap:
even a bypassed sandbox requirement still can't route traffic anywhere
but the governing proxy once host-level enforcement is on.
:::

## Related

| Page | What it covers |
|---|---|
| [Network Egress Control](/guide/policies#network-egress-control) | The proxy-level and host-firewall guardrails sandboxing pairs with |
| [Policies & Enforcement](/guide/policies) | Where the workspace-level sandbox requirement is set |
| [CLI Reference — `intutic exec`](/reference/cli#intutic-exec) | Every `--sandbox*` flag |
