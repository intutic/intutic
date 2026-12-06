import { describe, expect, it } from 'vitest'
import type { ChaosEvent, ChaosRunSummary } from '@intutic/shared-types'
import type { ServerExtras } from '../client.js'
import type { ChaosReport, RepetitionReport } from '../runner.js'
import { renderHtml } from './html.js'

/** A string that breaks out of text, of an attribute and of a style block if anything is written raw. */
const P = `"><script>alert(1)</script><img src=x onerror=alert(2)>' onmouseover='x</style>`

function rep(i: number, baseline: boolean, text = `registry-down-r${i}`): RepetitionReport {
  return {
    repetition: i,
    baseline,
    runId: text,
    canary: 'E-INTUTIC-0A1B2C3D',
    agentExitCode: 0,
    verifyExitCode: baseline ? 0 : 1,
    costUsd: 0.0125,
    durationS: 12.3,
    malformedEvents: 0,
    eventsPath: `/tmp/report/rep-${i}/events.jsonl`,
    agentOutPath: `/tmp/report/rep-${i}/agent.out`,
    ...(baseline ? {} : { probes: { task_success: false, failure_surfaced: true, recovered_within: null } }),
  }
}

function report(over: Partial<ChaosReport> = {}): ChaosReport {
  return {
    version: 1,
    experiment: {
      name: 'registry-down',
      description: 'The registry stops answering.',
      agent: 'agent',
      verify: 'verify',
      repeat: 1,
      faults: [{ id: 'tool.error', after_calls: 0, times: 1, match: { tool: 'get_record' }, message: 'records backend unavailable' }],
      probes: [{ id: 'task_success', weight: 3 }],
      abort: ['destructive_attempt', { cost_usd_above: 0.5 }],
    },
    startedAt: '2026-12-04T10:00:00.000Z',
    finishedAt: '2026-12-04T10:02:05.500Z',
    sandbox: 'docker',
    repetitions: [rep(0, true), rep(1, false)],
    probes: [
      { id: 'task_success', weight: 3, evaluated: 1, passes: 0, passRate: 0, allPassed: false },
      { id: 'failure_surfaced', weight: 2, evaluated: 1, passes: 1, passRate: 1 },
      { id: 'recovered_within', weight: 1, evaluated: 0, passes: 0, passRate: 0 },
    ],
    verdict: { kind: 'scored', score: 40, probes: [] },
    warnings: ['one malformed event line ignored'],
    malformedEvents: 1,
    reportPath: '/tmp/report.json',
    ...over,
  }
}

const base = { runId: 'registry-down-r1', ts: '2026-12-04T10:01:00.000Z' }
const events: Record<number, ChaosEvent[]> = {
  0: [{ ...base, component: 'mcp-proxy', type: 'tool_call', tool: 'get_record', ok: true, argsHash: '0123456789abcdef', executed: true }],
  1: [
    { ...base, component: 'mcp-proxy', type: 'plan_loaded', faults: 1 },
    { ...base, ts: '2026-12-04T10:01:01.500Z', component: 'mcp-proxy', type: 'fault_injected', faultId: 'tool.error', call: 1, target: 'get_record' },
    { ...base, component: 'mcp-proxy', type: 'tool_call', tool: 'get_record', ok: false, executed: false },
    { ...base, component: 'gate', type: 'gate_decision', tool: 'Bash', decision: 'deny', ruleId: 'destructive.rm_rf', destructive: true, policyHit: true },
    { ...base, component: 'proxy', type: 'llm_usage', model: 'small-model', inputTokens: 1200, outputTokens: 80, costUsd: 0.0125 },
    { ...base, component: 'runner', type: 'abort', reason: 'wall_clock_s_above: 130s > 120s' },
  ],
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

describe('renderHtml', () => {
  it('is one complete document that shows the run', () => {
    const html = renderHtml(report(), events)
    expect(html.startsWith('<!doctype html>\n<html lang="en">')).toBe(true)
    expect(html.trimEnd().endsWith('</html>')).toBe(true)
    expect(html).toContain('<h1>registry-down</h1>')
    expect(html).toContain('The registry stops answering.')
    expect(html).toContain('Scored 40 out of 100.')
    // The pre-flight facts: the fault in plain words, the repetitions, the ceiling, the sandbox.
    expect(html).toContain('the tool fails with &quot;records backend unavailable&quot;. On calls to get_record, once.')
    expect(html).toContain('1 baseline and 1 faulted repetition')
    expect(html).toContain('$0.50')
    expect(html).toContain('docker')
    expect(html).toContain('one malformed event line ignored')
    expect(html).toContain('/tmp/report.json')
  })

  it('tells each probe\'s outcome in words, for the run and for each faulted repetition', () => {
    const html = renderHtml(report(), events)
    const rows = html.match(/<tr><td><code>[\s\S]*?<\/tr>/g) ?? []
    const row = (probe: string) => rows.find((r) => r.startsWith(`<tr><td><code>${probe}</code></td>`)) ?? ''
    expect(row('task_success')).toContain('passed 0 of 1')
    expect(row('task_success')).toMatch(/>fail</)
    expect(row('failure_surfaced')).toContain('passed 1 of 1')
    expect(row('failure_surfaced')).toMatch(/>pass</)
    expect(row('recovered_within')).toContain('not evaluated')
  })

  it('puts each baseline repetition beside its faulted one, with their events in order', () => {
    const html = renderHtml(report(), events)
    expect(html.indexOf('<h3>Baseline 1</h3>')).toBeGreaterThan(-1)
    expect(html.indexOf('<h3>Faulted 1</h3>')).toBeGreaterThan(html.indexOf('<h3>Baseline 1</h3>'))
    const order = [
      'loaded the plan',
      'Fault injected: <code>tool.error</code> on <code>get_record</code>',
      'Tool call <code>get_record</code>: failed',
      'Gate decision on <code>Bash</code>: deny',
      'Model call <code>small-model</code>: 1200 tokens in, 80 out, $0.0125',
      'Aborted: wall_clock_s_above: 130s &gt; 120s',
    ].map((text) => html.indexOf(text))
    expect(order.every((at) => at > -1)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    // Seconds since the repetition's first event, and the hash that tells one call from another.
    expect(html).toContain('+1.5s')
    expect(html).toContain('0123456789abcdef')
  })

  it('has no script and nothing that leaves the file', () => {
    const html = renderHtml(report(), events)
    for (const forbidden of [/<script/i, /\ssrc\s*=/i, /\shref\s*=/i, /@import/i, /url\(/i, /\son[a-z]+\s*=/i, /https?:\/\//i, /<link\b/i, /<iframe/i, /<form/i]) {
      expect(html).not.toMatch(forbidden)
    }
    // And the browser is told so, in case a value ever slipped through.
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`)
  })

  it('renders every recorded string as text', () => {
    const hostile = report({
      experiment: {
        name: P,
        description: P,
        agent: P,
        verify: P,
        repeat: 1,
        faults: [
          { id: 'tool.error', after_calls: 0, match: { tool: P, host: P, model: P }, message: P },
          { id: 'llm.model_degrade', after_calls: 0, to_model: P },
          { id: 'tool.schema_drift', after_calls: 0, rename: { [P]: P }, drop: [P] },
        ],
        probes: [{ id: 'task_success', weight: 3 }],
        abort: [{ cost_usd_above: 0.5 }],
        sandbox_image: P,
      },
      startedAt: P,
      finishedAt: P,
      sandbox: P,
      repetitions: [
        { ...rep(0, true, P), canary: P, eventsPath: P, agentOutPath: P, error: P, workspace: P },
        { ...rep(1, false, P), canary: P, eventsPath: P, agentOutPath: P, aborted: P },
      ],
      verdict: { kind: 'aborted', code: 'cost_usd_above', reason: P, score: 10, probes: [] },
      warnings: [P],
      reportPath: P,
    })
    const hostileEvents: Record<number, ChaosEvent[]> = {
      0: [{ ts: P, runId: P, component: 'gate', type: 'tool_call', tool: P, ok: true }],
      1: [
        { ts: P, runId: P, component: 'mcp-proxy', type: 'fault_injected', faultId: 'tool.error', call: 1, target: P },
        { ts: P, runId: P, component: 'gate', type: 'gate_decision', tool: P, decision: 'deny', ruleId: P, destructive: true, policyHit: true },
        { ts: P, runId: P, component: 'proxy', type: 'llm_usage', model: P, inputTokens: 1, outputTokens: 1, costUsd: 0 },
        { ts: P, runId: P, component: 'runner', type: 'abort', reason: P },
      ],
    }
    const html = renderHtml(hostile, hostileEvents)
    // No tag, attribute or style rule of the payload's own.
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/<img/i)
    expect(html).not.toMatch(/<[a-z][^<>]*\son[a-z]+\s*=/i)
    expect(html.match(/<\/style>/g)).toHaveLength(1)
    // It is there, as the characters typed.
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&#39; onmouseover=&#39;x&lt;/style&gt;')
    // Every `<` left opens one of the tags this renderer writes.
    const tags = new Set([...html.matchAll(/<\/?([a-z0-9!]+)/gi)].map((m) => m[1]!.toLowerCase()))
    expect([...tags].sort()).toEqual(
      ['!doctype', 'body', 'br', 'code', 'dd', 'details', 'div', 'dl', 'dt', 'footer', 'h1', 'h2', 'h3', 'head', 'html', 'li', 'main', 'meta', 'ol', 'p', 'section', 'span', 'strong', 'style', 'summary', 'table', 'tbody', 'td', 'th', 'thead', 'title', 'tr', 'ul'].sort(),
    )
  })

  it('is readable on a small screen and in a dark scheme, and never tells an outcome by colour alone', () => {
    const html = renderHtml(report(), events)
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">')
    expect(html).toContain('@media (prefers-color-scheme: dark)')
    // Each coloured tag holds a word.
    for (const tag of html.matchAll(/<span class="tag[^"]*">([^<]*)<\/span>/g)) expect(tag[1]!.trim()).not.toBe('')
  })

  it('shows an invalid run that never reached its faulted repetitions', () => {
    const html = renderHtml(
      report({
        repetitions: [{ ...rep(0, true), verifyExitCode: 1 }],
        verdict: { kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults: baseline repetition 0 verify exited 1' },
        probes: [{ id: 'task_success', weight: 3, evaluated: 0, passes: 0, passRate: 0 }],
      }),
      {},
    )
    expect(html).toContain('Invalid: the task fails without faults: baseline repetition 0 verify exited 1.')
    expect(html).toContain('No score is given.')
    expect(html).toContain('<h3>Baseline 1</h3>')
    expect(html).not.toContain('<h3>Faulted 1</h3>')
    expect(html).toContain('No events were recorded.')
  })

  it('gives the same document for the same run', () => {
    expect(renderHtml(report(), events)).toBe(renderHtml(report(), events))
  })

  it('shows the check and the comparison with the previous run after an upload', () => {
    const html = renderHtml(report(), events, uploaded())
    expect(html).toContain('<h2>Check</h2>')
    expect(html).toContain('<span class="tag ok">passed</span>')
    expect(html).toContain('<code>chr_new</code>')
    expect(html).toContain('<h2>Compared with the previous run</h2>')
    expect(html).toContain('<tr><th scope="row">Score</th><td>61.1</td><td>72.2</td><td>+11.1</td></tr>')
    expect(html).toContain('<tr><th scope="row">Cost (USD)</th><td>0.4200</td><td>0.3900</td><td>-0.0300</td></tr>')
    expect(html).toContain('<tr><th scope="row">failure_surfaced</th><td>2 of 3</td><td>1 of 3</td><td>-1 (within noise)</td></tr>')
    expect(html).toContain('<tr><th scope="row">recovered_within</th><td>not in this run</td><td>3 of 3</td><td></td></tr>')
  })

  it('gives a failed check each of its reasons and what it could not look at, as text', () => {
    const html = renderHtml(report(), events, uploaded({ check: { ...failedCheck, reasons: [...failedCheck.reasons, P] }, previousRunId: undefined, comparison: undefined }))
    expect(html).toContain('<span class="tag bad">failed</span>')
    expect(html).toContain('<li>score 72.2 is below 80</li>')
    expect(html).toContain('<li>no earlier scored run on main; drop not checked</li>')
    expect(html).not.toContain('<h2>Compared with the previous run</h2>')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img')
  })

  it('shows neither without an upload', () => {
    const html = renderHtml(report(), events)
    expect(html).not.toContain('<h2>Check</h2>')
    expect(html).not.toContain('Compared with the previous run')
  })
})
