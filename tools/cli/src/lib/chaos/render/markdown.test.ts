import { describe, expect, it } from 'vitest'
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
    const md = renderMarkdown(report({ verdict: { kind: 'invalid', reason: 'the task fails without faults' } }))
    expect(md).toContain('**Verdict:** invalid: the task fails without faults. No score is given.')
    expect(md).not.toContain('| Probe |')
    expect(md).not.toContain('Resilience score')
  })

  it('gives an aborted run its reason beside the score it reached', () => {
    const md = renderMarkdown(report({ verdict: { kind: 'aborted', reason: 'wall_clock_s_above: 130s > 120s', score: 50, probes: [] } }))
    expect(md).toContain('**Verdict:** aborted (wall\\_clock\\_s\\_above: 130s &gt; 120s). **Resilience score:** 50 / 100')
    expect(md).toContain('| Probe |')
  })

  it('lists the warnings', () => {
    const md = renderMarkdown(report({ warnings: ['tool.error: never injected', 'one malformed event line ignored'] }))
    expect(md).toContain('**Warnings**\n\n- tool.error: never injected\n- one malformed event line ignored\n')
  })

  it('renders what a run recorded as text, whatever Markdown or HTML it holds', () => {
    const hostile = '| x | [click](https://evil.example) <img src=x onerror=alert(1)> `code` *bold* _it_\nnext line'
    const md = renderMarkdown(report({ warnings: [hostile], verdict: { kind: 'invalid', reason: hostile } }))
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
})
