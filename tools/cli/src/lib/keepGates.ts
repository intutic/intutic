/**
 * keepGates.ts — keeps the gates `intutic gates install` wrote in force while
 * an Intutic command runs: `intutic start`, `intutic gates watch`, and
 * `intutic exec` for as long as its agent does.
 *
 * A gate decides a call before it runs, so it cannot follow what a program
 * does once it has started: a gate, its registration, the snapshot or a
 * setting that switches hooks off is put back when anything else changed it
 * (settingsGuard.ts), and each time is reported.
 *
 * With a login this does nothing: `intutic connect` owns the gates then.
 *
 * @module
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { watch } from 'chokidar'
import { gateKindForHarness, HarnessType, type IntuticConfig } from '@intutic/shared-types'
import { findGateFile, gateNotInForce, gateOutdated, guardSettingsFile, hookSwitches, isGuardedPath, pruneDecideLogs, startWatcher } from '@intutic/sync-daemon'
import { log } from './logger.js'
import { loadConfig, loadCredentials } from '../config/store.js'
import { installLocalGates, localGatesInstalled } from './localGates.js'
import { keptByService } from './systemGates.js'

/** How long `.intutic/sops` must be quiet before the gates are refreshed. */
const SOPS_DEBOUNCE_MS = 500

/** Changes when `file` is written, replaced or created; null while there is none. */
const stamp = (file: string) => stat(file).then((s) => `${s.ino} ${s.ctimeMs}`, () => null)

/** The harnesses this machine governs: recorded, and not disconnected. */
export function governedHarnesses(config: IntuticConfig): HarnessType[] {
  const disconnected = new Set<string>(config.disconnectedHarnesses ?? [])
  return config.harnesses.filter((h) => !disconnected.has(h))
}

const gateMissing = async (h: HarnessType, root: string): Promise<boolean> =>
  gateKindForHarness(h) === 'hook' && (await findGateFile(h, root, homedir())) === null

/** One line per gate of `harnesses` that does not decide its tool calls, or perhaps not all of them. */
export async function gatesNotInForce(harnesses: readonly HarnessType[], root: string): Promise<string[]> {
  const lines: string[] = []
  for (const h of harnesses) {
    const reason = (await gateMissing(h, root)) ? 'it is not installed' : await gateNotInForce(h, root)
    if (reason) lines.push(`The ${h} gate does not decide its tool calls: ${reason}.`)
    if (await gateOutdated(h, root)) lines.push(`An earlier Intutic wrote the ${h} gate, and it may not decide every tool call: run \`intutic gates install\`.`)
  }
  return lines
}

/** A line that names the governed harnesses without a gate, for a machine with no local gates; null when there is none. */
export async function ungatedLine(): Promise<string | null> {
  const config = loadConfig()
  if (!config || (await loadCredentials()) !== null || (await localGatesInstalled())) return null
  const ungated: string[] = []
  for (const h of governedHarnesses(config)) if (await gateMissing(h, config.workspaceRoot)) ungated.push(h)
  return ungated.length > 0 ? `No tool-call gate for ${ungated.join(', ')}: install them with \`intutic gates install\`.` : null
}

export interface KeepOptions {
  /** The command that keeps them, which a person stops to change a file. */
  command: string
  /**
   * Leaves the refresh, and following `.intutic/sops`, to the commands that
   * run for long, and reports only what changes from now on.
   */
  guardOnly?: boolean
  warn?: (line: string) => void
}

/**
 * Keeps the local gates in force until the function it returns is called,
 * which looks once more before it stops. Null when there is nothing to keep: a
 * login, no `intutic init`, local gates not installed, or an administrator's
 * service that keeps them already.
 */
export async function keepLocalGates(opts: KeepOptions): Promise<(() => Promise<void>) | null> {
  if ((await loadCredentials()) !== null || keptByService()) return null
  const config = loadConfig()
  if (!config || !(await localGatesInstalled())) return null
  return keepGates({
    ...opts,
    root: config.workspaceRoot,
    harnesses: governedHarnesses(config),
    toChange: `stop \`${opts.command}\``,
    // A login since start: connect owns the gates now.
    paused: async () => (await loadCredentials()) !== null,
  })
}

export interface KeepGatesOptions extends Omit<KeepOptions, 'command'> {
  root: string
  harnesses: readonly HarnessType[]
  /** What a person does first to change one of the files themself. */
  toChange: string
  paused?: () => Promise<boolean>
  /** See {@link LocalGatesOptions.policyFrom}. With it, a change to the workspace's `.intutic/sops` refreshes nothing. */
  policyFrom?: string
  /** Runs before a file is looked at or put back. */
  before?: () => Promise<void>
  /** Runs once it has been dealt with. */
  after?: () => void
}

/** {@link keepLocalGates}, for gates known to be there. */
export async function keepGates(opts: KeepGatesOptions): Promise<() => Promise<void>> {
  const { root, harnesses, policyFrom } = opts
  const warn = opts.warn ?? ((line: string) => log.warn(line))

  const install = () => installLocalGates({ workspaceRoot: root, harnesses, routing: false, policyFrom, warn })
  const refresh = async (why: string): Promise<void> => {
    try {
      const result = await install()
      log.info(`Local gates ${why} (${result.snapshot.ruleCount} snapshot rules, ${result.gates.length} harness(es)).`)
      // Decide logs past their 30 days go with each refresh; never throws.
      await pruneDecideLogs()
    } catch (err) {
      warn(`Could not refresh the local gates: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const warnNotInForce = async (): Promise<void> => {
    for (const line of await gatesNotInForce(harnesses, root)) warn(line)
  }
  if (!opts.guardOnly) {
    await refresh('refreshed')
    // Off since before start: a person's own choice, perhaps, so it is named
    // rather than undone.
    await warnNotInForce()
  }

  let timer: NodeJS.Timeout | null = null
  let running: Promise<void> = Promise.resolve()
  const sops = opts.guardOnly || policyFrom ? null : watch(join(root, '.intutic', 'sops'), { ignoreInitial: true })
  sops?.on('all', () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      running = running.then(() => refresh('refreshed after an .intutic/sops change'))
    }, SOPS_DEBOUNCE_MS)
  })
  sops?.on('error', (err) => warn(`Stopped watching .intutic/sops: ${err instanceof Error ? err.message : String(err)}`))

  const notOurs = new Set<string>(Object.values(HarnessType).filter((h) => !harnesses.includes(h)))
  const keepInForce = async (file: string): Promise<void> => {
    if (await opts.paused?.()) return
    await opts.before?.()
    // With a gate go the settings that switch it off, which only the guard writes.
    const files = [...new Set([file, ...hookSwitches(root).filter((s) => s.switchesOnly).map((s) => s.file)])]
    const before = await Promise.all(files.map(stamp))
    if (!(await guardSettingsFile(file, root, [], '', undefined, notOurs, install, install))) return
    const after = await Promise.all(files.map(stamp))
    const back = files.filter((_, i) => after[i] !== before[i])
    if (back.length === 0) return warnNotInForce()
    for (const f of back) warn(`Put back ${f}: something other than Intutic changed it, and the gates depend on it. To change it yourself, ${opts.toChange} first.`)
  }
  const guard = startWatcher(root, [], (file) => {
    if (!isGuardedPath(file, root)) return Promise.resolve()
    running = running.then(() => keepInForce(file)).catch((err: unknown) => {
      warn(`Could not check ${file}: ${err instanceof Error ? err.message : String(err)}`)
    }).finally(() => opts.after?.())
    return running
  })
  return async () => {
    if (timer) clearTimeout(timer)
    await Promise.all([sops?.close(), guard.stop()])
    await running
  }
}
