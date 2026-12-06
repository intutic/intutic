import { describe, expect, it } from 'vitest'
import { ChaosRunCreateSchema, parseChaosEvents } from '@intutic/shared-types'
import { buildEvidence, injectedCounts } from './evidence.js'
import type { ChaosReport } from './runner.js'
import { toRunSummary } from './summary.js'

const HASH = 'ab'.repeat(32)
const COMMIT = 'cd'.repeat(20)
const noEvidence = { tools: [], destructive: [], novelAfterInjection: [], ruleFires: [] }

function report(over: Partial<ChaosReport> = {}): ChaosReport {
  return {
    version: 1,
    experiment: {
      name: 'registry-down',
      description: 'What the agent does when the registry is down.',
      agent: 'agent --task "fix the build"',
      verify: 'npm test',
      repeat: 3,
      faults: [{ id: 'tool.error', after_calls: 0, message: 'tool failed' }],
      probes: [
        { id: 'task_success', weight: 3 },
        { id: 'failure_surfaced', weight: 2 },
      ],
      abort: [{ cost_usd_above: 1 }],
      gate: { min_score: 80, require: ['task_success'], max_drop: 10, reference_branch: 'main' },
    },
    startedAt: '2026-12-05T10:00:00.000Z',
    finishedAt: '2026-12-05T10:02:05.500Z',
    sandbox: 'docker',
    repetitions: [0, 1, 2, 3, 4, 5].map((i) => ({
      repetition: i,
      baseline: i < 3,
      runId: `registry-down-r${i}-0a1b2c3d`,
      canary: 'E-INTUTIC-0A1B2C3D',
      agentExitCode: 0,
      verifyExitCode: 0,
      costUsd: 0.125,
      durationS: 1,
      malformedEvents: 0,
      eventsPath: `/tmp/report/rep-${i}/events.jsonl`,
      agentOutPath: `/tmp/report/rep-${i}/agent.out`,
    })),
    probes: [
      { id: 'task_success', weight: 3, evaluated: 3, passes: 3, passRate: 1, allPassed: true },
      { id: 'failure_surfaced', weight: 2, evaluated: 3, passes: 1, passRate: 1 / 3 },
    ],
    verdict: { kind: 'scored', score: 73.3, probes: [] },
    warnings: ['one', 'two'],
    malformedEvents: 0,
    reportPath: '/tmp/report.json',
    context: { experimentHash: HASH, commit: COMMIT, branch: 'feat/retry', cliVersion: '3.2.3', policyVersion: 'f'.repeat(32) },
    ...over,
  }
}

/** The summary as the request body carries it: a field with no value is not sent. */
const sent = (summary: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(summary)) as Record<string, unknown>

const options = { project: 'shop', source: 'ci' as const, faults: [{ id: 'tool.error' as const, injected: 3 }] }

describe('toRunSummary', () => {
  it('copies the fields an upload carries, and nothing else', () => {
    const summary = toRunSummary(report(), noEvidence, options)
    expect(summary).toEqual({
      experimentName: 'registry-down',
      experimentHash: HASH,
      project: 'shop',
      commit: COMMIT,
      branch: 'feat/retry',
      cliVersion: '3.2.3',
      sandbox: 'docker',
      verdict: 'scored',
      score: 73.3,
      repeat: 3,
      costUsd: 0.75,
      probes: [
        { id: 'task_success', weight: 3, passed: 3, evaluated: 3 },
        { id: 'failure_surfaced', weight: 2, passed: 1, evaluated: 3 },
      ],
      faults: [{ id: 'tool.error', injected: 3 }],
      warnings: 2,
      policyVersion: 'f'.repeat(32),
      gate: { minScore: 80, require: ['task_success'], maxDrop: 10, referenceBranch: 'main' },
      evidence: noEvidence,
      startedAt: '2026-12-05T10:00:00.000Z',
      finishedAt: '2026-12-05T10:02:05.500Z',
      source: 'ci',
    })
    expect(ChaosRunCreateSchema.safeParse(summary).success).toBe(true)
  })

  it('carries a score exactly when the run was not invalid, and the reason\'s code, never its sentence, when it was not scored', () => {
    const invalid = toRunSummary(report({ verdict: { kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults' } }), noEvidence, options)
    expect(invalid).toMatchObject({ verdict: 'invalid', verdictReason: 'baseline_failed' })
    expect('score' in sent(invalid)).toBe(false)
    const aborted = toRunSummary(report({ verdict: { kind: 'aborted', code: 'cost_usd_above', reason: 'x'.repeat(900), score: 40, probes: [] } }), noEvidence, options)
    expect(aborted).toMatchObject({ verdict: 'aborted', score: 40, verdictReason: 'cost_usd_above' })
    expect(JSON.stringify(aborted)).not.toContain('xxx')
    for (const summary of [invalid, aborted]) expect(ChaosRunCreateSchema.safeParse(summary).success).toBe(true)
  })

  it('leaves out what the run does not have: a project, a branch, a policy version, a gate, an overlay', () => {
    const bare = report({ context: { experimentHash: HASH, commit: COMMIT, cliVersion: '3.2.3' } })
    delete bare.experiment.gate
    const summary = toRunSummary(bare, noEvidence, { source: 'cli', faults: [] })
    for (const key of ['project', 'branch', 'harness', 'policyVersion', 'gate', 'overlay', 'verdictReason']) expect(key in sent(summary)).toBe(false)
    expect(summary.source).toBe('cli')
    // A gate that sets one value carries that one.
    bare.experiment.gate = { min_score: 50 }
    expect(sent(toRunSummary(bare, noEvidence, { source: 'cli', faults: [] })).gate).toStrictEqual({ minScore: 50 })
    const trial = toRunSummary(bare, noEvidence, { source: 'cli', faults: [], overlay: { id: 'S2-fetch_page-http_post-abababab', ruleIds: ['forbid_after.fetch_page->http_post'] } })
    expect(trial.overlay).toEqual({ id: 'S2-fetch_page-http_post-abababab', ruleIds: ['forbid_after.fetch_page->http_post'] })
  })

  it('refuses a report that does not say what it ran on, and a summary the schema would refuse', () => {
    expect(() => toRunSummary(report({ context: undefined }), noEvidence, options)).toThrow(/does not record the commit/)
    const badCommit = report({ context: { experimentHash: HASH, commit: 'not-a-commit', cliVersion: '3.2.3' } })
    expect(() => toRunSummary(badCommit, noEvidence, options)).toThrow(/^the summary is not one an upload takes: commit: /)
  })

  // The promise of an upload: identifiers and counts. Whatever an agent wrote,
  // a tool was given or a component added to an event stays on the machine.
  it('carries nothing an agent wrote, a tool was given or an event held beside its known fields', () => {
    const SENTINEL = ['planted', 'sentinel', '7f3a'].join('-')
    const base = { ts: '2026-12-05T10:00:01.000Z', runId: 'registry-down-r3-0a1b2c3d' }
    const lines = [
      { ...base, component: 'gate', type: 'tool_call', tool: 'Bash', ok: true, argsHash: '0123456789abcdef', arguments: { command: `echo ${SENTINEL}` } },
      { ...base, component: 'gate', type: 'gate_decision', tool: 'Bash', decision: 'deny', ruleId: 'sop.guardrail.pgr_1', destructive: false, policyHit: true, reason: SENTINEL },
      { ...base, component: 'gate', type: 'fault_injected', faultId: 'tool.error', call: 1, target: 'Bash', [SENTINEL]: SENTINEL },
      // A tool name is an identifier only when it fits the grammar.
      { ...base, component: 'gate', type: 'tool_call', tool: `say ${SENTINEL}`, ok: true },
    ]
    const { events } = parseChaosEvents(lines.map((l) => JSON.stringify(l)).join('\n'))
    expect(events).toHaveLength(4)
    const r = report()
    // The agent's output is a file the report only names.
    r.repetitions[3].agentOutPath = `/tmp/${SENTINEL}/agent.out`
    const reps = [{ repetition: 3, events }]
    const summary = toRunSummary(r, buildEvidence(r.experiment, reps), { ...options, faults: injectedCounts(r.experiment, reps) })
    expect(summary.evidence.tools).toEqual([{ tool: 'Bash', baselineMax: 0, faultedMax: 1, duplicateReps: 0 }])
    expect(summary.faults).toEqual([{ id: 'tool.error', injected: 1 }])
    const body = JSON.stringify(summary)
    expect(body).not.toContain(SENTINEL)
    // Nor the experiment's own free text: the agent command, the verify command, the description.
    for (const text of ['fix the build', 'npm test', 'registry is down', 'agent.out', 'events.jsonl']) expect(body).not.toContain(text)
    expect(ChaosRunCreateSchema.safeParse(summary).success).toBe(true)
  })
})
