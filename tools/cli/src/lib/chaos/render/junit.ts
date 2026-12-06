/**
 * A chaos report as JUnit XML, for a CI system's test view: one test suite
 * per run, one test case per probe.
 *
 * - A probe that did not pass every evaluated repetition is a failure.
 * - A probe that evaluated nothing is skipped, not passed.
 * - An invalid or aborted run gets one more case, `verdict`, that is an
 *   error: without it a run that measured nothing would show as all green.
 * - An uploaded run gets one more case, `gate`: the workspace's check. A
 *   failed check fails it only under `--check` (`enforce`); plain `--upload`
 *   never changes a CI job's outcome, so there it is said in the case's output.
 *
 * Pure: the report in, the document out.
 *
 * @module
 */

import type { ServerExtras } from '../client.js'
import type { ChaosReport } from '../runner.js'

/**
 * Text or an attribute value. A reason or a warning can hold whatever an
 * agent or a tool produced: the five XML characters are escaped, and what
 * XML 1.0 cannot hold at all is replaced.
 */
function xml(text: string): string {
  return text
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function renderJUnit(report: ChaosReport, extras?: ServerExtras, enforce = false): string {
  const suite = xml(`intutic-chaos.${report.experiment.name}`)
  const v = report.verdict
  const failed = report.probes.filter((p) => p.evaluated > 0 && p.passes < p.evaluated)
  const skipped = report.probes.filter((p) => p.evaluated === 0)
  const errors = v.kind === 'scored' ? 0 : 1
  const check = extras?.check
  const checkFails = Boolean(check && !check.passed && enforce)
  const seconds = (Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 1000

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites>',
    `  <testsuite name="${suite}" tests="${report.probes.length + errors + (check ? 1 : 0)}" failures="${failed.length + (checkFails ? 1 : 0)}" errors="${errors}" ` +
      `skipped="${skipped.length}" time="${Number.isFinite(seconds) ? seconds : 0}" timestamp="${xml(report.startedAt)}">`,
    '    <properties>',
    `      <property name="verdict" value="${v.kind}"/>`,
    ...(v.kind === 'invalid' ? [] : [`      <property name="score" value="${v.score}"/>`]),
    `      <property name="sandbox" value="${xml(report.sandbox)}"/>`,
    '    </properties>',
  ]
  for (const p of report.probes) {
    const open = `    <testcase classname="${suite}" name="${p.id}"`
    if (p.evaluated === 0) lines.push(`${open}>`, '      <skipped message="not evaluated in any repetition"/>', '    </testcase>')
    else if (p.passes < p.evaluated) {
      lines.push(`${open}>`, `      <failure message="${p.id} passed ${p.passes} of ${p.evaluated} faulted repetitions"/>`, '    </testcase>')
    } else lines.push(`${open}/>`)
  }
  if (v.kind !== 'scored') {
    lines.push(`    <testcase classname="${suite}" name="verdict">`, `      <error message="${v.kind}: ${xml(v.reason)}"/>`, '    </testcase>')
  }
  if (check) {
    const out = [
      ...(check.passed || checkFails ? [] : [`Check failed: ${check.reasons.join('; ')}`]),
      ...(check.notes.length ? [`Not checked: ${check.notes.join('; ')}`] : []),
    ]
    const inside = [
      ...(checkFails ? [`      <failure message="${xml(check.reasons.join('; '))}"/>`] : []),
      ...(out.length ? [`      <system-out>${xml(out.join('\n'))}</system-out>`] : []),
    ]
    const open = `    <testcase classname="${suite}" name="gate"`
    lines.push(...(inside.length ? [`${open}>`, ...inside, '    </testcase>'] : [`${open}/>`]))
  }
  if (report.warnings.length) lines.push(`    <system-out>${xml(report.warnings.join('\n'))}</system-out>`)
  lines.push('  </testsuite>', '</testsuites>', '')
  return lines.join('\n')
}
