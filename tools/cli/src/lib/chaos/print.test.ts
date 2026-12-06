import { describe, expect, it } from 'vitest'
import type { ChaosComparison, ChaosRunSummary } from '@intutic/shared-types'
import { formatComparison, formatRunList } from './print.js'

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
