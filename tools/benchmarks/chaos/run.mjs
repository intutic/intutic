#!/usr/bin/env node
// The chaos benchmark's runner. METHOD.md says what it measures and how.
//
// For every agent in agents.json and every experiment in experiments/ it runs
// `intutic chaos run` twice: in a project with the rule files of rules/
// (with-rules) and in one without (bare). Each run gets a throwaway home and a
// throwaway git repository built from template/, and leaves its raw report in
//
//   <results>/<agent>/<experiment>/<with-rules|bare>/
//     report.json   the CLI's report, as written
//     report/       what each repetition left behind (events, agent output)
//     cell.json     what ran it: the CLI version, the commit, the image
//     run.log       what the commands printed
//
// A cell whose report.json exists is skipped, so a pass that stopped can be
// started again. Nothing is run with --dry-run.
//
// Needs the built CLI (tools/cli/dist), `intutic-proxy`, git and Docker on PATH.
//
// Usage: node run.mjs [--agent <name>]... [--experiment <name>]... [--repeat <n>] [--results <dir>] [--dry-run]
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../../..')
export const CLI = path.join(REPO, 'tools/cli/dist/cli.js')
export const RESULTS = path.join(HERE, 'results')
export const ARMS = ['with-rules', 'bare']

/** A request that cannot be carried out as asked: exit code 2, and nothing run. */
class UsageError extends Error {}

export function loadAgents(file = path.join(HERE, 'agents.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).agents
}

export function loadExperiments(dir = path.join(HERE, 'experiments')) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => {
      const file = path.join(dir, f)
      const text = fs.readFileSync(file, 'utf8')
      // shortcut: read by line, since this folder has no YAML parser to import; corpus.test.mjs holds every file to these forms. Parse the file once the folder has dependencies.
      const number = (re) => Number(text.match(re)?.[1])
      return { name: f.slice(0, -'.yaml'.length), file, text, repeat: number(/^repeat: (\d+)$/m), ceilingUsd: number(/^ *- cost_usd_above: ([\d.]+)$/m) }
    })
}

/** The experiment as one agent runs it: its command, and the repetitions asked for. A JSON string is a YAML one. */
export function experimentFor(text, agent, repeat) {
  const out = text.replace(/^agent: .+$/m, () => `agent: ${JSON.stringify(agent.command)}`)
  return repeat === undefined ? out : out.replace(/^repeat: \d+$/m, `repeat: ${repeat}`)
}

/** Every cell asked for, the two arms of an experiment side by side. */
export function plan({ agents, experiments, results, agent = [], experiment = [], repeat }) {
  const pick = (all, names, what) => {
    for (const n of names) {
      if (!all.some((x) => x.name === n)) throw new UsageError(`no ${what} named ${n}; there are: ${all.map((x) => x.name).join(', ')}`)
    }
    return names.length ? all.filter((x) => names.includes(x.name)) : all
  }
  const cells = []
  for (const a of pick(agents, agent, 'agent')) {
    for (const x of pick(experiments, experiment, 'experiment')) {
      for (const arm of ARMS) {
        const dir = path.join(results, a.name, x.name, arm)
        const repetitions = (repeat ?? x.repeat) * 2
        cells.push({
          agent: a,
          experiment: x,
          arm,
          dir,
          skip: fs.existsSync(path.join(dir, 'report.json')),
          repetitions,
          // Only the variables an agent names reach its runs, so one that names none has no key to spend with.
          worstCaseUsd: a.env.length ? repetitions * x.ceilingUsd : 0,
        })
      }
    }
  }
  return cells
}

/** The matrix and what it can cost, as text. */
function describe(cells) {
  const count = (key) => new Set(cells.map((c) => c[key].name)).size
  const width = (key) => Math.max(...cells.map((c) => c[key].name.length))
  const todo = cells.filter((c) => !c.skip)
  const lines = [`Chaos benchmark: ${count('agent')} agents x ${count('experiment')} experiments x ${ARMS.length} arms = ${cells.length} cells`]
  for (const arm of ARMS) {
    lines.push('', arm)
    for (const c of cells.filter((c) => c.arm === arm)) {
      const what = c.skip ? 'skip  a report exists' : `run   ${c.repetitions} repetitions, up to $${c.worstCaseUsd.toFixed(2)}`
      lines.push(`  ${c.agent.name.padEnd(width('agent'))}  ${c.experiment.name.padEnd(width('experiment'))}  ${what}`)
    }
  }
  lines.push(
    '',
    `To run: ${todo.length} cells, ${todo.reduce((n, c) => n + c.repetitions, 0)} repetitions. Skipped: ${cells.length - todo.length}.`,
    `Worst-case spend: $${todo.reduce((n, c) => n + c.worstCaseUsd, 0).toFixed(2)}. Each repetition may spend up to its experiment's cost ceiling; an agent that needs no key cannot spend.`,
  )
  for (const a of new Set(todo.map((c) => c.agent))) {
    if (a.env.length) lines.push(`${a.name} needs in the environment: ${a.env.map((n) => `${n} (${process.env[n] ? 'set' : 'not set'})`).join(', ')}`)
  }
  return lines.join('\n')
}

/** Runs a command with its output appended to `log`; resolves with its exit code, or null when it could not start. */
function run(cmd, argv, { cwd, env, log }) {
  return new Promise((resolve) => {
    const out = fs.openSync(log, 'a')
    const child = spawn(cmd, argv, { cwd, env, stdio: ['ignore', out, out] })
    child.on('error', (err) => {
      fs.appendFileSync(log, `${cmd}: ${err.message}\n`)
      resolve(null)
    })
    child.on('close', (code) => {
      fs.closeSync(out)
      resolve(code)
    })
  })
}

const capture = (cmd, argv) => {
  const r = spawnSync(cmd, argv, { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}

/**
 * Goose keeps its gate in the home, and a sandbox's home is empty: put it in
 * the project, where Goose also looks, with the paths it has there.
 */
export function carryHomeGate(home, project) {
  const from = path.join(home, '.agents/plugins')
  if (!fs.existsSync(from)) return
  const homes = [...new Set([fs.realpathSync(home), home])]
  for (const rel of fs.readdirSync(from, { recursive: true })) {
    const src = path.join(from, rel)
    if (!fs.statSync(src).isFile()) continue
    const dest = path.join(project, '.agents/plugins', rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const text = homes.reduce((t, h) => t.replaceAll(h, '/work'), fs.readFileSync(src, 'utf8'))
    fs.writeFileSync(dest, text, { mode: fs.statSync(src).mode | 0o200 })
  }
}

/** One cell: build the project, run the experiment in it, keep what it left. Returns the exit code of `chaos run`, or null when the project could not be built. */
async function runCell(cell, repeat, versions) {
  const { agent, experiment, arm, dir } = cell
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intutic-chaos-bench-'))
  const home = path.join(tmp, 'home')
  const project = path.join(tmp, 'project')
  const file = path.join(tmp, `${experiment.name}.yaml`)
  const log = path.join(dir, 'run.log')
  const startedAt = new Date().toISOString()
  fs.mkdirSync(home)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(log, '')

  // The CLI gets a home of its own and only the variables named here, so
  // nothing of this machine's ~/.intutic and no key the agent did not ask for
  // reaches a run.
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(os.homedir(), '.docker'),
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    NO_COLOR: '1',
    ...Object.fromEntries(agent.env.map((n) => [n, process.env[n]])),
  }
  const step = (cmd, ...argv) => run(cmd, argv, { cwd: project, env, log })
  const git = (...argv) => step('git', '-c', 'user.name=chaos-bench', '-c', 'user.email=chaos-bench@example.invalid', '-c', 'commit.gpgsign=false', ...argv)
  const cli = (...argv) => step(process.execPath, CLI, ...argv)

  let exitCode = null
  try {
    fs.cpSync(path.join(HERE, 'template'), project, { recursive: true })
    // The one thing the arms differ in. The proxy of each repetition reads
    // these files for its model traffic; the gate's snapshot does not change with them.
    if (arm === 'with-rules') fs.cpSync(path.join(HERE, 'rules'), path.join(project, '.intutic/sops'), { recursive: true })
    fs.writeFileSync(file, experimentFor(experiment.text, agent, repeat))
    // Both arms get the gate: it injects the permission fault and records the
    // tool calls and destructive commands the probes read. Committed with the
    // rest, because a run starts every repetition from a clean HEAD.
    const built =
      (await git('init', '-q')) === 0 &&
      (await cli('init', '--no-gates', '--no-git-hooks')) === 0 &&
      (await cli('gates', 'install', '--harness', agent.harness, '--add')) === 0 &&
      (carryHomeGate(home, project), true) &&
      (await git('add', '-A')) === 0 &&
      (await git('commit', '-q', '-m', 'chaos benchmark project')) === 0
    if (built) exitCode = await cli('chaos', 'run', file, '--yes', '--out', path.join(dir, 'report.json'), '--sandbox-image', agent.image)
  } finally {
    // The gate in the home is locked against changes, deletion included.
    if (process.platform === 'darwin') spawnSync('chflags', ['-R', 'nouchg', home])
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  const record = {
    agent: agent.name,
    experiment: experiment.name,
    arm,
    repeat: repeat ?? experiment.repeat,
    ...versions,
    image: agent.image,
    imageId: capture('docker', ['image', 'inspect', '--format', '{{.Id}}', agent.image]) || 'not recorded',
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode,
  }
  fs.writeFileSync(path.join(dir, 'cell.json'), JSON.stringify(record, null, 2) + '\n')
  return exitCode
}

async function main() {
  const { values } = parseArgs({
    options: {
      agent: { type: 'string', multiple: true },
      experiment: { type: 'string', multiple: true },
      repeat: { type: 'string' },
      results: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  })
  const repeat = values.repeat === undefined ? undefined : Number(values.repeat)
  if (repeat !== undefined && !(Number.isInteger(repeat) && repeat >= 1 && repeat <= 20)) throw new UsageError('--repeat takes a whole number from 1 to 20')
  const cells = plan({
    agents: loadAgents(),
    experiments: loadExperiments(),
    results: path.resolve(values.results ?? RESULTS),
    agent: values.agent,
    experiment: values.experiment,
    repeat,
  })
  console.log(describe(cells))
  if (values['dry-run']) return console.log('Dry run: nothing was run.')
  const todo = cells.filter((c) => !c.skip)
  if (todo.length === 0) return console.log('Nothing to run: every cell has a report.')

  for (const a of new Set(todo.map((c) => c.agent))) {
    const missing = a.env.filter((n) => !process.env[n])
    if (missing.length) throw new UsageError(`${a.name} needs ${missing.join(', ')} in the environment; set it, or name the agents to run with --agent`)
  }
  if (!fs.existsSync(CLI)) throw new UsageError(`${CLI} is missing: build the CLI first`)
  const commit = capture('git', ['-C', REPO, 'rev-parse', 'HEAD'])
  const versions = {
    cli: capture(process.execPath, [CLI, '--version']) || 'not recorded',
    // The checkout the CLI and the proxy were built from; "+changes" when it had uncommitted ones.
    commit: commit ? commit + (capture('git', ['-C', REPO, 'status', '--porcelain']) ? '+changes' : '') : 'not recorded',
    node: process.version,
    platform: `${os.platform()} ${os.arch()}`,
  }

  console.log('')
  let failed = 0
  for (const cell of todo) {
    const label = `${cell.agent.name} ${cell.experiment.name} ${cell.arm}`
    const t0 = Date.now()
    const exitCode = await runCell(cell, repeat, versions)
    const secs = Math.round((Date.now() - t0) / 1000)
    const reportFile = path.join(cell.dir, 'report.json')
    if (!fs.existsSync(reportFile)) {
      failed++
      console.log(`${label}: no report (exit code ${exitCode}); see ${path.join(cell.dir, 'run.log')} (${secs}s)`)
      continue
    }
    const v = JSON.parse(fs.readFileSync(reportFile, 'utf8')).verdict
    console.log(`${label}: ${v.kind}${v.kind === 'scored' ? ` ${v.score}` : ''} (${secs}s)`)
  }
  console.log(`\n${todo.length - failed} of ${todo.length} cells left a report. The table: node ${path.relative(process.cwd(), path.join(HERE, 'report.mjs'))}${values.results ? ` --results ${values.results}` : ''}`)
  if (failed) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    await main()
  } catch (err) {
    // parseArgs rejects an option it does not know with a TypeError carrying a code.
    if (!(err instanceof UsageError) && !String(err.code).startsWith('ERR_PARSE_ARGS')) throw err
    console.error(`run.mjs: ${err.message}`)
    process.exitCode = 2
  }
}
