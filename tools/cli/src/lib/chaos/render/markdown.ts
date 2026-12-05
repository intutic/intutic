/**
 * A chaos report as a Markdown summary, for a pull request comment or a CI
 * job summary: the verdict, the score, the probes and the warnings.
 *
 * Pure: the report in, the text out.
 *
 * @module
 */

import type { ChaosReport } from '../runner.js'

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

export function renderMarkdown(report: ChaosReport): string {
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
  const baseline = report.repetitions.filter((r) => r.baseline).length
  const faulted = report.repetitions.length - baseline
  lines.push(`${baseline} baseline and ${faulted} faulted repetition${faulted === 1 ? '' : 's'}, in ${md(report.sandbox)}.`, '')
  return lines.join('\n')
}
