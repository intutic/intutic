/**
 * Valkey provisioning.
 *
 * The proxy needs a Valkey (or Redis) on 6379 — the WASM registry, telemetry,
 * metering, semantic cache and bandit router all hold a connection. Rather than
 * making that the user's problem, try in order:
 *
 *   1. Already listening      — use it
 *   2. Docker available       — run/start an `intutic-valkey` container
 *   3. Binary on PATH         — spawn `valkey-server`, else `redis-server`
 *   4. Otherwise              — report what was tried
 *
 * This logic previously lived inline in `runConnect`, *after* its credential
 * check — so it never ran for open-core users, who have no control plane to
 * authenticate against and were left to install Valkey by hand (issue #1).
 * Extracted here so the standalone path can use it too.
 *
 * @module
 */

import { execFileSync, execSync, spawn } from 'node:child_process'
import * as node_net from 'node:net'
import { log } from './logger.js'

/** TCP-probe the port. Cheap, and works regardless of how Valkey was started. */
export function isValkeyRunning(port = 6379, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new node_net.Socket()
    const done = (result: boolean) => {
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(1_000)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
    socket.connect(port, host)
  })
}

/** Poll until the port answers or the budget runs out. */
async function waitForValkey(port: number, attempts = 10): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await isValkeyRunning(port)) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

function commandExists(cmd: string): boolean {
  try {
    execSync(process.platform === 'win32' ? `where ${cmd}` : `which ${cmd}`, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const IMAGE = 'valkey/valkey:8-alpine'
const CONTAINER = 'intutic-valkey'

/**
 * A container of that name, published to this machine only. The image asks for
 * no password, and Docker publishes to every network interface unless told.
 */
const container = (name: string, port: number | string): string[] => ['--name', name, '-p', `127.0.0.1:${port}:6379`, IMAGE]

const docker = (args: string[], input?: Buffer): Buffer =>
  Buffer.from(execFileSync('docker', args, { input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: Infinity }))

/** What `docker inspect` says that {@link closeValkeyToNetwork} reads. */
interface Inspected {
  Config: { Image: string; Cmd: string[] | null }
  HostConfig: { PortBindings: Record<string, Array<{ HostIp: string; HostPort: string }> | null> | null; RestartPolicy: { Name: string } }
  Mounts: unknown[]
  NetworkSettings: { Networks: Record<string, unknown> }
}

/**
 * Replaces an `intutic-valkey` container the network can reach, as earlier
 * versions started it, with one only this machine can. Docker cannot change
 * what a container publishes, so its data (the image keeps it in the
 * container) is copied into a new one, and the old one is removed once the new
 * one answers. One set up in any other way is somebody's own, and only named.
 * Never throws: on a failure the old one runs again as it did.
 */
export async function closeValkeyToNetwork(): Promise<void> {
  let found: Inspected
  try {
    found = (JSON.parse(docker(['inspect', '--type', 'container', CONTAINER]).toString()) as Inspected[])[0]!
  } catch {
    return // No Docker, or no such container.
  }
  const bindings = Object.entries(found.HostConfig.PortBindings ?? {}).flatMap(([at, to]) => (to ?? []).map((b) => ({ at, ...b })))
  if (!bindings.some((b) => ['', '0.0.0.0', '::'].includes(b.HostIp))) return

  const advice = `other machines on your network can connect to it. To close it, make it again with \`-p 127.0.0.1:<port>:6379\`.`
  const asWeMakeIt =
    found.Config.Image === IMAGE && found.Config.Cmd?.join(' ') === 'valkey-server' && found.Mounts.length === 0 &&
    bindings.length === 1 && bindings[0]!.at === '6379/tcp' &&
    ['', 'no'].includes(found.HostConfig.RestartPolicy.Name) && Object.keys(found.NetworkSettings.Networks).join() === 'bridge'
  if (!asWeMakeIt) {
    log.warn(`Your ${CONTAINER} container was not left as Intutic makes it, so it was not changed: ${advice}`)
    return
  }

  const next = `${CONTAINER}-new`
  const discard = (name: string): void => {
    try {
      docker(['rm', '-f', name])
    } catch {
      // Not there, which is the usual case.
    }
  }
  let wasRunning = false
  try {
    discard(next) // From a replacement that was interrupted.
    docker(['create', ...container(next, bindings[0]!.HostPort)])
    wasRunning = await isValkeyRunning(Number(bindings[0]!.HostPort))
    docker(['stop', CONTAINER]) // Writes its data out.
    docker(['cp', '-a', '-', `${next}:/`], docker(['cp', '-a', `${CONTAINER}:/data`, '-']))
    docker(['start', next])
    for (let i = 0; ; i++) {
      try {
        if (docker(['exec', next, 'valkey-cli', 'ping']).toString().trim() === 'PONG') break
      } catch {
        // Not up yet.
      }
      if (i === 20) throw new Error('the new container did not answer')
      await new Promise((r) => setTimeout(r, 250))
    }
    docker(['rm', '-f', CONTAINER])
    docker(['rename', next, CONTAINER])
    log.success(`The ${CONTAINER} container now accepts connections from this machine only. Its data was kept.`)
  } catch (err) {
    discard(next)
    try {
      if (wasRunning) docker(['start', CONTAINER])
    } catch {
      // `ensureValkey` tries again, and reports it.
    }
    log.warn(`Could not close the ${CONTAINER} container to the network (${err instanceof Error ? err.message : String(err)}): ${advice}`)
  }
}

export interface EnsureValkeyResult {
  running: boolean
  /** How it was satisfied, for logging and for tests to assert against. */
  via: 'existing' | 'docker' | 'native' | 'none'
}

/**
 * Make a Valkey available on `port`, or explain why not.
 *
 * Never throws: a caller that can degrade should be free to continue. The proxy
 * cannot, so it reports the failure itself with its own remediation text.
 */
export async function ensureValkey(port = 6379): Promise<EnsureValkeyResult> {
  await closeValkeyToNetwork()
  if (await isValkeyRunning(port)) {
    return { running: true, via: 'existing' }
  }

  log.info(`No Valkey detected on port ${port}. Trying to start one…`)

  // ── Docker ────────────────────────────────────────────────────────────────
  // `docker info` rather than `docker --version`: the daemon has to be running,
  // not merely installed.
  if (commandExists('docker')) {
    let daemonUp = false
    try {
      execSync('docker info', { stdio: 'ignore' })
      daemonUp = true
    } catch {
      log.info('Docker is installed but its daemon is not running — skipping.')
    }

    if (daemonUp) {
      try {
        const existing = execSync(
          'docker ps -a --filter name=^/intutic-valkey$ --format "{{.Names}}"',
          { encoding: 'utf8' },
        ).trim()

        if (existing === 'intutic-valkey') {
          log.info('Starting existing intutic-valkey container…')
          execSync('docker start intutic-valkey', { stdio: 'ignore' })
        } else {
          log.info('Docker detected — starting a Valkey container (intutic-valkey)…')
          // Arguments, not a command line: `port` is a parameter of an exported function.
          execFileSync('docker', ['run', '-d', ...container(CONTAINER, port)], { stdio: 'ignore' })
        }

        if (await waitForValkey(port)) {
          log.success(`Valkey running in Docker (intutic-valkey) on port ${port}.`)
          return { running: true, via: 'docker' }
        }
        log.warn('Started the container but nothing answered on the port.')
      } catch (err) {
        log.warn(
          `Could not start Valkey via Docker: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  // ── Native binary ─────────────────────────────────────────────────────────
  // Redis is wire-compatible for everything the proxy uses, so it is a fine
  // substitute and far more likely to already be installed.
  const nativeCmd = commandExists('valkey-server')
    ? 'valkey-server'
    : commandExists('redis-server')
      ? 'redis-server'
      : null

  if (nativeCmd) {
    log.info(`Found ${nativeCmd} on PATH — starting it in the background…`)
    try {
      // --daemonize is unavailable on Windows builds; detach instead.
      const args =
        process.platform === 'win32'
          ? ['--bind', '127.0.0.1', '--port', String(port)]
          : ['--bind', '127.0.0.1', '--port', String(port), '--daemonize', 'yes']
      const proc = spawn(nativeCmd, args, { stdio: 'ignore', detached: true })
      proc.unref()

      if (await waitForValkey(port)) {
        log.success(`Valkey running via ${nativeCmd} on port ${port}.`)
        return { running: true, via: 'native' }
      }
      log.warn(`Spawned ${nativeCmd} but nothing answered on the port.`)
    } catch (err) {
      log.warn(`Could not spawn ${nativeCmd}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { running: false, via: 'none' }
}

/** Remediation text shared by every caller, so the advice cannot drift. */
export function valkeyRemediation(port = 6379): string {
  return (
    `Intutic needs a Valkey (or Redis) on port ${port}.\n\n` +
    `  Docker:   docker run -d ${container(CONTAINER, port).join(' ')}\n` +
    `  macOS:    brew install valkey && valkey-server --bind 127.0.0.1 --port ${port} --daemonize yes\n` +
    `  Debian:   sudo apt-get install -y redis-server && redis-server --bind 127.0.0.1 --port ${port} --daemonize yes\n\n` +
    `Already have one elsewhere? Point at it with VALKEY_URL=redis://host:port.`
  )
}
