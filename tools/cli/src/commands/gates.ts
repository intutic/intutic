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
import { installLocalGates, type LocalGate } from '../lib/localGates.js'
import { gatesNotInForce, governedHarnesses, keepLocalGates } from '../lib/keepGates.js'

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
      else if (!waiting) log.info('No local gates to keep: waiting for `intutic gates install`.')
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
