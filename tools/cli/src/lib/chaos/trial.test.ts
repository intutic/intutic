import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChaosRunSummary, ChaosSuggestion, ChaosTrialCreateResponse, Experiment, RunVerdict } from '@intutic/shared-types'
import type { ChaosFailure, ChaosResult } from './client.js'
import { experimentHash } from './experiment.js'
import { planRules } from './runner.js'
import { runTrial, type TrialDeps } from './trial.js'

const experiment: Experiment = {
  name: 'registry-down',
  agent: 'agent',
  verify: 'verify',
  repeat: 2,
  faults: [{ id: 'tool.error', after_calls: 0, message: 'tool failed' }],
  probes: [{ id: 'task_success', weight: 3 }],
  abort: [{ cost_usd_above: 0.5 }],
} as Experiment
const HEAD = 'cd'.repeat(20)
const CLI = '3.2.3'

function stored(chaosRunId: string, over: Partial<ChaosRunSummary> = {}): ChaosRunSummary {
  return {
    chaosRunId, experimentName: 'registry-down', experimentHash: experimentHash(experiment), project: 'p', commit: HEAD, branch: 'main',
    harness: null, cliVersion: CLI, sandbox: 'docker', verdict: 'scored', verdictReason: null, score: 50, repeat: 2, costUsd: 0,
    probes: [], faults: [], warnings: 0, policyVersion: null, gate: null, check: { passed: true, reasons: [], notes: [] }, overlay: null,
    startedAt: '2026-12-05T10:00:00.000Z', finishedAt: '2026-12-05T10:02:00.000Z', source: 'cli', createdAt: '2026-12-05T10:02:01.000Z',
    ...over,
  }
}

const suggestion: ChaosSuggestion = {
  id: 'S1-http_post-1a2b3c4d', row: 'S1', kind: 'rule', title: 'No posting', evidence: {}, expect: { kind: 'rule_fires' },
  ir: { kind: 'hook_rule', title: 'No posting', tools: ['http_post'], argContains: ['example'] },
}
const note: ChaosSuggestion = { id: 'S4-1a2b3c4d', row: 'S4', kind: 'agent_change', title: 'Change the agent', evidence: {} }
const verdict: ChaosTrialCreateResponse = {
  chaosTrialId: 'ctr_1', verdict: 'verified',
  detail: { gain: 2, required: [], collateral: [], reason: 'The rule refused the call in 2 faulted repetitions.', fires: [{ ruleId: 'chaos.S1-http_post-1a2b3c4d', baselineReps: 0, faultedReps: 2 }] },
}
const scored: RunVerdict = { kind: 'scored', score: 50, probes: [] }
const refused = (message: string, status = 409, code?: string): ChaosFailure => ({ ok: false, reason: 'refused', status, ...(code ? { code } : {}), message })
const ok = <T>(data: T): ChaosResult<T> => ({ ok: true, data })

/**
 * A trial against a fake workspace and a counted fake sandbox: every run the
 * trial makes is recorded with the overlay it carried, and every question and
 * line it printed is kept.
 */
function fake(over: Partial<TrialDeps> & { run?: ChaosRunSummary; before?: ChaosRunSummary[]; verdicts?: RunVerdict[]; suggestions?: ChaosSuggestion[] } = {}) {
  const runs: Array<ChaosSuggestion | undefined> = []
  const asked: string[][] = []
  const said: string[] = []
  const sent: Array<{ path: string; body?: unknown }> = []
  const verdicts = [...(over.verdicts ?? [])]
  const deps: TrialDeps = {
    getRun: async (id) => (sent.push({ path: `run ${id}` }), ok({ run: { ...(over.run ?? stored('chr_x', { commit: 'ef'.repeat(20) })), evidence: {} as never }, trials: [] })),
    getSuggestions: async (id) => (sent.push({ path: `suggestions ${id}` }), ok({ suggestions: over.suggestions ?? [suggestion, note] })),
    listRuns: async (query) => (sent.push({ path: 'list', body: query }), ok({ runs: over.before ?? [] })),
    recordTrial: async (before, after, id) => (sent.push({ path: `trial ${before}`, body: { after, id } }), ok(verdict)),
    head: async () => HEAD,
    cliVersion: CLI,
    checkOverlay: async (s) => ({ ruleIds: [`chaos.${s.id}`] }),
    confirm: async (lines) => (asked.push(lines), true),
    runAndUpload: async (overlay) => {
      runs.push(overlay)
      return { ok: true, chaosRunId: `chr_run${runs.length}`, verdict: verdicts.shift() ?? scored }
    },
    log: { info: (m) => said.push(m), error: (m) => said.push(`error: ${m}`), line: (m) => said.push(m) },
    ...over,
  }
  return { deps, runs, asked, said, sent }
}

const input = { chaosRunId: 'chr_x', suggestionId: suggestion.id, experiment }

describe('runTrial', () => {
  it('reuses the run itself as the "before" run when it is this checkout\'s, scored and without an overlay: one run, one ceiling', async () => {
    const f = fake({ run: stored('chr_x') })
    expect(await runTrial(input, f.deps)).toBe(0)
    expect(f.runs).toEqual([suggestion])
    expect(f.sent.at(-1)).toEqual({ path: 'trial chr_x', body: { after: 'chr_run1', id: suggestion.id } })
    // repeat 2 is 4 repetitions at $0.50 each: one run's ceiling is $2.00.
    expect(f.asked[0].join('\n')).toMatch(/Worst-case spend for this trial: about \$2\.00: one run, with the rule/)
    expect(f.said).toContain('Trial ctr_1: verified')
    expect(f.said).toContain('  chaos.S1-http_post-1a2b3c4d: refused a call in 0 baseline and 2 faulted repetitions')
  })

  it('reuses a matching "before" run the workspace lists for this experiment and commit', async () => {
    const f = fake({ before: [stored('chr_other', { cliVersion: '3.2.2' }), stored('chr_mine', { overlay: { id: 'S9-x', ruleIds: [] } }), stored('chr_match')] })
    expect(await runTrial(input, f.deps)).toBe(0)
    expect(f.sent.find((s) => s.path === 'list')?.body).toEqual({ experimentHash: experimentHash(experiment), commit: HEAD })
    expect(f.runs).toEqual([suggestion])
    expect(f.sent.at(-1)?.path).toBe('trial chr_match')
  })

  it('runs and uploads a "before" run first when none matches, and says the worst case is two runs\' ceilings', async () => {
    const f = fake({ before: [stored('chr_invalid', { verdict: 'invalid', score: null })] })
    expect(await runTrial(input, f.deps)).toBe(0)
    expect(f.runs).toEqual([undefined, suggestion])
    expect(f.asked[0].join('\n')).toMatch(/about \$4\.00: two runs/)
    expect(f.sent.at(-1)).toEqual({ path: 'trial chr_run1', body: { after: 'chr_run2', id: suggestion.id } })
  })

  it('refuses, before anything runs, when the local experiment\'s hash is not the run\'s', async () => {
    const f = fake({ run: stored('chr_x', { experimentHash: 'ef'.repeat(32) }) })
    expect(await runTrial(input, f.deps)).toBe(1)
    expect(f.said.join('\n')).toMatch(/not the experiment run chr_x was made from/)
    expect(f.runs).toEqual([])
    expect(f.asked).toEqual([])
  })

  it('runs nothing when the person at the terminal says no', async () => {
    const f = fake({ confirm: async () => false })
    expect(await runTrial(input, f.deps)).toBe(1)
    expect(f.runs).toEqual([])
  })

  it('refuses an agent change, and a suggestion id the run does not have, before anything runs', async () => {
    let f = fake()
    expect(await runTrial({ ...input, suggestionId: note.id }, f.deps)).toBe(1)
    expect(f.said.join('\n')).toMatch(/note for a person/)
    f = fake()
    expect(await runTrial({ ...input, suggestionId: 'S2-other-run-1a2b3c4d' }, f.deps)).toBe(1)
    expect(f.said.join('\n')).toMatch(/run chr_x has no suggestion S2-other-run-1a2b3c4d/)
    expect(f.runs).toEqual([])
  })

  it('stops after a "before" run that is not scored: the second run could only be inconclusive', async () => {
    const f = fake({ verdicts: [{ kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults' }] })
    expect(await runTrial(input, f.deps)).toBe(1)
    expect(f.runs).toEqual([undefined])
    expect(f.said.join('\n')).toMatch(/"before" run chr_run1 was invalid \(baseline_failed\)/)
    expect(f.sent.some((s) => s.path.startsWith('trial'))).toBe(false)
  })

  it('says so and exits 1 when a run cannot be made or uploaded, and asks for no verdict', async () => {
    const f = fake({ run: stored('chr_x'), runAndUpload: async () => ({ ok: false, message: 'the run was not uploaded: no answer' }) })
    expect(await runTrial(input, f.deps)).toBe(1)
    expect(f.said.join('\n')).toMatch(/no answer/)
    expect(f.sent.some((s) => s.path.startsWith('trial'))).toBe(false)
  })

  it('prints the workspace\'s 409 as it was given when a fresh "before" run no longer yields the suggestion, and gives no verdict', async () => {
    const f = fake({ recordTrial: async () => refused('suggestion S1-http_post-1a2b3c4d is not among the before run\'s suggestions (409 SUGGESTION_NOT_FOUND)', 409, 'SUGGESTION_NOT_FOUND') })
    expect(await runTrial(input, f.deps)).toBe(1)
    expect(f.said.join('\n')).toContain('is not among the before run\'s suggestions (409 SUGGESTION_NOT_FOUND)')
    expect(f.said.join('\n')).not.toMatch(/verified/)
  })

  it('exits 3 for a verdict that is not verified, with the counts printed', async () => {
    const f = fake({ run: stored('chr_x'), recordTrial: async () => ok({ ...verdict, verdict: 'inconclusive' as const }) })
    expect(await runTrial(input, f.deps)).toBe(3)
    expect(f.said).toContain('Trial ctr_1: inconclusive')
  })

  it('says in one line, and exits 1, when the workspace cannot be asked', async () => {
    for (const failure of [
      { ok: false, reason: 'not_connected', message: 'this machine is not connected to a workspace (`intutic login`)' },
      { ok: false, reason: 'plan', status: 403, code: 'FEATURE_NOT_AVAILABLE', message: 'this workspace\'s plan does not include chaos runs' },
    ] as ChaosFailure[]) {
      const f = fake({ getRun: async () => failure })
      expect(await runTrial(input, f.deps)).toBe(1)
      expect(f.said).toEqual([`error: ${failure.message}`])
      expect(f.runs).toEqual([])
    }
  })

  it('refuses a run that was itself made under a trial rule: it cannot be a "before" run', async () => {
    const f = fake({ run: stored('chr_x', { overlay: { id: 'S9-x', ruleIds: [] } }) })
    expect(await runTrial(input, f.deps)).toBe(1)
    expect(f.said.join('\n')).toMatch(/run chr_x was made with trial rule S9-x in force, so it cannot be a "before" run/)
    expect(f.said.join('\n')).not.toMatch(/has no suggestion/)
    expect(f.sent.some((s) => s.path.startsWith('suggestions'))).toBe(false)
    expect(f.runs).toEqual([])
  })

  describe('checks the overlay against the rules each repetition reads before anything runs', () => {
    const project = () => {
      const dir = mkdtempSync(join(tmpdir(), 'chaos-trial-rules-'))
      mkdirSync(join(dir, '.intutic', 'sops'), { recursive: true })
      return dir
    }
    const real = (cwd: string): TrialDeps['checkOverlay'] => async (s) => ({ ruleIds: (await planRules({ cwd, hostEnv: {}, overlay: s }, { log: { info() {}, warn() {}, dim() {} } }))!.overlay!.ruleIds })

    it('stops with zero runs for a suggestion that cannot be rendered', async () => {
      const cwd = project()
      writeFileSync(join(cwd, '.intutic', 'sops', 'limits.md'), '---\nmax_calls: http_post <= 3\n---\n# Limits\n')
      const loose: ChaosSuggestion = { ...suggestion, id: 'S3-http_post-1a2b3c4d', row: 'S3', ir: { kind: 'max_calls', token: 'http_post', limit: 5 } }
      const f = fake({ run: stored('chr_x'), suggestions: [loose] })
      f.deps.checkOverlay = real(cwd)
      expect(await runTrial({ ...input, suggestionId: loose.id }, f.deps)).toBe(1)
      expect(f.said.join('\n')).toMatch(/limits http_post to 3/)
      expect(f.runs).toEqual([])
      expect(f.asked).toEqual([])
    })

    it("stops with zero runs when a local file has the trial's file name", async () => {
      const cwd = project()
      writeFileSync(join(cwd, '.intutic', 'sops', `chaos-trial-${suggestion.id}.md`), '# Mine\n')
      const f = fake({ run: stored('chr_x') })
      f.deps.checkOverlay = real(cwd)
      expect(await runTrial(input, f.deps)).toBe(1)
      expect(f.said.join('\n')).toMatch(/already exists/)
      expect(f.runs).toEqual([])
      expect(f.asked).toEqual([])
    })

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('stops in one line with zero runs when a local rule file cannot be read', async () => {
      const cwd = project()
      const file = join(cwd, '.intutic', 'sops', 'secret.md')
      writeFileSync(file, '# Mine\n')
      chmodSync(file, 0o000)
      try {
        const f = fake({ run: stored('chr_x') })
        f.deps.checkOverlay = real(cwd)
        expect(await runTrial(input, f.deps)).toBe(1)
        expect(f.said).toHaveLength(1)
        expect(f.said[0]).toMatch(/^error: .*EACCES/)
        expect(f.runs).toEqual([])
      } finally {
        chmodSync(file, 0o644)
      }
    })
  })

  it('names both runs when the workspace gives no verdict after the paid runs', async () => {
    const f = fake({ recordTrial: async () => refused('Internal error (500)', 500) })
    expect(await runTrial(input, f.deps)).toBe(1)
    const said = f.said.join('\n')
    expect(said).toMatch(/chr_run1/)
    expect(said).toMatch(/chr_run2/)
  })

  it('reuses an uploaded "after" run of this suggestion when the trial is run again: nothing is paid twice', async () => {
    const after = stored('chr_after', { overlay: { id: suggestion.id, ruleIds: [`chaos.${suggestion.id}`] } })
    const f = fake({ run: stored('chr_x'), before: [after] })
    expect(await runTrial(input, f.deps)).toBe(0)
    expect(f.runs).toEqual([])
    expect(f.sent.at(-1)).toEqual({ path: 'trial chr_x', body: { after: 'chr_after', id: suggestion.id } })
  })

  it('does not reuse an "after" run of another suggestion, other rule ids, commit or CLI version, or one that was not scored', async () => {
    const f = fake({
      run: stored('chr_x'),
      before: [
        // An aborted run can only be judged inconclusive: reusing it would give that answer on every rerun.
        stored('chr_aborted', { overlay: { id: suggestion.id, ruleIds: [`chaos.${suggestion.id}`] }, verdict: 'aborted' }),
        stored('chr_other', { overlay: { id: 'S2-x-1a2b3c4d', ruleIds: [] } }),
        stored('chr_ids', { overlay: { id: suggestion.id, ruleIds: ['chaos.something-else'] } }),
        stored('chr_cli', { cliVersion: '3.2.2', overlay: { id: suggestion.id, ruleIds: [`chaos.${suggestion.id}`] } }),
      ],
    })
    expect(await runTrial(input, f.deps)).toBe(0)
    expect(f.runs).toEqual([suggestion])
    expect(f.sent.at(-1)?.body).toEqual({ after: 'chr_run1', id: suggestion.id })
  })

  it('with --workspace-policy never reuses a run: both are made fresh under the same policy', async () => {
    const after = stored('chr_after', { overlay: { id: suggestion.id, ruleIds: [`chaos.${suggestion.id}`] } })
    const f = fake({ run: stored('chr_x'), before: [stored('chr_match'), after] })
    expect(await runTrial({ ...input, workspacePolicy: true }, f.deps)).toBe(0)
    expect(f.runs).toEqual([undefined, suggestion])
    expect(f.sent.find((s) => s.path === 'list')).toBeUndefined()
    expect(f.asked[0].join('\n')).toMatch(/two runs/)
    expect(f.sent.at(-1)).toEqual({ path: 'trial chr_run1', body: { after: 'chr_run2', id: suggestion.id } })
  })

  it('ends an unexpected error in one line and exit 1, naming a run already uploaded', async () => {
    let f = fake({ head: async () => Promise.reject(new Error('not a git repository')) })
    expect(await runTrial(input, f.deps)).toBe(1)
    expect(f.said).toEqual(['error: The trial stopped: not a git repository'])

    let made = 0
    f = fake({
      runAndUpload: async () => {
        if (made++) throw new Error('ENOSPC: no space left on device, write')
        return { ok: true, chaosRunId: 'chr_paid', verdict: scored }
      },
    })
    expect(await runTrial(input, f.deps)).toBe(1)
    const last = f.said.at(-1)!
    expect(last).toMatch(/^error: The trial stopped: ENOSPC/)
    expect(last).toMatch(/chr_paid/)
  })
})
