/**
 * Resolve the `intutic-proxy` native binary path.
 *
 * The proxy launcher installs a version-pinned binary under
 * `~/.intutic/bin/intutic-proxy-<version>`; if that is absent we fall back to
 * `intutic-proxy` on PATH (the shim that downloads on first run). Shared by
 * `intutic start` and `intutic enforce`, both of which spawn the binary.
 *
 * @module
 */

import * as node_path from 'node:path'
import * as node_fs from 'node:fs'
import * as node_os from 'node:os'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { getIntuticDir } from '../config/paths.js'

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string }

/**
 * The version-pinned binary if present, else null. Version-specific on purpose:
 * a stale unversioned binary from an older CLI simply is not found, so the
 * launcher downloads the right one.
 */
export function localProxyBinary(): string | null {
  const ext = process.platform === 'win32' ? '.exe' : ''
  const candidate = node_path.join(getIntuticDir(), 'bin', `intutic-proxy-${version}${ext}`)
  return node_fs.existsSync(candidate) ? candidate : null
}

/** The binary to spawn: the pinned one, or the PATH shim as a fallback. */
export function resolveProxyBinary(): string {
  return localProxyBinary() ?? 'intutic-proxy'
}

/**
 * How to spawn the proxy with no arguments. npm's shim on Windows is `intutic-proxy.cmd`, which
 * spawn() starts only through a shell, so that one is found here and passed by its quoted path. The
 * shell does not quote arguments: a caller that has some uses {@link resolveProxyBinary}.
 */
export function proxyCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; shell: boolean } {
  const command = resolveProxyBinary()
  if (platform === 'win32' && command === 'intutic-proxy') {
    const dir = (env.PATH ?? '')
      .split(node_path.delimiter)
      .find((d) => d && node_fs.existsSync(node_path.join(d, 'intutic-proxy.cmd')))
    if (dir) return { command: `"${node_path.join(dir, 'intutic-proxy.cmd')}"`, shell: true }
  }
  return { command, shell: false }
}

/**
 * What to add to a spawned proxy's environment so an `intutic exec --sandbox`
 * container can reach it. The proxy listens on loopback unless
 * `INTUTIC_PROXY_BIND` says otherwise. A container reaches it as
 * `host.docker.internal`: Docker Desktop delivers that from the host's
 * loopback, but Docker on Linux delivers it on the `docker0` bridge. So on
 * Linux this adds the bridge's address, which this host's containers reach and
 * the network does not. An `INTUTIC_PROXY_BIND` already set is left alone.
 *
 * Node lists only interfaces that are up and running, and `docker0` is
 * neither until a container is attached. A caller that starts a proxy for a
 * sandbox it is about to launch passes {@link dockerBridgeAddress} as
 * `kernelBridge`, so the address is read from the kernel: without it that
 * proxy listened on loopback only and its sandbox could not connect.
 *
 * This puts the proxy's own port on the bridge, which only a proxy started
 * for one sandbox should do: a chaos repetition's. The long-running proxy
 * (`intutic start`, `intutic connect`) puts a separate port for sandboxes
 * there instead: see {@link sandboxListenEnv}.
 */
export function sandboxBindEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  interfaces: NodeJS.Dict<node_os.NetworkInterfaceInfo[]> = node_os.networkInterfaces(),
  kernelBridge: () => string | undefined = () => undefined,
): Record<string, string> {
  if (env.INTUTIC_PROXY_BIND?.trim() || platform !== 'linux') return {}
  const bridge = interfaces.docker0?.find((a) => a.family === 'IPv4' && !a.internal)?.address ?? kernelBridge()
  return bridge ? { INTUTIC_PROXY_BIND: `127.0.0.1,${bridge}` } : {}
}

/**
 * What to add to the long-running proxy's environment so it listens for
 * sandboxes on `port` (`INTUTIC_SANDBOX_LISTEN`), apart from its own port.
 *
 * A sandbox reaches the proxy as `host.docker.internal`. Docker Desktop
 * delivers that from the host's loopback, where the proxy cannot tell it from
 * a program on this machine by its address. On its own port it can: what
 * arrives there gets a tunnel only to a host on the egress allow list, and
 * none of the routes that are for this machine.
 *
 * Loopback, and on Linux the bridge's address too. Every container on the
 * host reaches the bridge, which is why the proxy's own port is not put
 * there. This port can be: what arrives on it is served on the key it brings
 * and gets nothing the proxy holds. An operator who opened the proxy on
 * addresses of their choosing (`INTUTIC_PROXY_BIND`) gets this port on those
 * addresses instead, and one who set `INTUTIC_SANDBOX_LISTEN` keeps it.
 *
 * `kernelBridge` is asked when Node does not list `docker0`, which it leaves
 * out until a container is attached: `intutic start` and `intutic connect`
 * pass {@link dockerBridgeAddress}. Without it the port was on the bridge
 * only if a container happened to be running as the proxy started.
 */
export function sandboxListenEnv(
  port: number,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  interfaces: NodeJS.Dict<node_os.NetworkInterfaceInfo[]> = node_os.networkInterfaces(),
  kernelBridge: () => string | undefined = () => undefined,
): Record<string, string> {
  if (env.INTUTIC_SANDBOX_LISTEN?.trim()) return {}
  const listen = sandboxListenIps(env, platform, interfaces, kernelBridge).map((ip) =>
    ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`,
  )
  return { INTUTIC_SANDBOX_LISTEN: listen.join(',') }
}

/** The addresses {@link sandboxListenEnv} puts the sandbox listener on. */
export function sandboxListenIps(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  interfaces: NodeJS.Dict<node_os.NetworkInterfaceInfo[]> = node_os.networkInterfaces(),
  kernelBridge: () => string | undefined = () => undefined,
): string[] {
  const opened = (env.INTUTIC_PROXY_BIND ?? '').split(',').map((ip) => ip.trim()).filter(Boolean)
  if (opened.length) return [...new Set(opened)]
  if (platform !== 'linux') return ['127.0.0.1']
  const bridge = interfaces.docker0?.find((a) => a.family === 'IPv4' && !a.internal)?.address ?? kernelBridge()
  return ['127.0.0.1', ...(bridge ? [bridge] : [])]
}

/** The IPv4 address in the output of `ip -4 -o addr show dev docker0`, if any. */
export function bridgeAddressFrom(ipOutput: string): string | undefined {
  return /\binet (\d+\.\d+\.\d+\.\d+)\//.exec(ipOutput)?.[1]
}

/** docker0's address as the kernel has it; undefined without the bridge or without `ip`. */
export function dockerBridgeAddress(): string | undefined {
  const out = spawnSync('ip', ['-4', '-o', 'addr', 'show', 'dev', 'docker0'], { encoding: 'utf8', timeout: 2000 })
  return out.status === 0 ? bridgeAddressFrom(out.stdout) : undefined
}
