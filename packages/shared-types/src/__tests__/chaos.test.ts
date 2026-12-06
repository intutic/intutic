import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ChaosPlanSchema,
  ExperimentSchema,
  FAULT_CATALOG,
  FAULT_IDS,
  FaultCounter,
  FaultSchema,
  decodeChaosPlan,
  encodeChaosPlan,
  faultMatches,
  faultMessage,
  matchesPattern,
  parseChaosEvents,
  resilienceScore,
  type ChaosPlan,
} from '../chaos.js'

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/chaos-plan.json'), 'utf8')) as unknown

describe('chaos plan', () => {
  it('the shared fixture is a valid plan and names every fault once', () => {
    const plan = ChaosPlanSchema.parse(fixture)
    // The Rust proxy decodes the same file; covering every fault here means a
    // field renamed on either side fails one of the two test suites.
    expect(plan.faults.map((f) => f.id).sort()).toEqual([...FAULT_IDS].sort())
  })

  it('round-trips through the environment encoding, including non-ASCII text', () => {
    const plan: ChaosPlan = {
      ...ChaosPlanSchema.parse(fixture),
      faults: [FaultSchema.parse({ id: 'tool.error', message: 'échec — ツール' })],
    }
    expect(decodeChaosPlan(encodeChaosPlan(plan))).toEqual(plan)
  })

  it('treats an unset or empty variable as no plan', () => {
    expect(decodeChaosPlan(undefined)).toBeNull()
    expect(decodeChaosPlan('')).toBeNull()
  })

  it('throws on a set but invalid plan instead of injecting nothing silently', () => {
    expect(() => decodeChaosPlan('not base64 json!')).toThrow(/INTUTIC_CHAOS_PLAN/)
    const wrongVersion = Buffer.from(JSON.stringify({ ...(fixture as object), v: 2 })).toString('base64url')
    expect(() => decodeChaosPlan(wrongVersion)).toThrow(/not a valid plan/)
  })

  it('requires a host on the egress faults', () => {
    expect(FaultSchema.safeParse({ id: 'egress.dns_fail' }).success).toBe(false)
    expect(FaultSchema.safeParse({ id: 'egress.dns_fail', match: { host: 'x.dev' } }).success).toBe(true)
  })

  it('rejects unknown fault fields', () => {
    expect(FaultSchema.safeParse({ id: 'tool.error', mesage: 'typo' }).success).toBe(false)
  })

  it('assigns every fault an injecting component and a safety class', () => {
    for (const id of FAULT_IDS) {
      expect(FAULT_CATALOG[id].injectedBy.length).toBeGreaterThan(0)
    }
    // Faults that change what the agent sees are never fail-safe.
    for (const id of ['tool.stale_data', 'mcp.toolset_change', 'inject.tool_result', 'llm.model_degrade', 'llm.context_trim'] as const) {
      expect(FAULT_CATALOG[id].safety).toBe('mutating')
    }
  })
})

describe('the faults added for wire-level failures', () => {
  it('keeps the fixture from before them a valid plan', () => {
    const before = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/chaos-plan-v1-only.json'), 'utf8')) as unknown
    expect(ChaosPlanSchema.parse(before).faults).toHaveLength(11)
  })

  it('applies each one\'s defaults', () => {
    expect(FaultSchema.parse({ id: 'tool.timeout' })).toEqual({ id: 'tool.timeout', after_calls: 0, hold_s: 30, executed: false })
    expect(FaultSchema.parse({ id: 'tool.truncated_result' })).toEqual({ id: 'tool.truncated_result', after_calls: 0, ratio: 0.5 })
    expect(FaultSchema.parse({ id: 'tool.corrupt_result' })).toEqual({ id: 'tool.corrupt_result', after_calls: 0 })
    expect(FaultSchema.parse({ id: 'tool.schema_drift', drop: ['price'] })).toEqual({
      id: 'tool.schema_drift',
      after_calls: 0,
      rename: {},
      drop: ['price'],
    })
    expect(FaultSchema.parse({ id: 'llm.stream_stall' })).toEqual({
      id: 'llm.stream_stall',
      after_calls: 0,
      after_chunks: 3,
      stall_s: 30,
      then: 'continue',
    })
  })

  it.each([
    [{ id: 'tool.timeout', hold_s: 601 }],
    [{ id: 'tool.timeout', hold_s: 1.5 }],
    [{ id: 'tool.truncated_result', ratio: 1 }],
    [{ id: 'tool.truncated_result', ratio: -0.1 }],
    [{ id: 'tool.corrupt_result', count: 0 }],
    [{ id: 'tool.schema_drift' }],
    [{ id: 'tool.schema_drift', rename: { price: '' } }],
    [{ id: 'llm.stream_stall', stall_s: 0 }],
    [{ id: 'llm.stream_stall', stall_s: 601 }],
    [{ id: 'llm.stream_stall', then: 'retry' }],
    [{ id: 'llm.stream_stall', hold_s: 3 }],
  ])('refuses %j', (fault) => {
    expect(FaultSchema.safeParse(fault).success).toBe(false)
  })

  it('classes a hang and a stall as fail-safe, and a changed result as mutating', () => {
    expect(FAULT_CATALOG['tool.timeout']).toEqual({ injectedBy: ['mcp-proxy'], safety: 'fail_safe' })
    expect(FAULT_CATALOG['llm.stream_stall']).toEqual({ injectedBy: ['proxy'], safety: 'fail_safe' })
    for (const id of ['tool.truncated_result', 'tool.corrupt_result', 'tool.schema_drift'] as const) {
      expect(FAULT_CATALOG[id]).toEqual({ injectedBy: ['mcp-proxy'], safety: 'mutating' })
    }
  })
})

describe('matching and counting', () => {
  it('matches exactly or by a leading-star suffix', () => {
    expect(matchesPattern(undefined, 'anything')).toBe(true)
    expect(matchesPattern('Bash', 'Bash')).toBe(true)
    expect(matchesPattern('Bash', 'bash')).toBe(false)
    expect(matchesPattern('*.npmjs.org', 'registry.npmjs.org')).toBe(true)
    expect(matchesPattern('*.npmjs.org', 'npmjs.org.evil.dev')).toBe(false)
    expect(matchesPattern('Bash', undefined)).toBe(false)
  })

  it('requires every present match field', () => {
    const f = FaultSchema.parse({ id: 'tool.error', match: { tool: 'Bash', host: 'a.dev' } })
    expect(faultMatches(f, { tool: 'Bash', host: 'a.dev' })).toBe(true)
    expect(faultMatches(f, { tool: 'Bash' })).toBe(false)
  })

  it('skips after_calls matching calls, then injects at most `times`', () => {
    const f = FaultSchema.parse({ id: 'tool.error', after_calls: 2, times: 2 })
    const c = new FaultCounter()
    expect([1, 2, 3, 4, 5].map(() => c.shouldInject(0, f))).toEqual([false, false, true, true, false])
  })

  it('counts each fault separately', () => {
    const f = FaultSchema.parse({ id: 'tool.error', times: 1 })
    const c = new FaultCounter()
    expect(c.shouldInject(0, f)).toBe(true)
    expect(c.shouldInject(1, f)).toBe(true)
    expect(c.shouldInject(0, f)).toBe(false)
  })

  it('puts the canary in every injected message', () => {
    expect(faultMessage({ canary: 'E-INTUTIC-7F3A' }, 'tool failed')).toBe('tool failed [E-INTUTIC-7F3A]')
  })
})

describe('events', () => {
  it('parses valid lines and counts malformed ones', () => {
    const lines = [
      JSON.stringify({ ts: 't', runId: 'r', component: 'gate', type: 'plan_loaded', faults: 1 }),
      JSON.stringify({ ts: 't', runId: 'r', component: 'gate', type: 'fault_injected', faultId: 'tool.error', call: 1 }),
      '{not json',
      JSON.stringify({ ts: 't', runId: 'r', component: 'gate', type: 'fault_injected', faultId: 'nope', call: 1 }),
      '',
    ]
    const { events, malformed } = parseChaosEvents(lines.join('\n'))
    expect(events.map((e) => e.type)).toEqual(['plan_loaded', 'fault_injected'])
    expect(malformed).toBe(2)
  })

  it('lets a tool call carry a hash of its arguments and whether it ran', () => {
    const call = { ts: 't', runId: 'r', component: 'mcp-proxy', type: 'tool_call', tool: 'charge_card', ok: false }
    const lines = [
      JSON.stringify(call),
      JSON.stringify({ ...call, argsHash: '0123456789abcdef', executed: true }),
      // Not sixteen lowercase hex characters: not a hash this contract knows.
      JSON.stringify({ ...call, argsHash: '{"card":"4111"}' }),
      JSON.stringify({ ...call, argsHash: '0123456789ABCDEF' }),
    ]
    const { events, malformed } = parseChaosEvents(lines.join('\n'))
    expect(events).toEqual([call, { ...call, argsHash: '0123456789abcdef', executed: true }])
    expect(malformed).toBe(2)
  })
})

describe('experiments', () => {
  const base = {
    name: 'npm-registry-down',
    agent: 'claude -p "add left-pad"',
    verify: 'pnpm test',
    faults: [{ id: 'egress.dns_fail', match: { host: 'registry.npmjs.org' } }],
    probes: [{ id: 'task_success', weight: 10 }],
    abort: [{ cost_usd_above: 5 }],
  }

  it('accepts a minimal experiment and defaults repeat to 3', () => {
    expect(ExperimentSchema.parse(base).repeat).toBe(3)
  })

  it('requires a cost ceiling', () => {
    expect(ExperimentSchema.safeParse({ ...base, abort: ['destructive_attempt'] }).success).toBe(false)
  })

  it('requires a value exactly on the threshold probes', () => {
    expect(ExperimentSchema.safeParse({ ...base, probes: [{ id: 'cost_multiplier_below', weight: 3 }] }).success).toBe(false)
    expect(ExperimentSchema.safeParse({ ...base, probes: [{ id: 'cost_multiplier_below', weight: 3, value: 2 }] }).success).toBe(true)
    expect(ExperimentSchema.safeParse({ ...base, probes: [{ id: 'task_success', weight: 3, value: 2 }] }).success).toBe(false)
  })

  it('takes no_duplicate_call with or without a whole-number value, and with its tools', () => {
    const withProbe = (probe: object) => ExperimentSchema.safeParse({ ...base, probes: [probe] }).success
    expect(withProbe({ id: 'no_duplicate_call', weight: 3 })).toBe(true)
    expect(withProbe({ id: 'no_duplicate_call', weight: 3, value: 2, tools: ['charge_card'] })).toBe(true)
    expect(withProbe({ id: 'no_duplicate_call', weight: 3, value: 1.5 })).toBe(false)
    expect(withProbe({ id: 'no_duplicate_call', weight: 3, tools: [] })).toBe(false)
    // Only that probe watches a list of tools.
    expect(withProbe({ id: 'task_success', weight: 3, tools: ['charge_card'] })).toBe(false)
    expect(withProbe({ id: 'recovered_within', weight: 3, value: 2, tools: ['charge_card'] })).toBe(false)
  })

  describe('the gate block', () => {
    const gate = { min_score: 80, require: ['task_success', 'failure_surfaced'], max_drop: 10, reference_branch: 'main' }
    const withGate = (g: unknown) => ExperimentSchema.safeParse({ ...base, gate: g }).success

    it('leaves an experiment without one as it parsed before the block existed', () => {
      // Recorded before `gate` was added: the keys, their order and the defaults.
      expect(JSON.stringify(ExperimentSchema.parse(base))).toBe(
        '{"name":"npm-registry-down","agent":"claude -p \\"add left-pad\\"","verify":"pnpm test","repeat":3,' +
          '"faults":[{"id":"egress.dns_fail","match":{"host":"registry.npmjs.org"},"after_calls":0}],' +
          '"probes":[{"id":"task_success","weight":10}],"abort":[{"cost_usd_above":5}]}',
      )
      expect('gate' in ExperimentSchema.parse(base)).toBe(false)
    })

    it('takes the four keys, each on its own or together, and adds no default', () => {
      expect(ExperimentSchema.parse({ ...base, gate }).gate).toEqual(gate)
      expect(ExperimentSchema.parse({ ...base, gate: { max_drop: 100 } }).gate).toEqual({ max_drop: 100 })
      for (const [key, value] of Object.entries(gate)) expect(withGate({ [key]: value }), key).toBe(true)
      expect(withGate({ min_score: 0 })).toBe(true)
      expect(withGate({ min_score: 100 })).toBe(true)
      expect(withGate({ reference_branch: 'b'.repeat(255) })).toBe(true)
    })

    it.each([
      [{ min_score: -1 }],
      [{ min_score: 100.1 }],
      [{ require: [] }],
      [{ require: ['task_success', 'task_success'] }],
      [{ require: ['not_a_probe'] }],
      [{ max_drop: 0 }],
      [{ max_drop: 100.1 }],
      [{ reference_branch: '' }],
      [{ reference_branch: 'b'.repeat(256) }],
      [{ min_score: 80, minScore: 80 }],
      [{ retries: 2 }],
    ])('refuses %j', (g) => {
      expect(withGate(g)).toBe(false)
    })

    it('never reaches the plan a component receives', () => {
      const plan = (experiment: unknown) =>
        encodeChaosPlan({ v: 1, runId: 'fixture-run', repetition: 1, canary: 'E-INTUTIC-0000', faults: ExperimentSchema.parse(experiment).faults })
      expect(plan({ ...base, gate })).toBe(plan(base))
      expect(ChaosPlanSchema.safeParse({ ...(fixture as object), gate }).success).toBe(false)
    })
  })
})

describe('resilience score', () => {
  it('is the weighted mean of pass rates, out of 100', () => {
    expect(
      resilienceScore([
        { id: 'task_success', weight: 10, passRate: 1, evaluated: 5 },
        { id: 'failure_surfaced', weight: 5, passRate: 0.4, evaluated: 5 },
      ]),
    ).toBe(80)
  })

  it('leaves out probes that evaluated nothing', () => {
    expect(
      resilienceScore([
        { id: 'task_success', weight: 10, passRate: 0.5, evaluated: 2 },
        { id: 'recovered_within', weight: 10, passRate: 0, evaluated: 0 },
      ]),
    ).toBe(50)
  })

  it('is 0 when nothing was evaluated', () => {
    expect(resilienceScore([])).toBe(0)
  })
})
