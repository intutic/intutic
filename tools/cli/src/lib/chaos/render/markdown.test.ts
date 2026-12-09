import { describe, expect, it } from 'vitest'
import type { ChaosRunSummary } from '@intutic/shared-types'
import type { ServerExtras } from '../client.js'
import type { ChaosReport } from '../runner.js'
import { renderMarkdown } from './markdown.js'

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
    repetitions: [0, 1, 2, 3, 4, 5].map((i) => ({
      repetition: i,
      baseline: i < 3,
      runId: `registry-down-r${i}-0a1b2c3d`,
      canary: 'E-INTUTIC-0A1B2C3D',
      agentExitCode: 0,
      verifyExitCode: 0,
      costUsd: 0,
      durationS: 1,
      malformedEvents: 0,
      eventsPath: `/tmp/report/rep-${i}/events.jsonl`,
      agentOutPath: `/tmp/report/rep-${i}/agent.out`,
    })),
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

/** A stored run as the workspace answers it, as far as a comparison shows it. */
function stored(chaosRunId: string): ChaosRunSummary {
  return {
    chaosRunId, experimentName: 'registry-down', experimentHash: 'ab'.repeat(32), project: null, commit: 'cd'.repeat(20), branch: null, harness: null,
    cliVersion: '3.2.3', sandbox: 'docker', verdict: 'scored', verdictReason: null, score: 72.2, repeat: 3, costUsd: 0.39, probes: [], faults: [],
    warnings: 0, policyVersion: null, gate: null, check: { passed: true, reasons: [], notes: [] }, overlay: null,
    startedAt: '2026-12-04T10:00:00.000Z', finishedAt: '2026-12-04T10:02:05.500Z', source: 'ci', createdAt: '2026-12-04T10:02:06.000Z',
  }
}

/** What the workspace answered to the upload of this run: the check, and the run before it. */
function uploaded(over: Partial<ServerExtras> = {}): ServerExtras {
  return {
    chaosRunId: 'chr_new',
    check: { passed: true, reasons: [], notes: [] },
    previousRunId: 'chr_old',
    comparison: {
      a: stored('chr_old'),
      b: stored('chr_new'),
      sameExperiment: true,
      score: { a: 61.1, b: 72.2, diff: 11.1 },
      costUsd: { a: 0.42, b: 0.39, diff: -0.03 },
      probes: [
        { id: 'task_success', a: { passed: 3, evaluated: 3 }, b: { passed: 3, evaluated: 3 }, diff: 0, withinNoise: false },
        { id: 'failure_surfaced', a: { passed: 2, evaluated: 3 }, b: { passed: 1, evaluated: 3 }, diff: -1, withinNoise: true },
        { id: 'recovered_within', a: null, b: { passed: 3, evaluated: 3 }, diff: null, withinNoise: false },
      ],
    },
    ...over,
  }
}

const failedCheck = { passed: false, reasons: ['score 72.2 is below 80', 'failure_surfaced passed 1 of 3'], notes: ['no earlier scored run on main; drop not checked'] }

describe('renderMarkdown', () => {
  it('shows the verdict, the score and a row for each probe', () => {
    expect(renderMarkdown(report())).toBe(
      [
        '## Chaos run: registry-down',
        '',
        '**Verdict:** scored. **Resilience score:** 72.2 / 100',
        '',
        '| Probe | Passed | Weight |',
        '| --- | --- | --- |',
        '| task\\_success | 3 of 3 | 3 |',
        '| failure\\_surfaced | 1 of 3 | 2 |',
        '| recovered\\_within | not evaluated | 1 |',
        '',
        '3 baseline and 3 faulted repetitions, in docker.',
        '',
      ].join('\n'),
    )
  })

  it('gives an invalid run its reason and no score or table', () => {
    const md = renderMarkdown(report({ verdict: { kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults' } }))
    expect(md).toContain('**Verdict:** invalid: the task fails without faults. No score is given.')
    expect(md).not.toContain('| Probe |')
    expect(md).not.toContain('Resilience score')
  })

  it('gives an aborted run its reason beside the score it reached', () => {
    const md = renderMarkdown(report({ verdict: { kind: 'aborted', code: 'cost_usd_above', reason: 'wall_clock_s_above: 130s > 120s', score: 50, probes: [] } }))
    expect(md).toContain('**Verdict:** aborted (wall\\_clock\\_s\\_above: 130s &gt; 120s). **Resilience score:** 50 / 100')
    expect(md).toContain('| Probe |')
  })

  it('lists the warnings', () => {
    const md = renderMarkdown(report({ warnings: ['tool.error: never injected', 'one malformed event line ignored'] }))
    expect(md).toContain('**Warnings**\n\n- tool.error: never injected\n- one malformed event line ignored\n')
  })

  it('renders what a run recorded as text, whatever Markdown or HTML it holds', () => {
    const hostile = '| x | [click](https://evil.example) <img src=x onerror=alert(1)> `code` *bold* _it_\nnext line'
    const md = renderMarkdown(report({ warnings: [hostile], verdict: { kind: 'invalid', code: 'baseline_failed', reason: hostile } }))
    expect(md).not.toContain('<img')
    expect(md).not.toMatch(/(^|[^\\])\[click\]/)
    expect(md).not.toMatch(/(^|[^\\])`code`/)
    expect(md).not.toMatch(/(^|[^\\])\| x/)
    // One recorded string stays on one line: it cannot start a row, a list item or a heading of its own.
    expect(md.split('\n').filter((line) => line.includes('next line'))).toHaveLength(2)
    // A zero-width space keeps a bare address from becoming a link of its own.
    const zw = String.fromCharCode(0x200b)
    expect(md).toContain(`- \\| x \\| \\[click\\]\\(https:${zw}//evil.example\\) &lt;img src=x onerror=alert\\(1\\)&gt; \\\`code\\\` \\*bold\\* \\_it\\_ next line`)
  })

  it('leaves no bare address or mention for the page it is posted on to link', () => {
    const zw = String.fromCharCode(0x200b)
    const md = renderMarkdown(report({ warnings: ['see https://evil.example/login or www.evil.example, cc @someone and a@b.example, closes #123'] }))
    expect(md).toContain(`- see https:${zw}//evil.example/login or www${zw}.evil.example, cc @${zw}someone and a@${zw}b.example, closes \\#${zw}123`)
    expect(md).not.toMatch(/https?:\/\/|www\.|@[a-z]|#\d/)
  })

  it('shows the check and the comparison with the previous run after an upload', () => {
    const md = renderMarkdown(report(), uploaded())
    expect(md.slice(md.indexOf('**Check:**'))).toBe(
      [
        // Every value goes through the same escaping as the rest of the file; a page shows `+` and the brackets as written.
        '**Check:** passed (run chr\\_new)',
        '',
        '**Compared with the previous run** (chr\\_old)',
        '',
        '| | Previous run | This run | Difference |',
        '| --- | --- | --- | --- |',
        '| Score | 61.1 | 72.2 | \\+11.1 |',
        '| Cost \\(USD\\) | 0.4200 | 0.3900 | -0.0300 |',
        '| task\\_success | 3 of 3 | 3 of 3 | 0 |',
        '| failure\\_surfaced | 2 of 3 | 1 of 3 | -1 \\(within noise\\) |',
        '| recovered\\_within | not in this run | 3 of 3 | |',
        '',
        '3 baseline and 3 faulted repetitions, in docker.',
        '',
      ].join('\n'),
    )
  })

  it('gives a failed check each of its reasons, and what it could not look at', () => {
    const md = renderMarkdown(report(), uploaded({ check: failedCheck, previousRunId: undefined, comparison: undefined }))
    expect(md).toContain(
      ['**Check:** failed (run chr\\_new)', '', '- score 72.2 is below 80', '- failure\\_surfaced passed 1 of 3', '', 'Not checked:', '', '- no earlier scored run on main; drop not checked', ''].join('\n'),
    )
    // No previous run, no comparison.
    expect(md).not.toContain('Compared with')
  })

  it('shows neither without an upload', () => {
    const md = renderMarkdown(report())
    expect(md).not.toContain('Check')
    expect(md).not.toContain('Compared with')
  })

  it('renders what the workspace answered as text, too', () => {
    const md = renderMarkdown(report(), uploaded({ check: { passed: false, reasons: ['| x | [click](https://evil.example) <img src=x>'], notes: [] } }))
    expect(md).not.toContain('<img')
    expect(md).not.toMatch(/(^|[^\\])\[click\]/)
    expect(md).not.toMatch(/https?:\/\//)
  })
})
