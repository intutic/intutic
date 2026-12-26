/**
 * `intutic gates install` — install the harness hook gates and rules files on
 * a machine with no control plane.
 *
 * `intutic connect` installs the same gates and keeps them in sync with a
 * control plane. This writes them from this machine alone: the gate per
 * recorded harness, the rules files from the local `.intutic/sops`, and a
 * policy snapshot with the built-in tiers and the local `review_before:`
 * tokens, which refuse rather than hold (nothing could approve a hold), and
 * the bundled agent skills (Kitkat and the rule author) where missing, as
 * connect does. The harnesses' LLM traffic is routed through the local proxy only with
 * `--route`. See lib/localGates.ts.
 *
 * Refused while this machine has a login: connect owns the gates then.
 *
 * `intutic gates watch` keeps what it installed in force (lib/keepGates.ts)
 * until it is stopped, as `intutic start` does, without a proxy: for a machine
 * whose agents do not all run under `intutic exec`. `intutic daemon install
 * --gates` runs it as a service.
 *
 * With `--system`, an administrator installs a copy no program of the user's
 * can change (lib/systemGates.ts).
 *
 * @module
 */

import * as node_fs from 'node:fs'
import * as node_os from 'node:os'
import * as node_path from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import pc from 'picocolors'
import { DECIDE_RECORD_TAG, decideRuleHash, decodeDecideRecord, HarnessType, validateDecideRule } from '@intutic/shared-types'
import { SNAPSHOT_RULES, writeBundledSkills } from '@intutic/sync-daemon'
import { log } from '../lib/logger.js'
import { loadConfig, loadCredentials, saveConfig } from '../config/store.js'
import { gatesSource, installLocalGates, type LocalGate } from '../lib/localGates.js'
import { gatesNotInForce, governedHarnesses, keepLocalGates } from '../lib/keepGates.js'
import { applySystemGates, claudePolicy, makeFolder, readSystemJob, uninstallSystemGates, type SystemInstall, type SystemJob } from '../lib/installSystemGates.js'
import { asAdministrator, keptByService, sha256, SYSTEM_REFUSAL, systemCommand, systemGates, systemGatesDir, WATCH_SCRIPT, type GatedUser } from '../lib/systemGates.js'
import { elevated, runElevated } from '../lib/windowsTask.js'
import { installSystemGatesService, serviceSettings, thisCli, uninstallStandaloneService, type ServiceSettings } from './install-daemon.js'

export interface GatesInstallOptions {
  harness?: string
  add?: boolean
  route?: boolean
  dryRun?: boolean
  workspace?: string
}

export const CONNECTED_REFUSAL =
  'This machine is connected to a control plane; `intutic connect` installs and refreshes gates. ' +
  'Run `intutic disconnect` first to switch to local gates.'

function show(p: string): string {
  const home = node_os.homedir()
  return p === home || p.startsWith(home + node_path.sep) ? `~${p.slice(home.length)}` : p
}

function describeGate(gate: LocalGate): string {
  if (gate.kind === 'hook') return gate.path ? show(gate.path) : pc.yellow('no gate file found')
  if (gate.kind === 'sdk') return pc.dim('gated in your code by the Intutic SDK; rules file only')
  if (gate.kind === 'delegated') return pc.dim('gated by the harness it runs inside')
  if (gate.kind === 'bridge') return pc.dim('gated through its MCP bridge')
  return pc.dim('no tool-call gate; rules file only')
}

/**
 * The decide rules the snapshot just written carries, as one line: how many
 * enforce, and why the others run as shadow. Null when it carries none.
 */
export function decideSummary(rulesPath: string): string | null {
  let text: string
  try {
    text = node_fs.readFileSync(rulesPath, 'utf-8')
  } catch {
    return null
  }
  const check = (ir: unknown) => {
    const v = validateDecideRule(ir)
    return v.ok ? decideRuleHash(v.rule, (t) => createHash('sha256').update(t, 'utf8').digest('hex')) : null
  }
  const records = text
    .split('\n')
    .filter((l) => l.startsWith(`${DECIDE_RECORD_TAG}\t`))
    .map((l) => decodeDecideRecord(l, check))
    .filter((r): r is NonNullable<typeof r> => r !== null)
  if (records.length === 0) return null
  const enforce = records.filter((r) => r.rollout === 'enforce').length
  const why = new Map<string, number>()
  for (const r of records) if (r.rollout === 'shadow') why.set(r.stampedBy === 'rule' ? 'rollout: shadow' : r.stampedBy, (why.get(r.stampedBy === 'rule' ? 'rollout: shadow' : r.stampedBy) ?? 0) + 1)
  const shadow = [...why].map(([k, n]) => `${n} ${k}`).join(', ')
  return (
    `Decide rules: ${records.length} compiled, ${enforce} stamped enforce` +
    (shadow ? `; shadow: ${shadow}` : '') +
    (why.has('no-pins') ? ' (a rule enforces only after `intutic decide eval` passes for the engine\'s model)' : '')
  )
}

export async function runGatesInstall(opts: GatesInstallOptions): Promise<void> {
  if (!opts.dryRun && keptByService()) {
    log.error(SYSTEM_REFUSAL)
    process.exitCode = 1
    return
  }
  await installUserGates(opts)
}

async function installUserGates(opts: GatesInstallOptions): Promise<void> {
  if ((await loadCredentials()) !== null) {
    log.error(CONNECTED_REFUSAL)
    process.exitCode = 1
    return
  }
  const config = loadConfig()
  if (!config) {
    log.error('Workspace not initialized. Run `intutic init` first.')
    process.exitCode = 1
    return
  }

  const workspaceRoot = opts.workspace ? node_path.resolve(opts.workspace) : config.workspaceRoot
  let harnesses: string[] = governedHarnesses(config)

  if (opts.harness !== undefined) {
    const id = opts.harness
    const known: string[] = Object.values(HarnessType)
    if (!known.includes(id)) {
      log.error(`Unknown harness "${id}". Known harnesses: ${[...known].sort().join(', ')}`)
      process.exitCode = 1
      return
    }
    if (!harnesses.includes(id)) {
      if (!opts.add) {
        log.error(`${id} is not recorded for this workspace. Run \`intutic init\` to detect it, or add --add to record it.`)
        process.exitCode = 1
        return
      }
      if (!opts.dryRun) {
        saveConfig({
          ...config,
          harnesses: [...new Set([...config.harnesses, id as HarnessType])],
          disconnectedHarnesses: config.disconnectedHarnesses?.filter((h) => h !== id),
        })
      }
      log.info(`${opts.dryRun ? 'Would record' : 'Recorded'} ${id} in ~/.intutic/config.json.`)
    }
    harnesses = [id]
  }

  if (harnesses.length === 0) {
    log.error('No harnesses are recorded for this workspace. Run `intutic init` to detect them, or pass --harness <id> --add.')
    process.exitCode = 1
    return
  }

  const routing = Boolean(opts.route)
  const result = await installLocalGates({
    workspaceRoot,
    harnesses,
    routing,
    dryRun: opts.dryRun,
    warn: (line) => log.warn(line),
  })
  // The agent skills connect writes, so an agent here knows what a refusal
  // means; only missing ones, and disconnect takes back the ones it wrote.
  const skills = await writeBundledSkills(workspaceRoot, { dryRun: opts.dryRun })

  log.header(opts.dryRun ? 'intutic gates install would write:' : 'Intutic — local gates installed')
  log.field('Workspace', workspaceRoot)
  log.field(
    'Routing',
    routing
      ? `${result.proxyUrl} — the proxy must be running (\`intutic start\`, or \`intutic daemon install --proxy\`)`
      : 'off (add --route to also send the harnesses\' LLM traffic through the local proxy)',
  )
  console.log('')
  for (const file of [...result.files, ...skills]) console.log(`  ${opts.dryRun ? 'would write' : 'wrote'} ${show(file)}`)
  console.log('')
  log.info(
    `Policy snapshot: ${result.snapshot.ruleCount} rule(s)` +
      (result.snapshot.digest ? `, digest ${result.snapshot.digest}` : '') +
      (result.holdTokens.length > 0 ? `; review_before: ${result.holdTokens.join(', ')} refused (no control plane to hold for)` : ''),
  )
  if (!opts.dryRun) {
    const decide = decideSummary(node_path.join(node_os.homedir(), '.intutic', 'hooks', SNAPSHOT_RULES))
    if (decide) log.info(decide)
  }
  console.log('')
  log.info('Gates:')
  const width = Math.max(...result.gates.map((g) => g.harness.length))
  for (const gate of result.gates) {
    const mark = gate.kind !== 'hook' ? pc.dim('–') : gate.path ? pc.green('✔') : pc.yellow('!')
    console.log(`  ${mark} ${gate.harness.padEnd(width)}  ${describeGate(gate)}`)
  }
  console.log('')
  if (opts.dryRun) {
    log.dim('Nothing was written (--dry-run).')
    return
  }
  for (const line of await gatesNotInForce(harnesses as HarnessType[], workspaceRoot)) log.warn(line)
  log.dim(
    'Re-run after editing .intutic/sops, or keep `intutic start` or `intutic gates watch` running: both refresh them when the SOPs change, ' +
      'and put them back when anything else changes them.',
  )
  log.success('Undo with `intutic disconnect`.')
}

const failed = (err: unknown): void => {
  log.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}

type Job = SystemJob & { user: GatedUser; settings: ServiceSettings }

/** What `gates install --system` does as an administrator. */
async function applySystem(job: Job): Promise<SystemInstall> {
  const before = systemGates()
  const done = await applySystemGates(job)
  try {
    if (job.service) await installSystemGatesService({ ...job, ...done, script: node_path.join(done.dir, WATCH_SCRIPT) })
  } catch (err) {
    if (!before) await removeSystem(job.service)
    throw err
  }
  return done
}

/** What came of a job, for the process that asked for it. */
const resultFile = () => node_path.join(systemGatesDir(), 'result.json')

/**
 * On Windows, has an administrator do the job in another process, once
 * Windows has asked for one. The answer is in the administrator's folder: a
 * file of the user's could be a link to anything.
 */
async function handOver(job: Job): Promise<SystemInstall> {
  const dir = node_fs.mkdtempSync(node_path.join(node_os.tmpdir(), 'intutic-gates-'))
  const text = JSON.stringify(job)
  try {
    node_fs.writeFileSync(node_path.join(dir, 'job.json'), text)
    log.info('Windows now asks for an administrator, who writes them.')
    const code = runElevated([...thisCli(), 'gates', 'install', '--system', '--job', node_path.join(dir, 'job.json'), sha256(text)])
    const said = node_fs.existsSync(resultFile()) ? JSON.parse(node_fs.readFileSync(resultFile(), 'utf-8')) : {}
    if (said.job !== sha256(text)) throw new Error(`the administrator's part ended with ${code}; somebody else may own ${node_path.dirname(systemGatesDir())}`)
    if (said.error) throw new Error(said.error)
    return said.done
  } finally {
    node_fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** The administrator's side of {@link handOver}. */
export async function runSystemGatesJob(job: Job, digest: string): Promise<void> {
  const answer: { job: string; done?: SystemInstall; error?: string } = { job: digest }
  try {
    answer.done = await applySystem(job)
  } catch (err) {
    answer.error = err instanceof Error ? err.message : String(err)
    process.exitCode = 1
  }
  try {
    makeFolder(systemGatesDir())
    node_fs.writeFileSync(resultFile(), JSON.stringify(answer))
  } catch {
    // Somebody else's folder: the exit code has to do.
  }
}

async function removeSystem(service: boolean): Promise<ReturnType<typeof uninstallSystemGates>> {
  if (service) await uninstallStandaloneService('gates', { system: true })
  return uninstallSystemGates()
}

/**
 * `intutic gates install --system`: the user's own gates, then a second copy
 * only an administrator can change, and the service that keeps the first
 * (lib/systemGates.ts).
 */
export async function runSystemGatesInstall(opts: GatesInstallOptions, user: GatedUser): Promise<void> {
  if ((await gatesSource()) === 'connect') return failed(CONNECTED_REFUSAL)
  await installUserGates(opts)
  const config = loadConfig()
  if (process.exitCode || !config || opts.dryRun) return
  const workspaceRoot = opts.workspace ? node_path.resolve(opts.workspace) : config.workspaceRoot
  const harnesses = governedHarnesses(config)
  try {
    const windows = process.platform === 'win32'
    const service = windows || process.platform === 'darwin' || node_fs.existsSync('/run/systemd/system')
    const settings = serviceSettings()
    if (settings.autoRun) log.warn(`Windows runs this before each command of yours, and can then skip the command: ${settings.autoRun}. It stays as it is; take it out of HKCU\\Software\\Microsoft\\Command Processor if it is not yours.`)
    const job = { ...(await readSystemJob({ workspaceRoot, harnesses, user, service })), user, settings }
    const done = windows && !elevated() ? await handOver(job) : await asAdministrator(() => applySystem(job))
    log.header('Intutic — gates only an administrator can change')
    log.field('Folder', done.dir)
    for (const f of done.registered) console.log(`  ${pc.green('✔')} ${f.harness}: ${f.file}`)
    const policy = done.registered.some((f) => f.harness === HarnessType.CLAUDE_CODE) ? claudePolicy() : null
    if (policy) log.warn(`Your organisation manages Claude Code in ${policy}, so it does not read this file: have the same hooks added there.`)
    for (const f of done.notOurs) {
      log.warn(`${f.file} is there already and is not Intutic's, so ${f.harness} runs no administrator's gate. Add this to it:`)
      console.log(f.content)
    }
    const without = harnesses.filter((h) => ![...done.registered, ...done.notOurs].some((f) => f.harness === h))
    if (without.length > 0) log.info(`No administrator's settings for hooks: ${without.join(', ')}. ${service ? 'The service puts their gates back when something changes them.' : 'Their gates stay the user\'s.'}`)
    if (service) {
      log.info(`A service keeps the gates of ${workspaceRoot} in force, as ${user.name}.`)
    } else {
      const vars = Object.entries({ HOME: user.home, UV_USE_IO_URING: '0', ...done.env }).map(([k, v]) => `${k}=${v}`)
      log.warn(`This machine does not run systemd, so nothing keeps the user's own gates. Have your init system run, as root: env -i ${vars.join(' ')} ${done.node} ${node_path.join(done.dir, WATCH_SCRIPT)}`)
    }
    log.success(`Run it again after a change to .intutic/sops or the harnesses. Undo with \`${systemCommand('uninstall')}\`.`)
  } catch (err) {
    failed(new Error(`The administrator's gates are not installed: ${err instanceof Error ? err.message : String(err)}`))
  }
}

/** `intutic gates uninstall --system`: the user's own gates stay, until `intutic disconnect`. */
export async function runSystemGatesUninstall(): Promise<void> {
  try {
    await asAdministrator(async () => {
      const installed = systemGates()
      if (!installed) return log.info('No administrator\'s gates are installed.')
      if (process.platform === 'win32' && !elevated()) {
        log.info('Windows now asks for an administrator, who removes them.')
        const code = runElevated([...thisCli(), 'gates', 'uninstall', '--system'])
        if (systemGates()) throw new Error(`They are still installed: the administrator's part ended with ${code}.`)
        for (const file of Object.keys(installed.files)) if (node_fs.existsSync(file)) log.warn(`Left ${file}: it was changed after Intutic wrote it. Take Intutic's part out yourself.`)
        return log.success('Removed. The user\'s own gates stay: `intutic disconnect` removes those.')
      }
      const { removed, changed } = await removeSystem(installed.service)
      for (const file of removed) console.log(`  removed ${file}`)
      for (const file of changed) log.warn(`Left ${file}: it was changed after Intutic wrote it. Take Intutic's part out yourself.`)
      log.success('Removed. The user\'s own gates stay: `intutic disconnect` removes those.')
    })
  } catch (err) {
    failed(err)
  }
}

/**
 * `intutic gates watch`: keeps the local gates in force until it is stopped.
 * With none to keep yet it waits for them, so as a service it can be there
 * before `gates install` is run; it takes a change of ~/.intutic/config.json
 * and a login or logout as they come. A config or snapshot that has gone is no
 * reason to let go: that is one of the things it is there to put back.
 */
export async function runGatesWatch(opts: { signal?: AbortSignal; everyMs?: number } = {}): Promise<void> {
  const stopping = opts.signal ?? untilStopped()
  let stop: (() => Promise<void>) | null = null
  let kept = ''
  let waiting = false
  while (!stopping.aborted) {
    const config = loadConfig()
    const now = JSON.stringify([config, (await loadCredentials()) !== null])
    if (stop && config && now !== kept) {
      await stop()
      stop = null
    }
    if (!stop) {
      stop = await keepLocalGates({ command: 'intutic gates watch' })
      kept = now
      if (stop) log.info(`Keeping the gates of ${config?.workspaceRoot} in force.`)
      else if (!waiting) log.info(keptByService() ? 'An administrator\'s service keeps the gates.' : 'No local gates to keep: waiting for `intutic gates install`.')
      waiting = !stop
    }
    await sleep(opts.everyMs ?? 30_000, undefined, { signal: stopping }).catch(() => undefined)
  }
  await stop?.()
}

function untilStopped(): AbortSignal {
  const stopping = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stopping.abort())
  return stopping.signal
}
