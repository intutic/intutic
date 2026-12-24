/**
 * `intutic chaos` — run an agent with a known fault injected, check what it
 * did, score it.
 *
 * - `validate <file>` checks an experiment file;
 * - `list` prints the fault catalog;
 * - `run <file>` says what it will do, runs the experiment in the sandbox
 *   (never on the host), and writes the reports asked for;
 * - `history` and `compare` print the workspace's stored runs;
 * - `suggest`, `trial`, `apply`, `publish` and `draft` are the fix loop:
 *   they print what the workspace answered, and decide nothing themselves.
 *
 * The orchestration lives in lib/chaos/runner.ts; this file wires it to the
 * real sandbox, proxy binary and git, and prints the result.
 *
 * @module
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import pc from 'picocolors'
import {
  FAULT_CATALOG,
  FAULT_IDS,
  parseChaosEvents,
  type ChaosEvent,
  type ChaosSuggestion,
  type Experiment,
  type RunVerdict,
  type SopsPolicyResponse,
} from '@intutic/shared-types'
import { deriveIdentity, type GraphIdentity } from '../lib/graphIdentity.js'
import { freePort } from '../lib/localProxy.js'
import { log } from '../lib/logger.js'
import { dockerBridgeAddress, proxyCommand, sandboxBindEnv } from '../lib/proxyBinary.js'
import { resolveSnapshotRulesPath } from '../lib/policySnapshot.js'
import { selectBackend } from '../lib/sandbox/index.js'
import {
  compareRuns,
  getIncidentDraft,
  getRun,
  getSuggestions,
  getWorkspacePolicy,
  listRuns,
  publishTrial,
  recordTrial,
  uploadRun,
  type ServerExtras,
} from '../lib/chaos/client.js'
import { applySuggestion } from '../lib/chaos/apply.js'
import { buildEvidence, injectedCounts } from '../lib/chaos/evidence.js'
import { loadExperiment, parseExperiment } from '../lib/chaos/experiment.js'
import { findGates, preflightSummary } from '../lib/chaos/preflight.js'
import { renderHtml } from '../lib/chaos/render/html.js'
import { renderJUnit } from '../lib/chaos/render/junit.js'
import { clean, formatComparison, formatRunList, formatSuggestions } from '../lib/chaos/print.js'
import { renderMarkdown } from '../lib/chaos/render/markdown.js'
import { ChaosRefusal, planRules, runChaos, type ChaosDeps, type ChaosReport, type ProxyProcess } from '../lib/chaos/runner.js'
import { toRunSummary } from '../lib/chaos/summary.js'
import { runTrial } from '../lib/chaos/trial.js'
import {
  readySandbox,
  sandboxProxyEnv,
  sandboxSpec,
  SandboxUnavailableError,
  type SandboxExecOptions,
} from './exec.js'

const { version: cliVersion } = createRequire(import.meta.url)('../../package.json') as { version: string }

/** `intutic chaos validate <file>` */
export async function runChaosValidate(file: string): Promise<void> {
  const result = await loadExperiment(file)
  if (!result.ok) {
    log.error(`${file} is not a valid experiment:`)
    for (const e of result.errors) log.dim(`  ${e}`)
    process.exit(1)
  }
  const x = result.experiment
  log.success(`${file} is valid: ${x.name} — ${x.faults.length} fault${x.faults.length > 1 ? 's' : ''}, ${x.repeat} baseline + ${x.repeat} faulted repetitions`)
}

/** `intutic chaos list` */
export function runChaosList(): void {
  const width = Math.max(...FAULT_IDS.map((id) => id.length))
  console.log(pc.bold(`${'FAULT'.padEnd(width)}  ${'INJECTED BY'.padEnd(18)}  SAFETY`))
  for (const id of FAULT_IDS) {
    const { injectedBy, safety } = FAULT_CATALOG[id]
    console.log(`${id.padEnd(width)}  ${injectedBy.join(', ').padEnd(18)}  ${safety === 'mutating' ? pc.yellow(safety) : safety}`)
  }
  console.log('')
  log.dim('fail_safe faults deny, delay or error; mutating faults change what the agent sees. Every fault runs only in the sandbox.')
  log.dim(`Example experiments: ${examplesDir()}`)
}

/** The example experiments shipped with the CLI (src/ and dist/ sit at the same depth). */
export function examplesDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../resources/chaos')
}

/** The reports `intutic chaos run` writes beside its JSON one, when asked. */
export interface ReportFiles {
  junit?: string
  markdown?: string
  html?: string
}

/**
 * Whether to go ahead with a run. The question is asked only when someone is
 * at a terminal to answer it: a CI job or a script would wait on it forever,
 * so without one the run proceeds as it always has. A bare Enter is yes.
 */
export async function confirmRun(yes: boolean | undefined, isTTY: boolean, ask: () => Promise<string>): Promise<boolean> {
  if (yes || !isTTY) return true
  const answer = (await ask()).trim().toLowerCase()
  return answer === '' || answer === 'y' || answer === 'yes'
}

/**
 * One line from a terminal. An end of input or an interrupt (Ctrl-D, Ctrl-C)
 * ends the question with no line; that is a no, never silence: a command
 * that stopped there would exit 0 with nothing run.
 */
export async function askLine(question: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<string> {
  const readline = await import('node:readline')
  return new Promise<string>((resolve) => {
    const rl = readline.createInterface({ input, output })
    rl.once('close', () => resolve('n'))
    rl.once('SIGINT', () => rl.close())
    rl.question(question, (answer) => {
      resolve(answer)
      rl.close()
    })
  })
}

/**
 * Write the reports that were asked for, with what the workspace answered
 * when the run was uploaded. A run's result is its verdict: a file that
 * cannot be written is said so and changes nothing else. A failed check
 * fails a JUnit test case only under `--check`.
 */
export async function writeReports(report: ChaosReport, files: ReportFiles & Pick<UploadFlags, 'check'>, extras?: ServerExtras): Promise<void> {
  const wanted: Array<[label: string, file: string | undefined, render: () => string | Promise<string>]> = [
    ['JUnit', files.junit, () => renderJUnit(report, extras, Boolean(files.check))],
    ['Markdown', files.markdown, () => renderMarkdown(report, extras)],
    ['HTML', files.html, async () => renderHtml(report, await repetitionEvents(report), extras)],
  ]
  for (const [label, file, render] of wanted) {
    if (!file) continue
    const target = path.resolve(file)
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      await replaceFile(target, await render())
      log.field(`${label} report`, target)
    } catch (err) {
      log.warn(`Could not write the ${label} report to ${target}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * Write `target` through a temporary file beside it, renamed into place: a
 * write cut short leaves the old file whole, never an empty one.
 */
async function replaceFile(target: string, data: string): Promise<void> {
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.promises.writeFile(temp, data)
    await fs.promises.rename(temp, target)
  } catch (err) {
    await fs.promises.unlink(temp).catch(() => {})
    throw err
  }
}

/** Each repetition's events, read from the file its report names; none when it is gone. */
async function repetitionEvents(report: ChaosReport): Promise<Record<number, ChaosEvent[]>> {
  const events: Record<number, ChaosEvent[]> = {}
  for (const r of report.repetitions) {
    events[r.repetition] = parseChaosEvents(await fs.promises.readFile(r.eventsPath, 'utf-8').catch(() => '')).events
  }
  return events
}

/** What `--upload` and `--check` ask of `intutic chaos run`. */
export interface UploadFlags {
  upload?: boolean
  /** Implies `upload`. */
  check?: boolean
}

/**
 * After the JSON report is written: upload the run's summary when asked
 * (`--upload`, `--check` or `INTUTIC_CHAOS_UPLOAD=1`), print what the
 * workspace answered, and write its answer into the report.
 *
 * The check is the workspace's; this only prints it. Exit codes: a failed
 * check under `--check` is 3, and an upload or check that cannot complete
 * under `--check` is 1. Otherwise the verdict's code stands, and a failed
 * upload is one warning.
 */
export async function uploadReport(
  report: ChaosReport,
  flags: UploadFlags,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<{ code: number; extras?: ServerExtras }> {
  const code = exitCode(report.verdict)
  if (!flags.check && !flags.upload && env.INTUTIC_CHAOS_UPLOAD !== '1') return { code }
  const cannot = (why: string): { code: number } => {
    if (flags.check) {
      log.error(`The check could not complete: ${why}`)
      return { code: 1 }
    }
    log.warn(`The run was not uploaded: ${why}`)
    return { code }
  }

  let answer: Awaited<ReturnType<typeof uploadRun>>
  try {
    const kept = report.repetitions.filter((r) => !r.error)
    // A missing file would read as no events: an upload with no faults and no evidence.
    const lost = kept.filter((r) => !fs.existsSync(r.eventsPath)).map((r) => r.repetition)
    if (lost.length) throw new Error(`the events of repetition ${lost.join(', ')} are missing, so the summary would show nothing that happened there`)
    const reps = await repetitionEvents(report)
    const usable = kept.map((r) => ({ repetition: r.repetition, events: reps[r.repetition] ?? [] }))
    const summary = toRunSummary(report, buildEvidence(report.experiment, usable), {
      project: await chaosProject(env, cwd),
      source: env.CI ? 'ci' : 'cli',
      faults: injectedCounts(report.experiment, usable),
      // A run with an overlay is a trial's, never a run to compare others with.
      ...(report.overlay ? { overlay: { id: report.overlay.id, ruleIds: report.overlay.ruleIds } } : {}),
    })
    answer = await uploadRun(summary)
  } catch (err) {
    return cannot(err instanceof Error ? err.message : String(err))
  }
  if (!answer.ok) return cannot(answer.message)

  const extras = answer.data
  const { chaosRunId, check, previousRunId } = extras
  report.upload = { chaosRunId, check, ...(previousRunId ? { previousRunId } : {}) }
  try {
    await replaceFile(report.reportPath, JSON.stringify(report, null, 2) + '\n')
  } catch (err) {
    log.warn(`Could not write the workspace's answer into ${report.reportPath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  printUpload(extras)
  return { code: flags.check && !check.passed ? 3 : code, extras }
}

/** What the workspace answered, as it answered it. */
function printUpload({ chaosRunId, check, comparison }: ServerExtras): void {
  log.header('Workspace')
  log.field('Run', clean(chaosRunId))
  log.field('Check', check.passed ? pc.green('passed') : pc.red('failed'))
  for (const r of check.reasons) log.error(clean(r))
  for (const n of check.notes) log.dim(`  Not checked: ${clean(n)}`)
  if (!comparison) return
  console.log('')
  log.info(`Compared with the previous run, ${clean(comparison.a.chaosRunId)}:`)
  printComparison(formatComparison(comparison))
}

function printComparison(lines: string[]): void {
  for (const line of lines) {
    if (line.startsWith('Warning: ')) log.warn(line.slice('Warning: '.length))
    else console.log(`  ${line}`)
  }
}

/** The label runs are grouped under: `INTUTIC_CHAOS_PROJECT`, else the git root's folder name. */
async function chaosProject(env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
  if (env.INTUTIC_CHAOS_PROJECT) return env.INTUTIC_CHAOS_PROJECT
  const root = (await git(cwd, ['rev-parse', '--show-toplevel']).catch(() => '')).trim()
  return root ? path.basename(root) : undefined
}

/** `intutic chaos history`: the project's runs as the workspace lists them, newest first. Returns the exit code. */
export async function runChaosHistory(
  opts: { experiment?: string; limit?: string },
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  const limit = opts.limit === undefined ? undefined : Number(opts.limit)
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) {
    log.error(`--limit takes a whole number from 1 to 100, not ${opts.limit}`)
    return 1
  }
  const project = await chaosProject(env, cwd)
  const answer = await listRuns({ project, experiment: opts.experiment, limit })
  if (!answer.ok) {
    log.error(answer.message)
    return 1
  }
  const lines = formatRunList(answer.data.runs)
  if (!lines.length) {
    log.info(`No chaos runs are stored${project ? ` for ${project}` : ''}${opts.experiment ? ` of ${opts.experiment}` : ''}.`)
    return 0
  }
  for (const line of lines) console.log(line)
  if (answer.data.nextCursor) log.dim('There are more runs; --limit shows up to 100.')
  return 0
}

/**
 * `intutic chaos compare <run> [<run>|previous]`: the first run beside the
 * second, or beside the run before it, as the workspace compared them.
 * Returns the exit code.
 */
export async function runChaosCompare(run: string, withRun: string, opts: { force?: boolean }): Promise<number> {
  const answer = await compareRuns(run, withRun, Boolean(opts.force))
  if (!answer.ok) {
    log.error(
      answer.code === 'EXPERIMENT_MISMATCH' ? 'These are runs of two different experiments; pass --force to compare them anyway.' : answer.message,
    )
    return 1
  }
  printComparison(formatComparison(answer.data.comparison))
  return 0
}

/**
 * With `--workspace-policy`: the workspace's served rule files, fetched once
 * before the run. Null when they cannot be fetched, having said why: a run
 * asked to enforce the workspace's policy never goes ahead without it.
 */
export async function fetchWorkspacePolicy(wanted: boolean | undefined): Promise<{ sops?: SopsPolicyResponse['sops'] } | null> {
  if (!wanted) return {}
  const answer = await getWorkspacePolicy()
  if (answer.ok) return { sops: answer.data.sops }
  log.error(`Refusing to run without the workspace's policy: ${answer.message}`)
  return null
}

/** What a run is given beside its experiment, by `chaos run` and `chaos trial` alike. */
interface RunSettings {
  sandboxImage?: string
  out?: string
  keep?: boolean
  workspacePolicy?: SopsPolicyResponse['sops']
  overlay?: ChaosSuggestion
}

/**
 * Run `experiment` in the sandbox and print its summary. Throws a refusal
 * the caller reports: a run that never started has cost nothing.
 */
async function runExperiment(experiment: Experiment, settings: RunSettings): Promise<ChaosReport> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  // Under the temp dir by default: a report in the project would dirty the
  // tree the next run requires clean.
  const outPath = path.resolve(settings.out ?? path.join(await ownReportDir(path.join(os.tmpdir(), 'intutic-chaos')), `report-${experiment.name}-${stamp}.json`))
  const report = await runChaos(
    {
      experiment,
      cwd: process.cwd(),
      image: await imageFor(experiment, settings.sandboxImage),
      outPath,
      keep: Boolean(settings.keep),
      // Where this machine's gates read them, as the gates resolve it.
      snapshotRules: resolveSnapshotRulesPath(),
      approvedBypasses:
        process.env.INTUTIC_APPROVED_BYPASSES || path.join(os.homedir(), '.intutic', 'hooks', 'approved-bypasses.jsonl'),
      ...(settings.workspacePolicy ? { workspacePolicy: settings.workspacePolicy } : {}),
      ...(settings.overlay ? { overlay: settings.overlay } : {}),
    },
    await defaultDeps(),
  )
  printSummary(report)
  return report
}

/**
 * The default report folder, which on Linux sits in the temp directory every
 * user shares: made private to this user, and refused if someone else made it.
 */
export async function ownReportDir(dir: string): Promise<string> {
  await fs.promises.mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err
  })
  const st = await fs.promises.lstat(dir)
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) {
    throw new ChaosRefusal(`${dir} is not a directory of yours, so the report and evidence will not go there; pass --out`)
  }
  if (st.mode & 0o077) await fs.promises.chmod(dir, 0o700)
  return dir
}

/**
 * The image a run uses. The image's entrypoint is what puts up the sandbox's
 * firewall, so an experiment file, which may come with a cloned repository,
 * picks only one of the CLI's own images; any other runs when the operator
 * names it with --sandbox-image.
 */
export async function imageFor(experiment: Experiment, flag: string | undefined): Promise<string> {
  const { DEFAULT_SANDBOX_IMAGE, NODE_SANDBOX_IMAGE } = await import('../lib/sandbox/image.js')
  const image = flag ?? experiment.sandbox_image ?? DEFAULT_SANDBOX_IMAGE
  if (image.startsWith('-')) throw new ChaosRefusal(`sandbox image ${JSON.stringify(image)} is not an image name. Nothing was run`)
  if (flag === undefined && image !== DEFAULT_SANDBOX_IMAGE && image !== NODE_SANDBOX_IMAGE) {
    throw new ChaosRefusal(
      `the experiment names sandbox image ${image}, and an image decides the sandbox's firewall, so a run uses one the file names only when you name it too: pass --sandbox-image ${image}. Nothing was run`,
    )
  }
  return image
}

/** Why a run did not start, in one line, or the error itself when it is not a refusal. */
function refusal(err: unknown): string {
  if (err instanceof ChaosRefusal || err instanceof SandboxUnavailableError) return err.message
  throw err
}

/** The pre-flight summary, warnings as warnings. */
async function printPreflight(experiment: Experiment, sandboxImage: string | undefined): Promise<void> {
  const image = await imageFor(experiment, sandboxImage).catch((err: unknown) => {
    log.error(`Refusing to run: ${refusal(err)}`)
    process.exit(1)
  })
  for (const line of preflightSummary(experiment, { image, gates: await findGates(process.cwd()) }).split('\n')) {
    if (line.startsWith('Warning: ')) log.warn(line.slice('Warning: '.length))
    else console.log(line)
  }
}

/** Ask at a terminal, as `chaos run` does. */
function confirmAtTerminal(yes: boolean | undefined, question: string): Promise<boolean> {
  return confirmRun(yes, Boolean(process.stdin.isTTY && process.stdout.isTTY), () => askLine(question, process.stdin, process.stdout))
}

/** `intutic chaos run <file>` */
export async function runChaosRun(
  file: string,
  opts: { sandboxImage?: string; out?: string; keep?: boolean; yes?: boolean; workspacePolicy?: boolean } & ReportFiles & UploadFlags,
): Promise<void> {
  const result = await loadExperiment(file)
  if (!result.ok) {
    log.error(`${file} is not a valid experiment:`)
    for (const e of result.errors) log.dim(`  ${e}`)
    process.exit(1)
  }
  const experiment = result.experiment

  const policy = await fetchWorkspacePolicy(opts.workspacePolicy)
  if (!policy) process.exit(1)

  log.header(`Chaos run: ${experiment.name}`)
  log.dim('Every repetition runs a real agent and spends real tokens; the cost ceiling in the experiment applies to each.')
  await printPreflight(experiment, opts.sandboxImage)
  if (!(await confirmAtTerminal(opts.yes, 'Run it? [Y/n]: '))) {
    log.info('Nothing was run.')
    process.exit(1)
  }

  let report: ChaosReport
  try {
    report = await runExperiment(experiment, { ...opts, workspacePolicy: policy.sops })
  } catch (err) {
    log.error(`Refusing to run: ${refusal(err)}`)
    if (err instanceof SandboxUnavailableError) {
      log.dim('A chaos run never falls back to the host. Start Docker (or Podman) and try again.')
    }
    process.exit(1)
  }

  const { code, extras } = await uploadReport(report, opts)
  await writeReports(report, opts, extras)
  process.exit(code)
}

/** `intutic chaos suggest <run>`: the workspace's suggestions for a run. Returns the exit code. */
export async function runChaosSuggest(chaosRunId: string): Promise<number> {
  const answer = await getSuggestions(chaosRunId)
  if (!answer.ok) {
    log.error(answer.message)
    return 1
  }
  if (!answer.data.suggestions.length) {
    log.info(`The workspace has no suggestions for run ${chaosRunId}.`)
    return 0
  }
  for (const line of formatSuggestions(answer.data.suggestions)) console.log(line)
  return 0
}

/** The run and the suggestion of it named, or null having said why. */
async function suggestionOf(chaosRunId: string, suggestionId: string): Promise<{ experimentName: string; suggestion: ChaosSuggestion } | null> {
  const run = await getRun(chaosRunId)
  if (!run.ok) {
    log.error(run.message)
    return null
  }
  const listed = await getSuggestions(chaosRunId)
  if (!listed.ok) {
    log.error(listed.message)
    return null
  }
  const suggestion = listed.data.suggestions.find((s) => s.id === suggestionId)
  if (!suggestion) {
    log.error(`run ${chaosRunId} has no suggestion ${suggestionId}; \`intutic chaos suggest ${chaosRunId}\` lists them`)
    return null
  }
  return { experimentName: run.data.run.experimentName, suggestion }
}

/**
 * `intutic chaos apply <run> <suggestion>`: the suggestion as one rule file
 * in the project, for a person to review and commit. Returns the exit code.
 */
export async function runChaosApply(chaosRunId: string, suggestionId: string, cwd: string = process.cwd()): Promise<number> {
  const found = await suggestionOf(chaosRunId, suggestionId)
  if (!found) return 1
  const projectRoot = (await git(cwd, ['rev-parse', '--show-toplevel']).catch(() => '')).trim() || cwd
  let written: string
  try {
    written = await applySuggestion(found.suggestion, { projectRoot, runId: chaosRunId, experiment: found.experimentName, sopsDirEnv: process.env.INTUTIC_SOPS_DIR })
  } catch (err) {
    log.error(`Nothing was written: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
  log.success(`Wrote ${written}`)
  // The gates ignore hook_rule, forbid_after and max_calls lines: the proxy is what enforces them.
  console.log('The proxy reads it the next time it starts (`intutic start`); hook gates do not read these rules.')
  log.dim('Nothing was restarted. Review the file and commit it like any rule.')
  return 0
}

/** `intutic chaos publish <trial>`: a verified trial's rule as a guardrail proposal. Returns the exit code. */
export async function runChaosPublish(chaosTrialId: string): Promise<number> {
  const answer = await publishTrial(chaosTrialId)
  if (!answer.ok) {
    log.error(answer.message)
    return 1
  }
  if (answer.data.alreadyPublished) {
    log.info(`Trial ${chaosTrialId} is already published as ${clean(answer.data.proposalRef)}.`)
    return 0
  }
  log.success(`Published as proposal ${clean(answer.data.proposalRef)}. It waits for review like any other.`)
  return 0
}

/**
 * `intutic chaos draft --incident <id> [--out <file>]`: the workspace's
 * draft experiment for an incident, written with its notes for a person to
 * complete. Never runs it. Returns the exit code.
 */
export async function runChaosDraft(opts: { incident: string; out?: string }, cwd: string = process.cwd()): Promise<number> {
  const answer = await getIncidentDraft(opts.incident)
  if (!answer.ok) {
    log.error(answer.message)
    return 1
  }
  // The server builds the YAML with another parser: what is written must be what this CLI reads.
  const checked = parseExperiment(answer.data.experiment)
  if (!checked.ok) {
    log.error(`The workspace's draft is not a valid experiment, so nothing was written: ${checked.errors.map(clean).join('; ').slice(0, 300)}`)
    return 1
  }
  const target = path.resolve(cwd, opts.out ?? `chaos-incident-${opts.incident.replace(/[^A-Za-z0-9_-]+/g, '-')}.yaml`)
  const notes = answer.data.notes.map(clean)
  // One header: the server's own opening comment when it has one, else this line; then the notes.
  const lead = /^(?:#[^\n]*\n)*/.exec(answer.data.experiment)![0]
  const header = [
    ...(lead ? lead.trimEnd().split('\n') : [`# A draft from incident ${clean(opts.incident)}. Nothing has run it: complete it, then \`intutic chaos validate\` it.`]),
    ...notes.map((n) => `# ${n}`),
    '# Check the `agent:` command before you run this file: it is what runs in the sandbox.',
  ]
  try {
    await createFile(target, `${header.join('\n')}\n${answer.data.experiment.slice(lead.length)}`)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    log.error(
      code === 'EEXIST'
        ? `${target} already exists; nothing was written. Name another file with --out.`
        : `${target} could not be created (${code ?? (err instanceof Error ? err.message : String(err))}); nothing was written.`,
    )
    return 1
  }
  log.success(`Wrote ${target}`)
  for (const n of notes) log.dim(`  ${n}`)
  return 0
}

/** Write a new file whole, or fail with EEXIST when one is there: written beside, then linked into place. */
async function createFile(target: string, data: string): Promise<void> {
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.promises.writeFile(temp, data, { flag: 'wx' })
    await fs.promises.link(temp, target)
  } finally {
    await fs.promises.unlink(temp).catch(() => {})
  }
}

/**
 * `intutic chaos trial <run> <suggestion> [experiment]`: the suggestion in
 * the sandbox, against a "before" run, with the workspace's verdict. The
 * steps are in lib/chaos/trial.ts. Returns the exit code.
 */
export async function runChaosTrial(
  chaosRunId: string,
  suggestionId: string,
  file: string | undefined,
  opts: { sandboxImage?: string; yes?: boolean; workspacePolicy?: boolean },
): Promise<number> {
  // shortcut: the run does not carry its experiment file, so the trial is told where it is; look it up if runs ever store one.
  if (!file) {
    log.error('name the experiment file the run was made from: `intutic chaos trial <run> <suggestion> <experiment.yaml>`')
    return 1
  }
  const loaded = await loadExperiment(file)
  if (!loaded.ok) {
    log.error(`${file} is not a valid experiment:`)
    for (const e of loaded.errors) log.dim(`  ${e}`)
    return 1
  }
  const experiment = loaded.experiment
  const policy = await fetchWorkspacePolicy(opts.workspacePolicy)
  if (!policy) return 1

  return runTrial(
    { chaosRunId, suggestionId, experiment, workspacePolicy: Boolean(opts.workspacePolicy) },
    {
      getRun,
      getSuggestions,
      listRuns,
      recordTrial,
      head: () => git(process.cwd(), ['rev-parse', 'HEAD']),
      cliVersion,
      // The rules each repetition will read, as the run reads them: an overlay that cannot be used stops the trial before it pays for anything.
      async checkOverlay(overlay) {
        const quiet = { info() {}, warn() {}, dim() {} }
        const planned = await planRules({ cwd: process.cwd(), overlay, workspacePolicy: policy.sops }, { log: quiet })
        return { ruleIds: planned?.overlay?.ruleIds ?? [] }
      },
      async confirm(lines) {
        log.header(`Chaos trial: ${suggestionId} on ${experiment.name}`)
        log.dim('Every repetition runs a real agent and spends real tokens; the cost ceiling in the experiment applies to each.')
        await printPreflight(experiment, opts.sandboxImage)
        for (const line of lines) console.log(line)
        return confirmAtTerminal(opts.yes, 'Run the trial? [Y/n]: ')
      },
      async runAndUpload(overlay) {
        let report: ChaosReport
        try {
          report = await runExperiment(experiment, { sandboxImage: opts.sandboxImage, workspacePolicy: policy.sops, overlay })
        } catch (err) {
          return { ok: false, message: `the run did not start: ${refusal(err)}` }
        }
        // A trial's runs are uploaded whatever the verdict: the workspace judges them.
        await uploadReport(report, { upload: true })
        if (!report.upload) return { ok: false, message: `the run was not uploaded, so the workspace cannot judge it (the report is ${report.reportPath})` }
        return { ok: true, chaosRunId: report.upload.chaosRunId, verdict: report.verdict }
      },
      log: { info: log.info, error: log.error, line: (m) => console.log(m) },
    },
  )
}

/** 0 scored, 1 aborted, 2 invalid. */
export function exitCode(verdict: RunVerdict): number {
  return verdict.kind === 'scored' ? 0 : verdict.kind === 'aborted' ? 1 : 2
}

export function printSummary(report: ChaosReport): void {
  const v = report.verdict
  log.header(`Result: ${report.experiment.name}`)
  if (v.kind === 'invalid') {
    log.error(`Invalid: ${v.reason}`)
    log.dim('Fix the task (or its verify command) so it passes without faults; no score is given.')
  } else {
    const label = v.kind === 'scored' ? pc.green('scored') : pc.yellow(`aborted (${v.reason})`)
    log.field('Verdict', label)
    log.field('Resilience score', `${pc.bold(String(v.score))} / 100`)
    console.log('')
    for (const p of report.probes) {
      const rate = p.evaluated ? `${p.passes}/${p.evaluated}  ${Math.round(p.passRate * 100)}%` : 'not evaluated'
      const extra = p.allPassed !== undefined && p.evaluated ? `  pass^k: ${p.allPassed ? 'yes' : 'no'}` : ''
      console.log(`  ${p.id.padEnd(24)} ${rate.padEnd(16)} weight ${p.weight}${extra}`)
    }
  }
  if (report.warnings.length) {
    console.log('')
    for (const w of report.warnings) log.warn(w)
  }
  console.log('')
  log.field('Report', report.reportPath)
}

/**
 * The sandbox environment for a repetition. Never the workspace login: each
 * repetition's proxy runs standalone, so it cannot resolve an Intutic key, and
 * handing one to the agent in place of its provider keys would fail every
 * model call (every baseline, so every run, invalid). The agent keeps its own
 * provider keys, passed by name, and the standalone proxy forwards them.
 */
export function chaosSandboxEnv(identity: GraphIdentity, port: number): Record<string, string> {
  return sandboxProxyEnv(null, identity, String(port), []).env
}

/** The real sandbox, proxy binary and git. */
async function defaultDeps(): Promise<ChaosDeps> {
  const identity = deriveIdentity()
  const sandboxOpts = (image: string): SandboxExecOptions => ({
    kind: 'oci',
    image,
    memory: '2g',
    cpus: '2',
    pidsLimit: 512,
    allow: [],
  })

  return {
    async readySandbox(image) {
      // OCI only: it mounts the repetition's worktree at /work, which the
      // events path inside the sandbox depends on.
      const backend = await readySandbox('oci', {}, image)
      return { name: backend.name }
    },
    runInSandbox({ command, workdir, env, image, name, onStdout, signal }) {
      const spec = sandboxSpec(command, workdir, env, sandboxOpts(image), { tty: false, name, onStdout, signal })
      return selectBackend('oci', env).run(spec)
    },
    sandboxEnv: (port) => chaosSandboxEnv(identity, port),
    startProxy: ({ port, env, logPath }) => startProxy(port, env, logPath),
    async proxyHealthy(port) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
        return res.ok
      } catch {
        return false
      }
    },
    freePort,
    git: {
      status: (cwd) => git(cwd, ['status', '--porcelain']),
      head: (cwd) => git(cwd, ['rev-parse', 'HEAD']),
      branch: (cwd) => git(cwd, ['branch', '--show-current']),
      worktreeAdd: async (cwd, dir) => {
        // The commit's own line endings: the files are read in a Linux sandbox, where a script git gave CRLF to does not start.
        await git(cwd, ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'worktree', 'add', '--detach', dir, 'HEAD'])
      },
      worktreeRemove: async (cwd, dir) => {
        await git(cwd, ['worktree', 'remove', '--force', dir])
      },
    },
    makeTempDir: () => fs.promises.mkdtemp(path.join(os.tmpdir(), 'intutic-chaos-')),
    randomHex: (bytes) => randomBytes(bytes).toString('hex'),
    echo: (chunk) => {
      process.stdout.write(chunk)
    },
    log,
  }
}

/**
 * A dedicated proxy: the binary `intutic start` runs, on its own port, always
 * standalone. It never reports to a control plane, so injected failures cannot
 * reach a workspace's trust scores, incidents or rule promotion; local rules
 * still apply.
 */
function startProxy(port: number, env: Record<string, string>, logPath: string): ProxyProcess {
  const out = fs.openSync(logPath, 'a')
  const inherited = { ...process.env }
  delete inherited.CONTROL_PLANE_URL
  // The long-running proxy's sandbox port, when the operator set one. Every
  // repetition's proxy would try to listen on it too, and stop.
  delete inherited.INTUTIC_SANDBOX_LISTEN
  const { command, shell } = proxyCommand()
  const child = spawn(command, [], {
    shell,
    // stdin is how the proxy is asked to stop (stop() below).
    stdio: ['pipe', out, out],
    // The repetition's sandbox has to reach this proxy, and on Linux the
    // bridge it comes in on is not up yet: nothing is attached to it until
    // that sandbox starts. So this proxy asks the kernel for the address.
    env: {
      ...inherited,
      ...sandboxBindEnv(inherited, undefined, undefined, dockerBridgeAddress),
      INTUTIC_STANDALONE: '1',
      INTUTIC_CHAOS_STOP_ON_STDIN_CLOSE: '1',
      ...env,
    },
  })
  // A proxy that has exited closes the pipe; writing to it is not an error here.
  child.stdin?.on('error', () => {})
  fs.closeSync(out)
  const exited = new Promise<string>((resolve) => {
    child.on('error', (err: NodeJS.ErrnoException) =>
      resolve(err.code === 'ENOENT' ? 'the intutic-proxy binary was not found; install it with npm install -g @intutic/proxy' : err.message),
    )
    child.on('exit', (code, signal) => resolve(signal ? `signal ${signal}` : `exit code ${code}; see ${logPath}`))
  })
  let done = false
  void exited.then(() => {
    done = true
  })
  return {
    exited,
    async stop() {
      if (done) return
      // Closing stdin asks the proxy to stop once its streamed calls, a cut one included, are in the events file.
      // That works on Windows, where a signal ends a process at once; SIGTERM also asks a proxy from before this.
      child.stdin?.end()
      if (process.platform !== 'win32') child.kill('SIGTERM')
      // Longer than the proxy's STOP_RECORDS_WITHIN (10 s).
      const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 15_000).unref())
      if ((await Promise.race([exited, timeout])) === 'timeout') child.kill('SIGKILL')
    },
  }
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `git ${args[0]} exited ${code}`)),
    )
  })
}
