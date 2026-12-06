/**
 * A chaos report as a Markdown summary, for a pull request comment or a CI
 * job summary: the verdict, the score, the probes and the warnings. After an
 * upload, also the workspace's check and its comparison with the previous
 * run, as the workspace answered them.
 *
 * Pure: the report in, the text out.
 *
 * @module
 */

import type { ChaosComparison } from '@intutic/shared-types'
import type { ServerExtras } from '../client.js'
import type { ChaosReport } from '../runner.js'

/** A difference as the workspace gave it, with its sign. */
const signed = (n: number, digits?: number): string => `${n > 0 ? '+' : ''}${digits === undefined ? n : n.toFixed(digits)}`

/**
 * A comparison as rows of text: the score, the cost, then each probe, with
 * run `a`, run `b` and the difference. Every figure is the workspace's;
 * nothing is worked out here.
 */
export function comparisonRows(c: ChaosComparison): Array<{ label: string; a: string; b: string; diff: string }> {
  const score = (n: number | null): string => (n === null ? 'none' : String(n))
  const passes = (p: { passed: number; evaluated: number } | null): string => (p ? `${p.passed} of ${p.evaluated}` : 'not in this run')
  return [
    { label: 'Score', a: score(c.score.a), b: score(c.score.b), diff: c.score.diff === null ? 'not scored' : signed(c.score.diff) },
    { label: 'Cost (USD)', a: c.costUsd.a.toFixed(4), b: c.costUsd.b.toFixed(4), diff: signed(c.costUsd.diff, 4) },
    ...c.probes.map((p) => ({
      label: p.id,
      a: passes(p.a),
      b: passes(p.b),
      diff: `${p.diff === null ? '' : signed(p.diff)}${p.withinNoise ? ' (within noise)' : ''}`.trim(),
    })),
  ]
}

/**
 * One recorded string as inline text. A reason or a warning can hold whatever
 * an agent or a tool produced, so it is kept on one line and nothing in it is
 * left for Markdown or HTML to read as syntax: no table cell, link, image,
 * code span or tag of its own. A page that shows Markdown also links a bare
 * address or an issue number and notifies a mentioned user, whatever is
 * escaped: a zero-width space after `@` and `#`, inside `://` and after `www`
 * stops all three.
 */
function md(text: string): string {
  const zw = String.fromCharCode(0x200b)
  return text
    .replace(/\s+/g, ' ')
    .replace(/[@#]/g, (mark) => `${mark}${zw}`)
    .replace(/:\/\//g, `:${zw}//`)
    .replace(/\bwww\./gi, (www) => `${www.slice(0, 3)}${zw}.`)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_{}[\]()#+!|~]/g, '\\$&')
}

export function renderMarkdown(report: ChaosReport, extras?: ServerExtras): string {
  const v = report.verdict
  const lines = [`## Chaos run: ${md(report.experiment.name)}`, '']
  if (v.kind === 'invalid') {
    lines.push(`**Verdict:** invalid: ${md(v.reason)}. No score is given.`, '')
  } else {
    const verdict = v.kind === 'scored' ? 'scored' : `aborted (${md(v.reason)})`
    lines.push(`**Verdict:** ${verdict}. **Resilience score:** ${v.score} / 100`, '', '| Probe | Passed | Weight |', '| --- | --- | --- |')
    for (const p of report.probes) {
      lines.push(`| ${md(p.id)} | ${p.evaluated ? `${p.passes} of ${p.evaluated}` : 'not evaluated'} | ${p.weight} |`)
    }
    lines.push('')
  }
  if (report.warnings.length) lines.push('**Warnings**', '', ...report.warnings.map((w) => `- ${md(w)}`), '')
  if (extras) {
    const { check, comparison } = extras
    lines.push(`**Check:** ${check.passed ? 'passed' : 'failed'} (run ${md(extras.chaosRunId)})`, '')
    if (check.reasons.length) lines.push(...check.reasons.map((r) => `- ${md(r)}`), '')
    if (check.notes.length) lines.push('Not checked:', '', ...check.notes.map((n) => `- ${md(n)}`), '')
    if (comparison) {
      lines.push(`**Compared with the previous run** (${md(comparison.a.chaosRunId)})`, '', '| | Previous run | This run | Difference |', '| --- | --- | --- | --- |')
      for (const row of comparisonRows(comparison)) lines.push(`| ${md(row.label)} | ${md(row.a)} | ${md(row.b)} |${row.diff ? ` ${md(row.diff)} ` : ' '}|`)
      lines.push('')
    }
  }
  const baseline = report.repetitions.filter((r) => r.baseline).length
  const faulted = report.repetitions.length - baseline
  lines.push(`${baseline} baseline and ${faulted} faulted repetition${faulted === 1 ? '' : 's'}, in ${md(report.sandbox)}.`, '')
  return lines.join('\n')
}
