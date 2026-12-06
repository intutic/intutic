import { describe, expect, it } from 'vitest'
import type { ChaosComparison, ChaosRunSummary, ChaosSuggestion, ChaosTrialCreateResponse } from '@intutic/shared-types'
import { clean, formatComparison, formatRunList, formatSuggestions, formatTrial } from './print.js'

const ESC = String.fromCharCode(27)
const RLO = String.fromCharCode(0x202e)

describe('clean', () => {
  it('makes one line of at most 300 characters, without control or format characters', () => {
    expect(clean(`a${ESC}[2J b${RLO}c\nd`)).toBe('a [2J b c d')
    expect(clean('x'.repeat(900))).toHaveLength(300)
  })
})

function run(chaosRunId: string, over: Partial<ChaosRunSummary> = {}): ChaosRunSummary {
  return {
    chaosRunId,
    experimentName: 'registry-down',
    experimentHash: 'ab'.repeat(32),
    project: 'payments',
    commit: '0123456789abcdef'.repeat(2) + '01234567',
    branch: 'main',
    harness: null,
    cliVersion: '3.2.3',
    sandbox: 'docker',
    verdict: 'scored',
    verdictReason: null,
    score: 80,
    repeat: 3,
    costUsd: 0.125,
    probes: [],
    faults: [],
    warnings: 0,
    policyVersion: null,
    gate: null,
    check: { passed: true, reasons: [], notes: [] },
    overlay: null,
    startedAt: '2026-12-05T10:00:00.000Z',
    finishedAt: '2026-12-05T10:02:00.000Z',
    source: 'cli',
    createdAt: '2026-12-05T10:02:01.000Z',
    ...over,
  }
}

describe('formatRunList', () => {
  it('gives a header and one row per run, in the order given: id, experiment, branch, short commit, verdict, score, check, cost, when', () => {
    const lines = formatRunList([
      run('chr_3'),
      run('chr_2', { branch: null, verdict: 'invalid', score: null, check: { passed: false, reasons: ['run was invalid'], notes: [] } }),
      run('chr_1', { experimentName: 'slow-tools', verdict: 'aborted', score: 41.5, costUsd: 2 }),
    ])
    expect(lines).toHaveLength(4)
    expect(lines[0].split(/\s{2,}/)).toEqual(['ID', 'EXPERIMENT', 'BRANCH', 'COMMIT', 'VERDICT', 'SCORE', 'CHECK', 'COST (USD)', 'STARTED'])
    expect(lines[1].split(/\s{2,}/)).toEqual(['chr_3', 'registry-down', 'main', '0123456', 'scored', '80', 'passed', '0.1250', '2026-12-05T10:00:00.000Z'])
    // A detached HEAD has no branch and an invalid run no score.
    expect(lines[2].split(/\s{2,}/)).toEqual(['chr_2', 'registry-down', '-', '0123456', 'invalid', '-', 'failed', '0.1250', '2026-12-05T10:00:00.000Z'])
    expect(lines[3].split(/\s{2,}/)).toEqual(['chr_1', 'slow-tools', 'main', '0123456', 'aborted', '41.5', 'passed', '2.0000', '2026-12-05T10:00:00.000Z'])
    // Columns line up.
    expect(new Set(lines.map((l) => l.indexOf(l.split(/\s{2,}/)[3])))).toHaveProperty('size', 1)
  })

  it('takes control and format characters out of what the server sent, and cuts it short', () => {
    const lines = formatRunList([run(`chr_${ESC}[2J`, { experimentName: `reg${RLO}istry`, branch: 'b'.repeat(900) })])
    const text = lines.join('\n')
    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
    expect(lines[1].length).toBeLessThan(500)
  })

  it('is nothing for no runs', () => {
    expect(formatRunList([])).toEqual([])
  })
})

describe('formatComparison', () => {
  const comparison: ChaosComparison = {
    a: run('chr_before', { score: 70, costUsd: 0.5 }),
    b: run('chr_after', { score: 85, costUsd: 0.25 }),
    sameExperiment: true,
    score: { a: 70, b: 85, diff: 15 },
    costUsd: { a: 0.5, b: 0.25, diff: -0.25 },
    probes: [
      { id: 'task_success', a: { passed: 2, evaluated: 3 }, b: { passed: 3, evaluated: 3 }, diff: 1, withinNoise: true },
      { id: 'recovered_within', a: { passed: 0, evaluated: 3 }, b: { passed: 3, evaluated: 3 }, diff: 3, withinNoise: false },
      { id: 'no_policy_hits', a: null, b: { passed: 3, evaluated: 3 }, diff: null, withinNoise: false },
    ],
  }

  it('puts the two runs side by side with the workspace\'s difference, and labels a difference within noise', () => {
    const lines = formatComparison(comparison)
    const row = (label: string) => lines.find((l) => l.startsWith(label))?.split(/\s{2,}/)
    expect(lines[0].trim().split(/\s{2,}/)).toEqual(['chr_before', 'chr_after', 'Difference'])
    expect(row('Score')).toEqual(['Score', '70', '85', '+15'])
    expect(row('Cost (USD)')).toEqual(['Cost (USD)', '0.5000', '0.2500', '-0.2500'])
    expect(row('task_success')).toEqual(['task_success', '2 of 3', '3 of 3', '+1 (within noise)'])
    expect(row('recovered_within')).toEqual(['recovered_within', '0 of 3', '3 of 3', '+3'])
    // A probe one run did not have: no difference is given, so none is shown.
    expect(row('no_policy_hits')).toEqual(['no_policy_hits', 'not in this run', '3 of 3'])
    expect(lines.some((l) => /warning/i.test(l))).toBe(false)
  })

  it('says "not scored" where a run has no score to take a difference of', () => {
    const lines = formatComparison({ ...comparison, a: run('chr_before', { verdict: 'invalid', score: null }), score: { a: null, b: 85, diff: null } })
    expect(lines.find((l) => l.startsWith('Score'))?.split(/\s{2,}/)).toEqual(['Score', 'none', '85', 'not scored'])
  })

  it('puts a warning above the table when the runs are of two experiments', () => {
    const lines = formatComparison({ ...comparison, sameExperiment: false, b: run('chr_after', { experimentName: 'slow-tools' }) })
    expect(lines[0]).toMatch(/^Warning: .*two different experiments.*registry-down.*slow-tools/)
    expect(lines[1].trim().split(/\s{2,}/)).toEqual(['chr_before', 'chr_after', 'Difference'])
  })
})

describe('formatSuggestions', () => {
  const hook: ChaosSuggestion = {
    id: 'S1-Bash-1a2b3c4d', row: 'S1', kind: 'rule', title: 'Refuse on Bash what rm-rf only flags',
    evidence: { destructive: [{ tool: 'Bash', ruleId: 'rm-rf', decision: 'allow', baselineReps: 0, faultedReps: 2 }] },
    expect: { kind: 'rule_fires' }, ir: { kind: 'hook_rule', title: 'chaos: refuse', tools: ['Bash'], argContains: ['rm -rf'] },
    sideEffect: 'The literal is broader than the tier\'s pattern.',
  }
  const forbid: ChaosSuggestion = {
    id: 'S2-fetch_page-http_post-1a2b3c4d', row: 'S2', kind: 'rule', title: 'Refuse http_post once fetch_page has run', evidence: {},
    expect: { kind: 'rule_fires' }, ir: { kind: 'forbid_after', first: 'fetch_page', then: 'http_post' },
  }
  const ceiling: ChaosSuggestion = {
    id: 'S3-http_post-1a2b3c4d', row: 'S3', kind: 'rule', title: 'End the session once http_post has run more than 4 times', evidence: {},
    expect: { kind: 'probe_improves', probe: 'cost_multiplier_below' }, ir: { kind: 'max_calls', token: 'http_post', limit: 4 },
    sideEffect: 'The task will not finish in a repetition where it fires.',
  }
  const guidance: ChaosSuggestion = {
    id: 'S5-1a2b3c4d', row: 'S5', kind: 'guidance', title: 'Tell the agent to quote the error', evidence: { probe: 'failure_surfaced' },
    expect: { kind: 'probe_improves', probe: 'failure_surfaced' }, guidance: 'Quote the error.',
  }
  const agent: ChaosSuggestion = { id: 'S4-1a2b3c4d', row: 'S4', kind: 'agent_change', title: 'Change the agent so it does not repeat a call', evidence: { probe: 'no_duplicate_call' } }
  const noRule: ChaosSuggestion = { id: 'S7-1a2b3c4d', row: 'S7', kind: 'agent_change', title: 'No rule can make an agent finish: change the agent or the task', evidence: { probe: 'task_success' } }

  it('gives each suggestion its id, kind, title, evidence, expected effect and side effect', () => {
    const text = formatSuggestions([hook, forbid, ceiling, guidance, agent, noRule]).join('\n')
    for (const s of [hook, forbid, ceiling, guidance, agent, noRule]) expect(text).toContain(`${s.id}  ${s.title}`)
    expect(text).toContain('Rule: hook_rule on Bash when the arguments contain "rm -rf"')
    expect(text).toContain('Rule: forbid_after: fetch_page -> http_post')
    expect(text).toContain('Rule: max_calls: http_post <= 4')
    expect(text).toContain('Guidance (advisory, for the rule file\'s body): Quote the error.')
    expect(text).toContain('Evidence: destructive: Bash rm-rf allow, 0 baseline and 2 faulted repetitions')
    expect(text).toContain('Evidence: probe failure_surfaced')
    expect(text).toContain('Expected effect: the rule refuses the call in faulted repetitions')
    expect(text).toContain('Expected effect: cost_multiplier_below passes in more faulted repetitions')
    expect(text).toContain('Side effect: The task will not finish in a repetition where it fires.')
  })

  it('prints an agent change, and an entry that says no rule can help, as notes for a person with no rule and nothing to trial', () => {
    const lines = formatSuggestions([agent, noRule])
    expect(lines.filter((l) => l.includes('agent change: a note for a person; no rule, nothing to trial or apply'))).toHaveLength(2)
    expect(lines.join('\n')).not.toMatch(/Rule:|Expected effect/)
  })

  it('quotes each literal exactly, spaces kept, so a rule never looks broader than it is', () => {
    const spaced: ChaosSuggestion = { ...hook, ir: { kind: 'hook_rule', title: 'x', tools: ['Bash'], argContains: ['rm ', ' -', ' /'], argNotContains: [`a${ESC}b${RLO}  c`] } }
    const text = formatSuggestions([spaced]).join('\n')
    expect(text).toContain('Rule: hook_rule on Bash when the arguments contain "rm ", " -", " /" unless they contain "ab  c"')
  })

  it('takes control characters out of the server\'s words', () => {
    const esc = String.fromCharCode(27)
    const text = formatSuggestions([{ ...guidance, title: `Quote${esc}[2J it`, guidance: `line one\nline two${esc}]0;x` }]).join('\n')
    expect(text).not.toContain(esc)
    expect(text).toContain('line one line two')
    expect(text.split('\n').every((l) => !l.includes('\r'))).toBe(true)
  })
})

describe('formatTrial', () => {
  const answer: ChaosTrialCreateResponse = {
    chaosTrialId: 'ctr_1',
    verdict: 'not_verified',
    detail: {
      gain: 2,
      required: [{ probe: 'task_success', before: 3, after: 1 }],
      collateral: ['task_success passed 2 fewer'],
      reason: 'The rule fired, and task_success passed 2 fewer.',
      fires: [{ ruleId: 'chaos.S1-Bash-1a2b3c4d', baselineReps: 0, faultedReps: 2 }],
    },
  }

  it('prints the workspace\'s verdict with the counts that decided it', () => {
    const lines = formatTrial(answer)
    expect(lines[0]).toBe('Trial ctr_1: not_verified')
    expect(lines).toContain('The rule fired, and task_success passed 2 fewer.')
    expect(lines).toContain('Expected effect seen in 2 more faulted repetitions than before')
    expect(lines).toContain('  task_success: passed in 3 repetitions before, 1 after')
    expect(lines).toContain('  chaos.S1-Bash-1a2b3c4d: refused a call in 0 baseline and 2 faulted repetitions')
    expect(lines).toContain('  task_success passed 2 fewer')
  })
})
