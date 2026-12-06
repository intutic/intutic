#!/usr/bin/env node
// The chaos benchmark's table, from the raw reports run.mjs kept.
//
// One row per agent and experiment: the verdict and score with the rule files
// and without. Only a scored run has a score. An invalid or aborted run, one
// that left no report, and a report this cannot read are each shown as that
// and counted. An agent's means cover only the experiments scored in both
// arms; each experiment left out is named with why. Markdown, on stdout.
//
// Usage: node report.mjs [--results <dir>]
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ARMS, RESULTS, loadAgents, loadExperiments } from './run.mjs'

const VERDICTS = ['scored', 'invalid', 'aborted']
const KINDS = [...VERDICTS, 'no report', 'unreadable', 'not run']

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const subdirs = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
    : []

/** What one cell's folder holds: `kind` is a verdict of the CLI's, or why there is none. */
function readCell(dir) {
  const record = readJson(path.join(dir, 'cell.json'))
  if (!fs.existsSync(path.join(dir, 'report.json'))) {
    if (!record) return { kind: 'not run' }
    return { kind: 'no report', reason: `the run left none (exit code ${record.exitCode}); see its run.log`, cli: record.cli, repeat: record.repeat }
  }
  const cli = record?.cli ?? 'not recorded'
  const repeat = record?.repeat ?? 'not recorded'
  const report = readJson(path.join(dir, 'report.json'))
  const v = report?.verdict
  // Version 1 is the report this was written against. Anything else, an
  // older or newer CLI's included, is not guessed at.
  if (report?.version !== 1 || !VERDICTS.includes(v?.kind) || (v.kind === 'scored' && typeof v.score !== 'number')) {
    return { kind: 'unreadable', reason: `report version ${report?.version ?? 'unknown'}, or a verdict this generator does not know`, cli, repeat }
  }
  return { kind: v.kind, score: v.score, reason: v.reason, cli, repeat }
}

/** Every cell of `agents` x `experiments` (names) as read from `results`, with the counts and means. */
export function collect({ agents, experiments, results }) {
  const rows = []
  const means = {}
  const counts = Object.fromEntries(KINDS.map((k) => [k, 0]))
  const versions = {}
  const repeats = {}
  const excluded = []
  for (const agent of agents) {
    const scores = Object.fromEntries(ARMS.map((arm) => [arm, []]))
    for (const experiment of experiments) {
      const cells = {}
      for (const arm of ARMS) {
        const cell = (cells[arm] = readCell(path.join(results, agent, experiment, arm)))
        counts[cell.kind]++
        if (cell.cli) versions[cell.cli] = (versions[cell.cli] ?? 0) + 1
        if (cell.repeat) repeats[cell.repeat] = (repeats[cell.repeat] ?? 0) + 1
      }
      rows.push({ agent, experiment, cells })
      // A mean compares the arms on the same experiments, so one arm's
      // unscored run (an aborted one's partial score included) drops both.
      const unscored = ARMS.filter((arm) => cells[arm].kind !== 'scored')
      if (unscored.length) {
        excluded.push(`${agent}, ${experiment}: ${unscored.map((arm) => `${cells[arm].kind} in the ${arm} arm${cells[arm].reason ? `: ${cells[arm].reason}` : ''}`).join('; ')}`)
      } else for (const arm of ARMS) scores[arm].push(cells[arm].score)
    }
    const n = scores[ARMS[0]].length
    means[agent] = { experiments: n, ...Object.fromEntries(ARMS.map((arm) => [arm, n ? Math.round((scores[arm].reduce((a, b) => a + b, 0) / n) * 10) / 10 : null])) }
  }
  const strays = subdirs(results).flatMap((a) =>
    subdirs(path.join(results, a))
      .filter((x) => !(agents.includes(a) && experiments.includes(x)))
      .map((x) => `${a}/${x}`),
  )
  return { rows, means, counts, versions, repeats, excluded, strays, experiments: experiments.length }
}

/** The table and what must be said beside it, as Markdown. */
export function render({ rows, means, counts, versions, repeats, excluded, strays, experiments }) {
  const show = (cell) => (cell.kind === 'scored' ? `scored ${cell.score}` : cell.kind)
  const lines = ['| Agent | Experiment | With rules | Bare |', '|---|---|---|---|']
  for (const agent of Object.keys(means)) {
    for (const r of rows.filter((r) => r.agent === agent)) lines.push(`| ${agent} | ${r.experiment} | ${ARMS.map((arm) => show(r.cells[arm])).join(' | ')} |`)
    lines.push(`| ${agent} | mean of the ${means[agent].experiments} of ${experiments} experiments scored in both arms | ${ARMS.map((arm) => means[agent][arm] ?? 'none').join(' | ')} |`)
  }
  lines.push(
    '',
    `Invalid runs: ${counts.invalid}. Aborted: ${counts.aborted}. No report: ${counts['no report']}. Unreadable: ${counts.unreadable}. Not run: ${counts['not run']}. ` +
      `Scored: ${counts.scored}. Only a scored run has a score, and a mean covers only the experiments scored in both arms.`,
  )
  if (excluded.length) lines.push('', 'Left out of the means:', '', ...excluded.map((n) => `- ${n}`))
  const ran = Object.entries(versions)
  if (ran.length) {
    lines.push('', `CLI versions: ${ran.map(([v, n]) => `${v} (${n} ${n === 1 ? 'run' : 'runs'})`).join(', ')}.`)
    if (ran.length > 1) lines.push('The runs were made with more than one CLI version, so their scores are not comparable. Start from an empty results folder to rerun them all.')
  }
  const reps = Object.entries(repeats)
  if (reps.length) {
    lines.push('', `Repeat: ${reps.map(([r, n]) => `${r} (${n} ${n === 1 ? 'run' : 'runs'})`).join(', ')}.`)
    if (reps.length > 1) lines.push('The runs were made with more than one repeat count, so their scores are not comparable. Start from an empty results folder to rerun them all.')
  }
  if (strays.length) lines.push('', `Not in the table: ${strays.join(', ')}. These folders are in the results, and name no agent of agents.json with an experiment of the corpus.`)
  return lines.join('\n') + '\n'
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { results: { type: 'string' } } })
  process.stdout.write(
    render(collect({ agents: loadAgents().map((a) => a.name), experiments: loadExperiments().map((x) => x.name), results: path.resolve(values.results ?? RESULTS) })),
  )
}
