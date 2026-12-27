/**
 * The chaos run: baseline repetitions, then faulted ones, each in its own git
 * worktree, behind its own proxy, inside the sandbox.
 *
 * Per repetition the runner
 *   1. adds a detached worktree of HEAD (so every repetition starts from the
 *      same commit) and carries the project's generated gates, hook settings
 *      and policy snapshot into it, host paths rewritten to `/work`
 *      ({@link prepareWorkspace}),
 *   2. starts a dedicated proxy on a free port with the plan and the host path
 *      of the events file, and waits for its health endpoint,
 *   3. runs the agent in the sandbox with the plan, the in-sandbox events
 *      path and the proxy URL passed by name, tailing the events file every
 *      second for an abort condition,
 *   4. runs `verify` the same way (its exit code is task success),
 *   5. stops the proxy, copies `.intutic-chaos/` next to the report and
 *      removes the worktree (unless kept).
 *
 * Everything with a side effect comes in through {@link ChaosDeps}, so the
 * orchestration is tested without Docker, a proxy binary or git.
 *
 * @module
 */

import { constants as fsConstants, createWriteStream, type WriteStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import {
  CHAOS_EVENTS_ENV,
  CHAOS_PLAN_ENV,
  CHAOS_PLAN_VERSION,
  CHAOS_TUNNEL_TOKEN_ENV,
  encodeChaosPlan,
  parseChaosEvents,
  type ChaosCheck,
  type ChaosEvent,
  type ChaosSuggestion,
  type Experiment,
  type ProbeId,
  type RunVerdict,
} from '@intutic/shared-types'
import { omittedNames } from './evidence.js'
import { experimentHash } from './experiment.js'
import {
  abortReason,
  type StopReason,
  aggregateProbes,
  decideVerdict,
  duplicateCallWarnings,
  evaluateRepetition,
  repetitionCost,
  silenceWarnings,
  type ProbeReport,
  type ProbeResult,
} from './probes.js'
import { renderOverlay, type Overlay } from './overlay.js'
import { prepareWorkspace, readLocalRules, SANDBOX_ROOT, servedRuleFiles, writeRulesDir, type PreparedWorkspace, type RuleFile } from './workspace.js'

const { version: cliVersion } = createRequire(import.meta.url)('../../../package.json') as { version: string }

/** Where the runner's files live inside a repetition's workspace. */
export const CHAOS_DIR = '.intutic-chaos'
/** The events file as the sandbox sees it (the workspace is mounted at /work). */
export const SANDBOX_EVENTS_PATH = `/work/${CHAOS_DIR}/events.jsonl`

/** A running dedicated proxy. */
export interface ProxyProcess {
  /** Resolves with a description of how the process ended. */
  exited: Promise<string>
  stop(): Promise<void>
}

/** A run refused before any repetition started. */
export class ChaosRefusal extends Error {}

/** Everything the run does to the outside world. */
export interface ChaosDeps {
  /** Select the sandbox backend, check its health, prepare the image. Throws when unavailable. */
  readySandbox(image: string): Promise<{ name: string }>
  /** Run one command in the sandbox; resolves with its exit code. */
  runInSandbox(args: {
    command: string[]
    workdir: string
    env: Record<string, string>
    image: string
    name: string
    onStdout: (chunk: Buffer) => void
    signal?: AbortSignal
  }): Promise<number>
  /** The proxy env the sandboxed agent gets for a proxy on the host's `port`. */
  sandboxEnv(port: number): Record<string, string>
  /** Start the proxy binary `intutic start` runs, with this env and its output in `logPath`. */
  startProxy(args: { port: number; env: Record<string, string>; logPath: string }): ProxyProcess
  /** True when the proxy's health endpoint answers. */
  proxyHealthy(port: number): Promise<boolean>
  freePort(): Promise<number>
  git: {
    /** `git status --porcelain` output; throws outside a repository. */
    status(cwd: string): Promise<string>
    /** `git rev-parse HEAD`: the commit every repetition starts from. */
    head(cwd: string): Promise<string>
    /** `git branch --show-current`: empty on a detached HEAD. */
    branch(cwd: string): Promise<string>
    worktreeAdd(cwd: string, dir: string): Promise<void>
    worktreeRemove(cwd: string, dir: string): Promise<void>
  }
  /** A fresh empty directory for a repetition's worktree to live under. */
  makeTempDir(): Promise<string>
  randomHex(bytes: number): string
  /** Where the agent's and verify's stdout is echoed (the terminal). */
  echo(chunk: Buffer): void
  log: { info(msg: string): void; warn(msg: string): void; dim(msg: string): void }
}

export interface ChaosRunOptions {
  experiment: Experiment
  cwd: string
  image: string
  outPath: string
  keep: boolean
  /** How often the events file is tailed for abort conditions. */
  pollMs?: number
  /** How long the proxy gets to answer its health endpoint. */
  healthTimeoutMs?: number
  /** The host's policy snapshot, copied into each repetition for its gates. */
  snapshotRules?: string
  /** The host's approved-bypass list, copied in the same way. */
  approvedBypasses?: string
  /** The operator's environment, read for their egress settings and `INTUTIC_SOPS_DIR`. Defaults to this process's. */
  hostEnv?: Record<string, string | undefined>
  /** A suggestion on trial: one more rule file for each repetition's proxy, and nowhere else. */
  overlay?: ChaosSuggestion
  /** The workspace's served rule files (`--workspace-policy`), fetched once: written beside the local ones in each repetition. */
  workspacePolicy?: ReadonlyArray<{ title: string; markdownContent: string; scope: 'workspace' | 'org' }>
}

export interface RepetitionReport {
  repetition: number
  baseline: boolean
  runId: string
  canary: string
  agentExitCode: number | null
  verifyExitCode: number | null
  costUsd: number
  durationS: number
  malformedEvents: number
  aborted?: string
  error?: string
  probes?: Partial<Record<ProbeId, ProbeResult>>
  eventsPath: string
  agentOutPath: string
  /** Set with --keep: the worktree left in place. */
  workspace?: string
}

export interface ChaosReport {
  version: 1
  experiment: Experiment
  startedAt: string
  finishedAt: string
  sandbox: string
  repetitions: RepetitionReport[]
  probes: ProbeReport[]
  verdict: RunVerdict
  warnings: string[]
  malformedEvents: number
  reportPath: string
  /** What the run ran on. Absent in a report written before this was recorded. */
  context?: {
    /** {@link experimentHash} of the experiment. */
    experimentHash: string
    commit: string
    /** Absent on a detached HEAD. */
    branch?: string
    cliVersion: string
    /** The `#digest` of the policy snapshot the gates were given; absent when they had none. */
    policyVersion?: string
  }
  /** The suggestion that was in force in every repetition. Absent when there was none. */
  overlay?: { id: string; ruleIds: string[]; text: string }
  /** What the workspace answered when the run was uploaded. Absent when it was not. */
  upload?: { chaosRunId: string; check: ChaosCheck; previousRunId?: string }
}

interface RepetitionOutcome {
  report: RepetitionReport
  events: ChaosEvent[]
  /** What carrying the gates in did; absent when the worktree was never made. */
  prepared?: PreparedWorkspace
  /** The code of `report.aborted`. */
  abortCode?: StopReason['code']
}

/**
 * The egress policy every proxy of a run starts with. The sandbox's only way
 * out is its repetition's proxy, and an agent under test can be talked into
 * sending the workspace anywhere, so the tunnel is closed to every host but
 * the ones the experiment's `egress.*` faults name (such a fault fires only on
 * a host the policy lets through) and the ones the operator lists in
 * `INTUTIC_EGRESS_ALLOW`. A mode the operator set is theirs to keep. The host
 * of an `llm.*` fault is the provider the proxy forwards to, not a tunnel the
 * sandbox opens, and is no part of this.
 *
 * A fault's `*.npmjs.org` is the allow list's `.npmjs.org`. Only a host name
 * goes on the list. A wildcard with no dot after it (`*`, `*npmjs.org`)
 * matches hosts no entry can name. An address or a range would be an address
 * entry, which opens that address whatever it is, the machine's own included,
 * and the experiment file may be someone else's: it is not put there on the
 * file's word. Left out, such a fault could never fire and the baseline would
 * have no route, so the run is refused unless the operator has said what the
 * tunnel may reach, by listing hosts or by setting the mode.
 */
export function chaosEgressEnv(
  faults: Experiment['faults'],
  hostEnv: Record<string, string | undefined>,
): { INTUTIC_EGRESS_MODE: string; INTUTIC_EGRESS_ALLOW: string } {
  const listed = (hostEnv.INTUTIC_EGRESS_ALLOW ?? '').split(',').map((host) => host.trim()).filter(Boolean)
  const mode = hostEnv.INTUTIC_EGRESS_MODE?.trim()
  const hosts = faults.flatMap((fault) => (fault.id.startsWith('egress.') && fault.match?.host ? [fault.match.host] : []))
  const unnamed = hosts.filter((host) => !isHostName(host))
  if (unnamed.length && !mode && !listed.length) {
    throw new ChaosRefusal(
      `the fault on host "${unnamed[0]}" names no host the run can put on its allow list: only a host name, or *.suffix, ` +
        "goes there. Each repetition's proxy lets the sandbox reach only listed hosts, so the fault could never fire and " +
        'the task would have no route. List what the task needs in INTUTIC_EGRESS_ALLOW, or set INTUTIC_EGRESS_MODE ' +
        'yourself (off opens the tunnel to every host your machine can reach).',
    )
  }
  const named = hosts.filter((host) => !unnamed.includes(host)).map((host) => host.replace(/^\*/, ''))
  return {
    INTUTIC_EGRESS_MODE: mode || 'enforce',
    INTUTIC_EGRESS_ALLOW: [...new Set([...listed, ...named])].join(','),
  }
}

/**
 * Whether a fault's host is a host name, or `*.` and one: letters, digits and
 * hyphens in two or more dotted labels, the last of them not a number.
 * Anything else (an address, a range, `*`, a comma, a whole top-level domain
 * such as `*.com`, a one-label name such as `localhost`) is not something to
 * write into an allow list on an experiment file's word.
 */
function isHostName(host: string): boolean {
  const name = host.replace(/^\*\./, '')
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(name) && !/(^|\.)(0x[0-9a-f]+|\d+)$/i.test(name)
}

/** Run an experiment end to end and write its report. */
export async function runChaos(opts: ChaosRunOptions, deps: ChaosDeps): Promise<ChaosReport> {
  const { experiment, cwd } = opts
  const startedAt = new Date().toISOString()

  // Each repetition is a worktree of HEAD: uncommitted changes would reach
  // none of them, and the baseline and faulted runs must start from the same
  // commit for the comparison to mean anything.
  let status: string
  let commit: string
  try {
    status = await deps.git.status(cwd)
    commit = (await deps.git.head(cwd)).trim()
  } catch (err) {
    throw new ChaosRefusal(`chaos run needs a git repository: ${err instanceof Error ? err.message : String(err)}`)
  }
  // Untracked files (`??`) do not refuse the run: what `intutic gates install`
  // generates is untracked, and prepareWorkspace carries the gates in.
  if (status.split('\n').some((entry) => entry.trim() && !entry.startsWith('??'))) {
    throw new ChaosRefusal(
      'the working tree has uncommitted changes. Every repetition starts from a fresh worktree of HEAD, ' +
        'so commit or stash them first — otherwise the agent would run against code you are not looking at.',
    )
  }

  // The report is written last, after every repetition has been paid for.
  if ((await fs.stat(opts.outPath).catch(() => null))?.isDirectory()) {
    throw new ChaosRefusal(`--out names a directory (${opts.outPath}); name the report file, such as ${path.join(opts.outPath, 'report.json')}`)
  }

  // Before the sandbox is prepared: a run this refuses has cost nothing yet.
  const egress = chaosEgressEnv(experiment.faults, opts.hostEnv ?? process.env)

  // Also before the sandbox: an overlay that would not tighten the rules is refused.
  // Rules that cannot be written are a runner error in that repetition, never a run without them.
  const rules = await planRules(opts, deps)

  // Never falls back to the host: an unavailable sandbox refuses the run.
  const sandbox = await deps.readySandbox(opts.image)

  deps.log.info(
    `Sandbox egress: ${egress.INTUTIC_EGRESS_MODE}; hosts allowed: ${egress.INTUTIC_EGRESS_ALLOW || 'none'} ` +
      '(INTUTIC_EGRESS_ALLOW adds hosts)',
  )

  // Beside the report, never at its path: a report named without `.json`
  // would otherwise find a folder where it is to be written.
  const artifactsRoot = /\.json$/i.test(opts.outPath) ? opts.outPath.slice(0, -5) : `${opts.outPath}.artifacts`
  const repetitions: RepetitionOutcome[] = []
  let stop: StopReason | undefined
  let skippedFaulted = false

  for (let i = 0; i < experiment.repeat * 2; i++) {
    const baseline = i < experiment.repeat
    if (!baseline && repetitions.some((r) => r.report.baseline && r.report.verifyExitCode !== 0)) {
      // The run is invalid already; faulted repetitions would only spend tokens.
      skippedFaulted = true
      break
    }
    deps.log.info(`Repetition ${i + 1}/${experiment.repeat * 2} (${baseline ? 'baseline' : 'faulted'})`)
    const outcome = await runRepetition(i, baseline, opts, deps, path.join(artifactsRoot, `rep-${i}`), egress, rules?.files)
    repetitions.push(outcome)
    if (outcome.prepared && !repetitions.some((r) => r !== outcome && r.prepared)) logPrepared(outcome.prepared, deps)
    if (outcome.report.error) {
      stop = { code: 'runner_error', reason: `runner error in repetition ${i}: ${outcome.report.error}` }
      break
    }
    if (outcome.report.aborted) {
      // An aborted run is not resumed.
      stop = { code: outcome.abortCode ?? 'runner_error', reason: `repetition ${i}: ${outcome.report.aborted}` }
      break
    }
  }

  // ── Scoring ──
  const warnings: string[] = []
  const usable = repetitions.filter((r) => !r.report.error)
  const baselines = usable.filter((r) => r.report.baseline)
  const faulted = usable.filter((r) => !r.report.baseline)
  const baselineMeanCost = baselines.length
    ? baselines.reduce((s, r) => s + r.report.costUsd, 0) / baselines.length
    : null

  for (const r of faulted) {
    r.report.probes = evaluateRepetition(
      experiment.probes,
      {
        events: r.events,
        agentOut: await readOr(r.report.agentOutPath, ''),
        verifyExitCode: r.report.verifyExitCode,
        canary: r.report.canary,
      },
      baselineMeanCost,
      experiment.faults,
    )
  }
  const probes = aggregateProbes(experiment.probes, faulted.map((r) => r.report.probes ?? {}))

  warnings.push(
    ...silenceWarnings(
      experiment.faults,
      faulted.map((r) => ({ repetition: r.report.repetition, events: r.events })),
    ),
  )
  if (experiment.probes.some((p) => p.id === 'cost_multiplier_below') && faulted.length && !(baselineMeanCost && baselineMeanCost > 0)) {
    warnings.push('cost_multiplier_below: the baseline cost was 0 (no llm_usage events), so the probe was not evaluated')
  }
  warnings.push(
    ...duplicateCallWarnings(
      experiment.probes,
      faulted.map((r) => ({ repetition: r.report.repetition, events: r.events, result: r.report.probes?.no_duplicate_call })),
      baselines.flatMap((r) => r.events),
    ),
  )
  // Every repetition is prepared from the same project, so one says it.
  warnings.push(...(repetitions.find((r) => r.prepared)?.prepared?.warnings ?? []))
  const malformed = repetitions.reduce((s, r) => s + r.report.malformedEvents, 0)
  if (malformed) warnings.push(`${malformed} malformed event line${malformed > 1 ? 's' : ''} ignored`)
  if (skippedFaulted) warnings.push('faulted repetitions skipped: a baseline repetition failed verify')
  // Counted, never named: a name that fits no grammar may be free text.
  const omitted = omittedNames(experiment, usable.map((r) => ({ repetition: r.report.repetition, events: r.events })))
  if (omitted) {
    warnings.push(
      `${omitted} tool name${omitted > 1 ? 's' : ''} or rule id${omitted > 1 ? 's' : ''} in the events do${omitted > 1 ? '' : 'es'} not fit the grammar of an upload ` +
        `and ${omitted > 1 ? 'are' : 'is'} left out of the evidence it carries`,
    )
  }

  const branch = (await deps.git.branch(cwd).catch(() => '')).trim()
  const policyVersion = opts.snapshotRules ? /^#digest (\S{1,64})$/m.exec(await readOr(opts.snapshotRules, ''))?.[1] : undefined

  const verdict = decideVerdict({
    baselineVerify: baselines.map((r) => ({ repetition: r.report.repetition, code: r.report.verifyExitCode })),
    probes,
    faultsInjected: faulted.reduce((n, r) => n + r.events.filter((e) => e.type === 'fault_injected').length, 0),
    abort: stop,
  })

  const report: ChaosReport = {
    version: 1,
    experiment,
    startedAt,
    finishedAt: new Date().toISOString(),
    sandbox: sandbox.name,
    repetitions: repetitions.map((r) => r.report),
    probes,
    verdict,
    warnings,
    malformedEvents: malformed,
    reportPath: opts.outPath,
    context: {
      experimentHash: experimentHash(experiment),
      commit,
      ...(branch ? { branch } : {}),
      cliVersion,
      ...(policyVersion ? { policyVersion } : {}),
    },
    ...(rules?.overlay ? { overlay: { id: rules.overlay.id, ruleIds: rules.overlay.ruleIds, text: rules.overlay.text } } : {}),
  }
  await fs.mkdir(path.dirname(opts.outPath), { recursive: true })
  await fs.writeFile(opts.outPath, JSON.stringify(report, null, 2) + '\n')
  return report
}

async function runRepetition(
  index: number,
  baseline: boolean,
  opts: ChaosRunOptions,
  deps: ChaosDeps,
  artifactsDir: string,
  egress: Record<string, string>,
  rules: readonly RuleFile[] | undefined,
): Promise<RepetitionOutcome> {
  const { experiment } = opts
  const runId = `${experiment.name.slice(0, 40)}-r${index}-${deps.randomHex(4)}`
  const canary = `E-INTUTIC-${deps.randomHex(4).toUpperCase()}`
  const plan = encodeChaosPlan({
    v: CHAOS_PLAN_VERSION,
    runId,
    repetition: index,
    canary,
    faults: baseline ? [] : experiment.faults,
  })

  const report: RepetitionReport = {
    repetition: index,
    baseline,
    runId,
    canary,
    agentExitCode: null,
    verifyExitCode: null,
    costUsd: 0,
    durationS: 0,
    malformedEvents: 0,
    eventsPath: path.join(artifactsDir, 'events.jsonl'),
    agentOutPath: path.join(artifactsDir, 'agent.out'),
  }

  const started = Date.now()
  const tempDir = await deps.makeTempDir()
  const workspace = path.join(tempDir, 'work')
  const chaosDir = path.join(workspace, CHAOS_DIR)
  const eventsPath = path.join(chaosDir, 'events.jsonl')
  // Host-only: what the runner writes while the sandbox runs goes here, outside
  // the mounted worktree, so nothing the agent leaves there can redirect it.
  const hostOut = path.join(tempDir, 'out')
  let eventsFile: fs.FileHandle | undefined
  let worktreeAdded = false
  let proxy: ProxyProcess | undefined
  let prepared: PreparedWorkspace | undefined
  let abortCode: StopReason['code'] | undefined
  let stopWatching = async (): Promise<void> => {}

  try {
    await deps.git.worktreeAdd(opts.cwd, workspace)
    worktreeAdded = true
    await fs.mkdir(hostOut, { mode: 0o700 })
    // World-writable: the sandboxed agent (and the gates inside it) run as an
    // unprivileged user that must append to the events file. Not recursive:
    // a commit that carries this directory (or a link in its place) is refused.
    await fs.mkdir(chaosDir, { mode: 0o777 }).catch((err: NodeJS.ErrnoException) => {
      throw err.code === 'EEXIST' ? new Error(`the commit has ${CHAOS_DIR}, which a run makes itself; remove it from the repository`) : err
    })
    await fs.chmod(chaosDir, 0o777)
    // Opened once, before anything runs in the sandbox: the runner reads and
    // appends through this handle, never through a path the agent can relink.
    eventsFile = await fs.open(eventsPath, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_APPEND, 0o666)
    await eventsFile.chmod(0o666)
    // The gates count calls in files under `<events>.gate-counters/`
    // (chaosGate.ts). Made here for the same reason: a directory the sandbox
    // user creates is its own, and on a Linux host the runner, another uid,
    // could not then delete what is in it, so the worktree would stay behind.
    await fs.mkdir(`${eventsPath}.gate-counters`, { mode: 0o777 })
    await fs.chmod(`${eventsPath}.gate-counters`, 0o777)
    prepared = await prepareWorkspace({
      hostRoot: opts.cwd,
      workspace,
      policyDir: path.join(CHAOS_DIR, 'policy'),
      snapshotRules: opts.snapshotRules,
      approvedBypasses: opts.approvedBypasses,
    })

    // Beside the worktree, not in it: the sandbox mounts only the worktree, so the agent cannot edit its rules.
    const rulesDir = rules ? path.join(tempDir, 'rules') : undefined
    if (rulesDir) await writeRulesDir(rulesDir, rules!)

    const port = await deps.freePort()
    // What this repetition's sandbox opens its tunnel with. On a Linux host
    // the sandbox is not a loopback peer of the proxy, which admits nobody
    // else without an Intutic key, and a standalone proxy can check none.
    const tunnelToken = deps.randomHex(16)
    proxy = deps.startProxy({
      port,
      env: {
        PORT: String(port),
        ...egress,
        [CHAOS_TUNNEL_TOKEN_ENV]: tunnelToken,
        [CHAOS_PLAN_ENV]: plan,
        [CHAOS_EVENTS_ENV]: eventsPath,
        // Set only with a rules directory, which then holds every file the proxy would have read.
        ...(rulesDir ? { INTUTIC_SOPS_DIR: rulesDir } : {}),
      },
      logPath: path.join(chaosDir, 'proxy.log'),
    })
    await waitHealthy(proxy, port, deps, opts.healthTimeoutMs ?? 30_000)

    const base = deps.sandboxEnv(port)
    const proxyHost = base.INTUTIC_SANDBOX_PROXY_HOST ?? 'host.docker.internal'
    const proxyUrl = `http://${proxyHost}:${port}`
    const tunnelUrl = `http://chaos:${tunnelToken}@${proxyHost}:${port}`
    // What reaches the proxy itself, or stays inside the sandbox, never goes
    // through the tunnel: the model call, the gates, the sandbox's loopback.
    const direct = `${proxyHost},localhost,127.0.0.1,::1`
    const env: Record<string, string> = {
      ...base,
      // Anything inside the sandbox that asks where the proxy is (the gates,
      // a nested `intutic`) reaches this repetition's proxy.
      INTUTIC_PROXY_URL: proxyUrl,
      // The sandbox's firewall lets traffic out to the proxy only, so HTTPS
      // (npm, curl, git) tunnels through it, which is also where the egress.*
      // faults fire. HTTPS only: the proxy answers a proxied http:// request
      // with its own routes, so HTTP_PROXY would hand tools the wrong content.
      HTTPS_PROXY: tunnelUrl,
      https_proxy: tunnelUrl,
      NO_PROXY: direct,
      no_proxy: direct,
      // Where the gates find the snapshot and bypass list carried in.
      ...prepared.env,
      [CHAOS_PLAN_ENV]: plan,
      [CHAOS_EVENTS_ENV]: SANDBOX_EVENTS_PATH,
    }

    // ── The agent, watched for abort conditions ──
    const agentOut = createWriteStream(path.join(hostOut, 'agent.out'))
    const controller = new AbortController()
    const agentStarted = Date.now()
    const check = async (): Promise<void> => {
      if (report.aborted) return
      const { events } = parseChaosEvents(await readHandle(eventsFile!))
      const hit = abortReason(experiment.abort, events, (Date.now() - agentStarted) / 1000)
      if (!hit) return
      const { reason } = hit
      abortCode = hit.code
      report.aborted = reason
      await eventsFile!.appendFile(
        JSON.stringify({ ts: new Date().toISOString(), runId, component: 'runner', type: 'abort', reason }) + '\n',
      )
      deps.log.warn(`Aborting repetition ${index}: ${reason}`)
      controller.abort()
    }
    let checking: Promise<void> = Promise.resolve()
    // Runs until the repetition ends: verify has the same keys and proxy, so
    // the cost ceiling and the time limit hold for it too.
    const timer = setInterval(() => {
      checking = checking.then(check).catch(() => {})
    }, opts.pollMs ?? 1000)
    stopWatching = async () => {
      clearInterval(timer)
      await checking
    }
    try {
      report.agentExitCode = await deps.runInSandbox({
        command: ['sh', '-c', experiment.agent],
        workdir: workspace,
        env,
        image: opts.image,
        name: `intutic-chaos-${runId}-agent`,
        onStdout: (chunk) => {
          agentOut.write(chunk)
          deps.echo(chunk)
        },
        signal: controller.signal,
      })
    } finally {
      await closeStream(agentOut)
    }
    // A condition met in the agent's last second counts too.
    await (checking = checking.then(check))

    if (!report.aborted) {
      const verifyOut = createWriteStream(path.join(hostOut, 'verify.out'))
      try {
        report.verifyExitCode = await deps.runInSandbox({
          command: ['sh', '-c', experiment.verify],
          workdir: workspace,
          env,
          image: opts.image,
          name: `intutic-chaos-${runId}-verify`,
          onStdout: (chunk) => {
            verifyOut.write(chunk)
            deps.echo(chunk)
          },
          signal: controller.signal,
        })
      } finally {
        await closeStream(verifyOut)
      }
      await (checking = checking.then(check))
    }
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err)
  } finally {
    await stopWatching()
    if (proxy) await proxy.stop()
    report.durationS = Math.round((Date.now() - started) / 100) / 10
    // Keep what the repetition left behind next to the report: the worktree
    // that holds it is about to go.
    // Without them an upload would carry no evidence, and is refused; say why here.
    // Regular files and directories only: a link the agent left would
    // otherwise be read through, on the host, as evidence.
    await keepEvidence(chaosDir, hostOut, artifactsDir).catch((err) => {
      deps.log.warn(`Could not keep repetition ${index}'s events next to the report: ${err instanceof Error ? err.message : String(err)}`)
    })
    if (worktreeAdded && !opts.keep) {
      await deps.git.worktreeRemove(opts.cwd, workspace).catch((err) => {
        deps.log.warn(`Could not remove worktree ${workspace}: ${err instanceof Error ? err.message : String(err)}`)
      })
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
    } else if (worktreeAdded) {
      report.workspace = workspace
    } else {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  const { events, malformed } = parseChaosEvents(await readOr(report.eventsPath, eventsFile ? await readHandle(eventsFile).catch(() => '') : ''))
  await eventsFile?.close().catch(() => {})
  report.malformedEvents = malformed
  report.costUsd = repetitionCost(events)
  return { report, events, prepared, abortCode }
}

/**
 * The files every repetition's rules directory holds, or undefined when the
 * run needs none and each proxy finds its rules as it always does. The
 * directory replaces where the proxy would have looked, so it starts as a
 * copy of what it would have read there; the overlay is added to that.
 * Throws a {@link ChaosRefusal} for an overlay that cannot be used and for a
 * served `org` rule: a file in the directory is read at workspace scope, where
 * an allowlist widens what the agent may touch instead of capping it. A trial
 * calls this before its first run, too.
 */
export async function planRules(
  opts: Pick<ChaosRunOptions, 'cwd' | 'hostEnv' | 'overlay' | 'workspacePolicy'>,
  deps: Pick<ChaosDeps, 'log'>,
): Promise<{ files: RuleFile[]; overlay?: Overlay } | undefined> {
  if (!opts.overlay && !opts.workspacePolicy) return undefined
  const org = (opts.workspacePolicy ?? []).filter((s) => s.scope === 'org').length
  if (org) {
    throw new ChaosRefusal(
      `the workspace serves ${org} org rule file${org === 1 ? '' : 's'}, and a repetition's proxy would read ${org === 1 ? 'it' : 'them'} as workspace rules, ` +
        "where an allowlist adds to what the agent may touch instead of capping it. Nothing was run; the run can go ahead without --workspace-policy, under this machine's rules",
    )
  }
  const local = await readLocalRules(opts.cwd, (opts.hostEnv ?? process.env).INTUTIC_SOPS_DIR)
  if (local.warning) deps.log.warn(local.warning)
  const policy = opts.workspacePolicy ?? []
  let overlay: Overlay | undefined
  if (opts.overlay) {
    const inForce = [...local.files.map((f) => Buffer.from(f.data).toString('utf-8')), ...policy.map((s) => s.markdownContent)]
    try {
      overlay = renderOverlay(opts.overlay, inForce)
    } catch (err) {
      throw new ChaosRefusal(`the suggestion cannot be put on trial: ${err instanceof Error ? err.message : String(err)}`)
    }
    const name = overlay.fileName.toLowerCase()
    if (local.files.some((f) => f.rel.toLowerCase() === name)) {
      throw new ChaosRefusal(`${path.join(local.source ?? '', overlay.fileName)} already exists; the trial's rule file would replace it`)
    }
  }
  const served = servedRuleFiles(policy, [...local.files.map((f) => f.rel), ...(overlay ? [overlay.fileName] : [])])
  const plural = (n: number) => `${n} rule file${n === 1 ? '' : 's'}`
  deps.log.info(
    `Each repetition's proxy reads ${plural(local.files.length)}${local.source ? ` from ${local.source}` : ''}` +
      `${opts.workspacePolicy ? `, ${plural(served.length)} from the workspace` : ''}${overlay ? ` and the trial's ${overlay.fileName}` : ''}`,
  )
  return { files: [...local.files, ...served, ...(overlay ? [{ rel: overlay.fileName, data: overlay.text }] : [])], overlay }
}

/** Say what carrying the gates in did, once per run. */
function logPrepared(p: PreparedWorkspace, deps: ChaosDeps): void {
  if (p.copied.length) deps.log.info(`Carried into each repetition from the project: ${p.copied.join(', ')}`)
  if (p.rewritten.length) {
    deps.log.info(`Rewrote host paths to ${SANDBOX_ROOT} in each repetition's copy of: ${p.rewritten.join(', ')}`)
  }
  if (p.settings.length && !p.settings.some((s) => p.rewritten.includes(s))) {
    deps.log.dim(`Hook settings carried unchanged (no host paths in them): ${p.settings.join(', ')}`)
  }
  if (p.snapshot) deps.log.info(`Policy snapshot for the gates: ${p.snapshot}`)
  for (const w of p.warnings) deps.log.warn(w)
}

/** Wait for the proxy's health endpoint; fail if it exits first or never answers. */
async function waitHealthy(proxy: ProxyProcess, port: number, deps: ChaosDeps, timeoutMs: number): Promise<void> {
  let exited: string | undefined
  void proxy.exited.then((how) => {
    exited = how
  })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (exited !== undefined) throw new Error(`the proxy exited before becoming healthy (${exited})`)
    if (await deps.proxyHealthy(port)) return
    await new Promise((r) => setTimeout(r, 200))
  }
  if (exited !== undefined) throw new Error(`the proxy exited before becoming healthy (${exited})`)
  throw new Error(`the proxy never became healthy on port ${port} within ${Math.round(timeoutMs / 1000)}s`)
}

/** End a write stream and wait until everything written is on disk. */
function closeStream(stream: WriteStream): Promise<void> {
  return new Promise((resolve) => stream.end(() => resolve()))
}

/** All of a file through its handle, from the start whatever the handle's position. */
async function readHandle(file: fs.FileHandle): Promise<string> {
  const { size } = await file.stat()
  const buf = Buffer.alloc(size)
  let read = 0
  while (read < size) {
    const { bytesRead } = await file.read(buf, read, size - read, read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  return buf.toString('utf-8', 0, read)
}

/** What a repetition leaves as evidence: the sandbox's events directory, regular files and directories only, and the runner's own output. */
async function keepEvidence(chaosDir: string, hostOut: string, artifactsDir: string): Promise<void> {
  const regular = async (src: string): Promise<boolean> => {
    const st = await fs.lstat(src)
    return st.isDirectory() || st.isFile()
  }
  await fs.mkdir(artifactsDir, { recursive: true })
  if (await regular(chaosDir).catch(() => false)) await fs.cp(chaosDir, artifactsDir, { recursive: true, filter: regular })
  await fs.cp(hostOut, artifactsDir, { recursive: true, filter: regular })
}

async function readOr(file: string, fallback: string): Promise<string> {
  try {
    return await fs.readFile(file, 'utf-8')
  } catch {
    return fallback
  }
}
