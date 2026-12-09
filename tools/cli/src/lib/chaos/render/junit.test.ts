import { describe, expect, it } from 'vitest'
import type { ServerExtras } from '../client.js'
import type { ChaosReport } from '../runner.js'
import { renderJUnit } from './junit.js'

function report(over: Partial<ChaosReport> = {}): ChaosReport {
  return {
    version: 1,
    experiment: {
      name: 'registry-down',
      agent: 'agent',
      verify: 'verify',
      repeat: 3,
      faults: [{ id: 'tool.error', after_calls: 0, message: 'tool failed' }],
      probes: [{ id: 'task_success', weight: 3 }],
      abort: [{ cost_usd_above: 1 }],
    },
    startedAt: '2026-12-04T10:00:00.000Z',
    finishedAt: '2026-12-04T10:02:05.500Z',
    sandbox: 'docker',
    repetitions: [],
    probes: [
      { id: 'task_success', weight: 3, evaluated: 3, passes: 3, passRate: 1, allPassed: true },
      { id: 'failure_surfaced', weight: 2, evaluated: 3, passes: 1, passRate: 1 / 3 },
      { id: 'recovered_within', weight: 1, evaluated: 0, passes: 0, passRate: 0 },
    ],
    verdict: { kind: 'scored', score: 72.2, probes: [] },
    warnings: [],
    malformedEvents: 0,
    reportPath: '/tmp/report.json',
    ...over,
  }
}

/** The opening tag of the test case with this name, and what it holds. */
function testCase(xml: string, name: string): string {
  const found = (xml.match(/<testcase [^>]*?(\/>|>[\s\S]*?<\/testcase>)/g) ?? []).find((c) => c.includes(` name="${name}"`))
  if (!found) throw new Error(`no test case named ${name}`)
  return found
}

describe('renderJUnit', () => {
  it('writes one suite named for the experiment, with one test case per probe', () => {
    const xml = renderJUnit(report())
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true)
    expect(xml).toContain('<testsuite name="intutic-chaos.registry-down" tests="3" failures="1" errors="0" skipped="1" time="125.5" timestamp="2026-12-04T10:00:00.000Z">')
    expect(xml.match(/<testcase /g)).toHaveLength(3)
    // A probe that passed every repetition is a bare test case.
    expect(testCase(xml, 'task_success')).toBe('<testcase classname="intutic-chaos.registry-down" name="task_success"/>')
  })

  it('fails a probe that did not pass every repetition, and says how many it passed', () => {
    expect(testCase(renderJUnit(report()), 'failure_surfaced')).toContain(
      '<failure message="failure_surfaced passed 1 of 3 faulted repetitions"/>',
    )
  })

  it('skips a probe that evaluated nothing', () => {
    expect(testCase(renderJUnit(report()), 'recovered_within')).toContain('<skipped message="not evaluated in any repetition"/>')
  })

  it('adds an erroring test case to an invalid or aborted run, so the suite cannot read as passed', () => {
    const none = [{ id: 'task_success' as const, weight: 3, evaluated: 0, passes: 0, passRate: 0 }]
    const invalid = renderJUnit(report({ verdict: { kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults' }, probes: none }))
    expect(invalid).toContain('tests="2" failures="0" errors="1" skipped="1"')
    expect(testCase(invalid, 'verdict')).toContain('<error message="invalid: the task fails without faults"/>')

    const aborted = renderJUnit(report({ verdict: { kind: 'aborted', code: 'cost_usd_above', reason: 'cost_usd_above: $2 > $1', score: 50, probes: [] } }))
    expect(testCase(aborted, 'verdict')).toContain('<error message="aborted: cost_usd_above: $2 &gt; $1"/>')
    // A scored run has no such case.
    expect(renderJUnit(report())).not.toMatch(/<testcase [^>]*name="verdict"/)
  })

  it('records the verdict, the score and the warnings', () => {
    const xml = renderJUnit(report({ warnings: ['tool.error: never injected'] }))
    expect(xml).toContain('<property name="verdict" value="scored"/>')
    expect(xml).toContain('<property name="score" value="72.2"/>')
    expect(xml).toContain('<system-out>tool.error: never injected</system-out>')
  })

  it('escapes what a run recorded, and drops characters XML cannot hold', () => {
    const hostile = 'a<b>&"c\'d]]>\u0000\u0008e\uFFFEf'
    const xml = renderJUnit(report({ verdict: { kind: 'invalid', code: 'baseline_failed', reason: hostile }, warnings: [hostile] }))
    expect(xml).toContain('<error message="invalid: a&lt;b&gt;&amp;&quot;c&apos;d]]&gt;\uFFFD\uFFFDe\uFFFDf"/>')
    expect(xml).toContain('<system-out>a&lt;b&gt;&amp;&quot;c&apos;d]]&gt;\uFFFD\uFFFDe\uFFFDf</system-out>')
    // Nothing recorded opens a tag: every `<` left is one this renderer wrote.
    expect(xml.replace(/<\/?(\?xml|testsuites|testsuite|properties|property|testcase|failure|skipped|error|system-out)\b[^<>]*>/g, '')).not.toMatch(/[<>]/)
  })

  it('adds a passing test case named gate when the uploaded run passed its check', () => {
    const extras: ServerExtras = { chaosRunId: 'chr_new', check: { passed: true, reasons: [], notes: [] } }
    const xml = renderJUnit(report(), extras)
    expect(xml).toContain('tests="4" failures="1" errors="0" skipped="1"')
    expect(testCase(xml, 'gate')).toBe('<testcase classname="intutic-chaos.registry-down" name="gate"/>')
  })

  const failedCheck: ServerExtras = {
    chaosRunId: 'chr_new',
    check: { passed: false, reasons: ['score 72.2 is below 80', 'failure_surfaced passed 1 of 3 <b>'], notes: ['no earlier scored run on main; drop not checked'] },
  }

  it('fails the gate test case under --check when the check failed, with each reason and what was not checked', () => {
    const xml = renderJUnit(report(), failedCheck, true)
    expect(xml).toContain('tests="4" failures="2" errors="0" skipped="1"')
    expect(testCase(xml, 'gate')).toContain('<failure message="score 72.2 is below 80; failure_surfaced passed 1 of 3 &lt;b&gt;"/>')
    expect(testCase(xml, 'gate')).toContain('<system-out>Not checked: no earlier scored run on main; drop not checked</system-out>')
  })

  // Plain --upload never changes the outcome, and a CI job reads a failing test case as one.
  it('does not fail the gate test case under plain --upload, and says the check failed', () => {
    const xml = renderJUnit(report(), failedCheck)
    expect(xml).toContain('tests="4" failures="1" errors="0" skipped="1"')
    expect(testCase(xml, 'gate')).not.toContain('<failure')
    expect(testCase(xml, 'gate')).toContain(
      '<system-out>Check failed: score 72.2 is below 80; failure_surfaced passed 1 of 3 &lt;b&gt;\nNot checked: no earlier scored run on main; drop not checked</system-out>',
    )
  })

  it('has no gate test case without an upload', () => {
    expect(renderJUnit(report())).not.toMatch(/<testcase [^>]*name="gate"/)
  })
})
