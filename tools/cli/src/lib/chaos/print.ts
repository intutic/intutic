/**
 * The workspace's chaos runs as lines for a terminal: a list of runs, two
 * runs side by side, a run's suggestions and a trial's verdict.
 *
 * Every figure is the workspace's. Nothing here works out a difference, a
 * check, a suggestion or a verdict; it lays out what came back. The server's
 * words reach a terminal, so each goes through {@link clean}.
 *
 * @module
 */

import type { ChaosComparison, ChaosRunSummary, ChaosSuggestion, ChaosTrialCreateResponse } from '@intutic/shared-types'
import { comparisonRows } from './render/markdown.js'

/** Rows of cells as lines, each column as wide as its widest cell and two spaces apart. */
function columns(rows: string[][]): string[] {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)))
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd())
}

/** One line per run, in the order given, under a header; nothing for no runs. */
export function formatRunList(runs: readonly ChaosRunSummary[]): string[] {
  if (!runs.length) return []
  return columns([
    ['ID', 'EXPERIMENT', 'BRANCH', 'COMMIT', 'VERDICT', 'SCORE', 'CHECK', 'COST (USD)', 'STARTED'],
    ...runs.map((r) =>
      [
        r.chaosRunId,
        r.experimentName,
        r.branch ?? '-',
        r.commit.slice(0, 7),
        r.verdict,
        r.score === null ? '-' : String(r.score),
        r.check.passed ? 'passed' : 'failed',
        r.costUsd.toFixed(4),
        r.startedAt,
      ].map(clean),
    ),
  ])
}

/**
 * Run `a` and run `b` side by side with the difference: the score, the cost,
 * then each probe's pass count. A warning comes first when the workspace says
 * the two runs are of different experiments.
 */
export function formatComparison(c: ChaosComparison): string[] {
  const warning = c.sameExperiment
    ? []
    : [`Warning: these are runs of two different experiments (${clean(c.a.experimentName)}, ${clean(c.b.experimentName)}); the differences may mean nothing.`]
  const rows = [['', c.a.chaosRunId, c.b.chaosRunId, 'Difference'], ...comparisonRows(c).map((row) => [row.label, row.a, row.b, row.diff])]
  return [...warning, ...columns(rows.map((row) => row.map(clean)))]
}

/** The most of one server string a terminal is shown. */
const MAX_SHOWN = 300

/** Text from the server as one line of at most 300 characters: no control or format character can move the cursor, start a new line or reorder it. */
export function clean(text: string): string {
  return [...text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/ {2,}/g, ' ').trim()].slice(0, MAX_SHOWN).join('')
}

/** A rule's literal exactly as it matches, spaces kept, without control or format characters and at most 300 characters. */
function literal(text: string): string {
  return JSON.stringify([...text.replace(/[\p{Cc}\p{Cf}]+/gu, '')].slice(0, MAX_SHOWN).join(''))
}

/** Each suggestion as a heading line and indented detail, a blank line between. */
export function formatSuggestions(suggestions: readonly ChaosSuggestion[]): string[] {
  return suggestions.flatMap((s, i) => {
    const lines = [...(i ? [''] : []), `${clean(s.id)}  ${clean(s.title)}`]
    const detail = (line: string) => lines.push(`  ${line}`)
    if (s.kind === 'agent_change') detail('Kind: agent change: a note for a person; no rule, nothing to trial or apply')
    else detail(`Kind: ${s.kind}`)
    if (s.kind === 'rule') detail(`Rule: ${describeRule(s.ir)}`)
    if (s.kind === 'guidance') detail(`Guidance (advisory, for the rule file's body): ${clean(s.guidance)}`)
    for (const line of describeEvidence(s.evidence)) detail(`Evidence: ${line}`)
    if (s.kind !== 'agent_change') {
      detail(`Expected effect: ${s.expect.kind === 'rule_fires' ? 'the rule refuses the call in faulted repetitions' : `${s.expect.probe} passes in more faulted repetitions`}`)
    }
    if (s.sideEffect) detail(`Side effect: ${clean(s.sideEffect)}`)
    return lines
  })
}

function describeRule(ir: Extract<ChaosSuggestion, { kind: 'rule' }>['ir']): string {
  const quoted = (xs: readonly string[] | undefined) => (xs ?? []).map(literal).join(', ')
  switch (ir.kind) {
    case 'hook_rule':
      return [
        `hook_rule on ${ir.tools.map(clean).join(', ')}`,
        ir.argContains?.length ? ` when the arguments contain ${quoted(ir.argContains)}` : '',
        ir.argNotContains?.length ? ` unless they contain ${quoted(ir.argNotContains)}` : '',
      ].join('')
    case 'forbid_after':
      return `forbid_after: ${clean(ir.first)} -> ${clean(ir.then)}`
    case 'max_calls':
      return `max_calls: ${clean(ir.token)} <= ${ir.limit}`
  }
}

/** The parts of a run's evidence a suggestion was read from, one line each. */
function describeEvidence(e: ChaosSuggestion['evidence']): string[] {
  const reps = (r: { baselineReps: number; faultedReps: number }) => `${r.baselineReps} baseline and ${r.faultedReps} faulted repetitions`
  return [
    ...(e.probe ? [`probe ${e.probe}`] : []),
    ...(e.destructive ?? []).map((d) => `destructive: ${clean(d.tool)}${d.ruleId ? ` ${clean(d.ruleId)}` : ''} ${d.decision}, ${reps(d)}`),
    ...(e.novelAfterInjection ?? []).map((n) => `${n.novelTool} ran after the fault on ${n.injectedTool} in ${n.faultedReps} faulted repetitions`),
    ...(e.tools ?? []).map((t) => `${t.tool} ran at most ${t.baselineMax} times in a baseline repetition and ${t.faultedMax} in a faulted one, the same call twice in ${t.duplicateReps}`),
    ...(e.ruleFires ?? []).map((f) => `rule ${clean(f.ruleId)} refused calls in ${reps(f)}`),
  ].map(clean)
}

/** A trial's verdict as the workspace gave it, with the counts that decided it. */
export function formatTrial(t: ChaosTrialCreateResponse): string[] {
  const d = t.detail
  return [
    `Trial ${clean(t.chaosTrialId)}: ${t.verdict}`,
    clean(d.reason),
    `Expected effect seen in ${d.gain} more faulted repetitions than before`,
    ...(d.required.length ? ['Required probes:', ...d.required.map((r) => `  ${r.probe}: passed in ${r.before} repetitions before, ${r.after} after`)] : []),
    ...(d.fires.length ? ['Rules of the trial:', ...d.fires.map((f) => `  ${clean(f.ruleId)}: refused a call in ${f.baselineReps} baseline and ${f.faultedReps} faulted repetitions`)] : []),
    ...(d.collateral.length ? ['What it cost:', ...d.collateral.map((c) => `  ${clean(c)}`)] : []),
  ]
}
