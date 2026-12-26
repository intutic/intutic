/**
 * `intutic start` — run the proxy standalone.
 *
 * The open-core path: run the proxy in the foreground. No account, no control
 * plane, no configuration file — and, since the storage port, no Valkey either.
 *
 * This exists because `intutic connect` — which the docs presented as the way
 * to start Intutic — runs the sync daemon and therefore requires a control
 * plane. Open core ships none, so users following the install were asked to
 * authenticate against an account they had no way to create, and the Valkey
 * auto-provisioning sat behind that same check where they could never reach it
 * (issue #1).
 *
 * Valkey is now an optimisation rather than a prerequisite: we still try to
 * provision one, because it makes bandit state and the response cache shared
 * and durable, but failing to get one is no longer fatal. Docker missing, a
 * locked-down machine, or an image pull failure all still yield a working
 * proxy. That is the last place the documented install could dead-end.
 *
 * `connect` is unchanged and still correct for Cloud and self-hosted control
 * planes.
 *
 * Gates. With no login, and the local gates installed (`intutic gates
 * install`), the gates, rules files and policy snapshot are refreshed before
 * the proxy starts, and again whenever `.intutic/sops` changes while it runs.
 * The refresh never writes routing: whether the harnesses go through the
 * proxy is decided by `gates install --route`, not by starting it. With the
 * gates not installed, one line names the recorded harnesses that have none.
 *
 * While it runs, start also keeps those gates in force. A gate decides a call
 * before it runs, so it cannot follow what a program does once it has started:
 * a gate, its registration, the snapshot or a setting that switches hooks off
 * is put back when anything else changed it (settingsGuard.ts), and each time
 * is reported. `--no-gates` skips all of this.
 *
 * Decide. When the policy snapshot carries decide rules and a decide engine
 * is configured, start warms the engine's model (Ollama's `keep_alive`) and
 * runs the known-answer canary, storing its result where the gates read it.
 * Both run beside the proxy's start-up: each result is reported, and none
 * stops or delays the proxy.
 *
 * @module
 */

import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { watch } from 'chokidar'
import { gateKindForHarness, HarnessType } from '@intutic/shared-types'
import { findGateFile, gateNotInForce, guardSettingsFile, isGuardedPath, pruneDecideLogs, startWatcher } from '@intutic/sync-daemon'
import { log } from '../lib/logger.js'
import { loadConfig, loadCredentials } from '../config/store.js'
import { installLocalGates, localGatesInstalled } from '../lib/localGates.js'
import { ensureValkey, valkeyRemediation } from '../lib/ensureValkey.js'
import { dockerBridgeAddress, proxyCommand, sandboxListenEnv, sandboxListenIps } from '../lib/proxyBinary.js'
import { localProxyPort, sandboxListenPort, upstreamUrls } from '../lib/localProxy.js'

/** How long `.intutic/sops` must be quiet before the gates are refreshed. */
const SOPS_DEBOUNCE_MS = 500

/** Changes when `file` is written, replaced or created; null while there is none. */
const stamp = (file: string) => stat(file).then((s) => `${s.ino} ${s.ctimeMs}`, () => null)

/**
 * Refreshes the local gates and keeps them in force, or says which recorded
 * harnesses have none. Returns a stop function for its watchers, or null when
 * there is nothing to watch: a login (connect owns the gates), no
 * `intutic init`, or local gates not installed.
 */
export async function prepareLocalGates(): Promise<(() => Promise<void>) | null> {
  if ((await loadCredentials()) !== null) return null
  const config = loadConfig()
  if (!config) return null
  const root = config.workspaceRoot
  const disconnected = new Set<string>(config.disconnectedHarnesses ?? [])
  const harnesses = config.harnesses.filter((h) => !disconnected.has(h))

  if (!(await localGatesInstalled())) {
    const ungated: string[] = []
    for (const h of harnesses) {
      if (gateKindForHarness(h as HarnessType) === 'hook' && (await findGateFile(h, root, homedir())) === null) ungated.push(h)
    }
    if (ungated.length > 0) log.info(`No tool-call gate for ${ungated.join(', ')}: install them with \`intutic gates install\`.`)
    return null
  }

  const install = () => installLocalGates({ workspaceRoot: root, harnesses, routing: false, warn: (line) => log.warn(line) })
  const refresh = async (why: string): Promise<void> => {
    try {
      const result = await install()
      log.info(`Local gates ${why} (${result.snapshot.ruleCount} snapshot rules, ${result.gates.length} harness(es)).`)
      // Decide logs past their 30 days go with each refresh; never throws.
      await pruneDecideLogs()
    } catch (err) {
      log.warn(`Could not refresh the local gates: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const warnNotInForce = async (): Promise<void> => {
    for (const h of harnesses) {
      const missing = gateKindForHarness(h as HarnessType) === 'hook' && (await findGateFile(h, root, homedir())) === null
      const reason = missing ? 'it is not installed' : await gateNotInForce(h, root)
      if (reason) log.warn(`The ${h} gate does not decide its tool calls: ${reason}.`)
    }
  }
  await refresh('refreshed')
  // Off since before start: a person's own choice, perhaps, so it is named
  // rather than undone.
  await warnNotInForce()

  let timer: NodeJS.Timeout | null = null
  let running: Promise<void> = Promise.resolve()
  const watcher = watch(join(root, '.intutic', 'sops'), { ignoreInitial: true })
  watcher.on('all', () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      running = running.then(() => refresh('refreshed after an .intutic/sops change'))
    }, SOPS_DEBOUNCE_MS)
  })
  watcher.on('error', (err) => log.warn(`Stopped watching .intutic/sops: ${err instanceof Error ? err.message : String(err)}`))

  const notOurs = new Set<string>(Object.values(HarnessType).filter((h) => !harnesses.includes(h)))
  const keepInForce = async (file: string): Promise<void> => {
    // A login since start: connect owns the gates now.
    if ((await loadCredentials()) !== null) return
    const before = await stamp(file)
    if (!(await guardSettingsFile(file, root, [], '', undefined, notOurs, install, install))) return
    if ((await stamp(file)) === before) return warnNotInForce()
    log.warn(`Put back ${file}: something other than Intutic changed it, and the gates depend on it. To change it yourself, stop \`intutic start\` first.`)
  }
  const guard = startWatcher(root, [], (file) => {
    if (!isGuardedPath(file, root)) return Promise.resolve()
    running = running.then(() => keepInForce(file)).catch((err: unknown) => {
      log.warn(`Could not check ${file}: ${err instanceof Error ? err.message : String(err)}`)
    })
    return running
  })
  return async () => {
    if (timer) clearTimeout(timer)
    await Promise.all([watcher.close(), guard.stop()])
    await running
  }
}

/**
 * Warms the decide engine and runs its canary in the background
 * (`decideStartChecks`), reporting each line. Never throws, never waited on.
 */
function startDecideEngine(): void {
  void (async () => {
    try {
      const { decideStartChecks } = await import('./decide.js')
      for (const c of await decideStartChecks()) {
        if (c.passed) log.info(`${c.name}: ${c.detail}`)
        else log.warn(`${c.name}: ${c.detail}${c.remediation ? ` ${c.remediation}` : ''}`)
      }
    } catch (err) {
      log.warn(`Could not check the decide engine: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()
}

export async function runStart(opts: {
  port?: string
  valkeyPort?: string
  upstreamUrl?: string
  /** False with `--no-gates`. */
  gates?: boolean
}): Promise<void> {
  // The port every other command probes (`localProxyPort`), unless --port
  // says otherwise; never the shell's PORT, which usually belongs to some
  // other dev server.
  const proxyPort = opts.port ?? String(localProxyPort())
  const valkeyPort = parseInt(opts.valkeyPort ?? '6379', 10)

  // Best-effort. A failure here downgrades what the proxy can do; it does not
  // stop it starting.
  const valkey = await ensureValkey(valkeyPort)
  if (!valkey.running) {
    log.warn('Could not start Valkey — running standalone.')
    log.info('Routing, policies, DLP and local spend caps all work.')
    log.info('Bandit learning persists to ~/.intutic; the response cache is per-process.')
    log.info('')
    log.info('To get a shared, durable cache later:')
    for (const line of valkeyRemediation(valkeyPort).split('\n')) log.info(line)
    log.info('')
  }

  const stopWatching = opts.gates === false ? null : await prepareLocalGates()
  // After the gates' refresh, so it reads the snapshot they now enforce.
  startDecideEngine()

  // Prefer the binary the proxy launcher already downloaded; fall back to the
  // `intutic-proxy` shim on PATH, which downloads on first run.
  const { command, shell } = proxyCommand()

  log.info(
    valkey.running
      ? `Starting proxy on port ${proxyPort}…`
      : `Starting proxy on port ${proxyPort} (standalone)…`,
  )
  const child = spawn(command, [], {
    shell,
    stdio: 'inherit',
    env: {
      ...process.env,
      // A port of its own for `intutic exec --sandbox`, which asks the proxy
      // where it is. The proxy's own port stays on this machine.
      ...sandboxListenEnv(
        await sandboxListenPort(
          Number(proxyPort),
          [opts.upstreamUrl, ...upstreamUrls()],
          sandboxListenIps(undefined, undefined, undefined, dockerBridgeAddress),
        ),
        undefined,
        undefined,
        undefined,
        dockerBridgeAddress,
      ),
      PORT: proxyPort,
      // Tell the proxy which mode it is in rather than pointing it at an
      // address we already know is dead — it skips a redundant connect and
      // logs the accurate reason.
      // CONTROL_PLANE_URL in the environment means this is a managed
      // deployment, where the proxy requires Valkey and refuses to degrade to
      // unauthenticated. Don't force standalone over the top of that — let the
      // proxy apply its own rule and say so.
      ...(valkey.running
        ? { VALKEY_URL: process.env.VALKEY_URL ?? `redis://127.0.0.1:${valkeyPort}` }
        : process.env.CONTROL_PLANE_URL
          ? {}
          : { INTUTIC_STANDALONE: '1' }),
      ...(opts.upstreamUrl ? { UPSTREAM_URL: opts.upstreamUrl } : {}),
    },
  })

  child.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') {
      log.error('Could not find the intutic-proxy binary.')
      log.info('Install it with: npm install -g @intutic/proxy')
    } else {
      log.error(`Failed to start the proxy: ${err.message}`)
    }
    process.exit(1)
  })

  // Forward signals so Ctrl-C stops the proxy rather than orphaning it.
  const stop = () => {
    child.kill('SIGTERM')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  child.on('exit', (code) => {
    void (stopWatching?.() ?? Promise.resolve()).finally(() => process.exit(code ?? 0))
  })
}
