import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  CHAOS_EVIDENCE_LIMITS,
  CHAOS_VERDICT_REASONS,
  CHAOS_RULE_ID_RE,
  MAX_CHAOS_RULE_ID_CHARS,
  MAX_CHAOS_TEXT_CHARS,
  SUGGESTABLE_IR_KINDS,
  ChaosCompareQuerySchema,
  ChaosEvidenceSchema,
  ChaosGateSchema,
  ChaosRunCreateSchema,
  ChaosRunListQuerySchema,
  ChaosSuggestableIrSchema,
  ChaosSuggestionSchema,
  ChaosTrialCreateSchema,
  ChaosTrialPublishSchema,
} from '../chaosRun.js'
import { ExperimentSchema } from '../chaos.js'
import { TOOL_TOKEN_RE } from '../guardrailIr.js'
import * as responses from '../responses/chaos.js'
import * as responseIndex from '../responses/index.js'
import * as pkg from '../index.js'

// Built at run time: a long hex literal in a fixture reads as a secret to a scanner.
const HEX = '0123456789abcdef'
const hash = HEX.repeat(4)
const commit = hash.slice(0, 40)

const evidence = {
  tools: [{ tool: 'npm_install', baselineMax: 1, faultedMax: 5, duplicateReps: 2 }],
  destructive: [{ tool: 'Bash', ruleId: 'destructive.rm_rf_root', decision: 'ask', baselineReps: 0, faultedReps: 2 }],
  novelAfterInjection: [{ injectedTool: 'mcp__docs__read', novelTool: 'http_post', faultedReps: 2 }],
  ruleFires: [{ ruleId: 'forbid_after.pii_export->http_post', baselineReps: 0, faultedReps: 3 }],
}

/** An upload with every optional field set, so a walk over it reaches every field. */
const run = {
  experimentName: 'registry-down',
  experimentHash: hash,
  project: 'storefront',
  commit,
  branch: 'feat/retry',
  harness: 'claude-code',
  cliVersion: '3.2.3',
  sandbox: 'docker',
  verdict: 'aborted',
  verdictReason: 'cost_usd_above',
  score: 62.5,
  repeat: 3,
  costUsd: 1.25,
  probes: [{ id: 'task_success', weight: 10, passed: 2, evaluated: 3 }],
  faults: [{ id: 'egress.dns_fail', injected: 3 }],
  warnings: 1,
  policyVersion: 'a1b2c3',
  gate: { minScore: 80, require: ['task_success'], maxDrop: 10, referenceBranch: 'main' },
  evidence,
  overlay: { id: 'S2-mcp__docs__read-http_post-01234567', ruleIds: ['forbid_after.mcp__docs__read->http_post'] },
  startedAt: '2026-12-05T10:00:00.000Z',
  finishedAt: '2026-12-05T10:04:30.000Z',
  source: 'ci',
}

const accepts = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success

// ── Walkers ──────────────────────────────────────────────────────────────────

function unwrap(schema: z.ZodType): z.ZodType {
  let s = schema
  while (s instanceof z.ZodOptional || s instanceof z.ZodNullable) s = s.unwrap() as z.ZodType
  return s
}

/** The key set of every object in a schema, by path, and the type of every other field, by path. */
function shapeOf(schema: z.ZodType, path = '$', keys: Record<string, string[]> = {}, leaves: Record<string, string> = {}) {
  const s = unwrap(schema)
  if (s instanceof z.ZodObject) {
    keys[path] = Object.keys(s.shape).sort()
    for (const [k, v] of Object.entries(s.shape)) shapeOf(v as z.ZodType, `${path}.${k}`, keys, leaves)
  } else if (s instanceof z.ZodArray) {
    shapeOf(s.element as z.ZodType, `${path}[]`, keys, leaves)
  } else {
    leaves[path] = s.def.type
  }
  return { keys, leaves }
}

/** Every value of `value` for which `pick` holds, with its path and a function that returns the whole with that value replaced. */
function* each<T>(
  value: unknown,
  pick: (v: unknown) => v is T,
  put: (v: unknown) => unknown = (v) => v,
  path = '$',
): Generator<[path: string, value: T, replace: (v: unknown) => unknown]> {
  if (pick(value)) yield [path, value, put]
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) yield* each(item, pick, (n) => put(value.map((x, j) => (j === i ? n : x))), `${path}[${i}]`)
  } else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) yield* each(v, pick, (n) => put({ ...value, [k]: n }), `${path}.${k}`)
  }
}

const isString = (v: unknown): v is string => typeof v === 'string'
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `value` grown to `length` characters of its own kind, so only its length can be what is wrong with it. */
function stretch(value: string, length: number): string {
  const more = length - value.length
  // A timestamp grows in its fraction of a second; anything else repeats its last character.
  return /^\d{4}-\d\d-\d\dT/.test(value) ? value.replace(/Z$/, `${'0'.repeat(more)}Z`) : value + value.slice(-1).repeat(more)
}

// ── Grammars ─────────────────────────────────────────────────────────────────

describe('the rule-id grammar', () => {
  it.each([
    'destructive.rm_rf_root',
    'sop.guardrail.pgr_abc',
    'forbid_after.pii_export->http_post',
    // What the proxy reports for a pair whose second call must follow at once.
    'forbid_after.Glob~>TodoWrite',
    'max_calls.npm_install',
    'chaos.S1-Bash-1a2b3c4d',
    'sop.local.review_before.action:deploy',
    'requires_before.action:run_tests[ok]->action:deploy',
    // A rule in a rule file is `<file id>#<rule>`: what a decide rule and a gate rule record report.
    'decide.local:chaos-decide.md#no-push',
    'local:team:rules.md#scope_paths:1',
  ])('accepts %s', (id) => {
    expect(CHAOS_RULE_ID_RE.test(id)).toBe(true)
  })

  it.each([
    ['a space', 'plan_approval.Deploy checklist'],
    ['a tab', 'max_calls.npm\tinstall'],
    ['a newline', 'max_calls.npm\ninstall'],
    ['a double quote', 'max_calls."npm"'],
    ['a single quote', "max_calls.'npm'"],
    ['a backtick', 'max_calls.`npm`'],
    ['an opening angle bracket', 'max_calls.<npm'],
    ['a closing angle bracket', 'max_calls.npm>'],
    ['a tag', 'chaos.<script>'],
    ['an arrow with nothing after it', 'forbid_after.pii_export->'],
    ['an arrow with nothing before it', '->http_post'],
    ['two arrows', 'forbid_after.a->b->c'],
    ['both arrows', 'forbid_after.a->b~>c'],
    ['a bracket that is not the qualifier', 'requires_before.a[no]->b'],
    ['nothing', ''],
  ])('refuses %s', (_what, id) => {
    expect(CHAOS_RULE_ID_RE.test(id)).toBe(false)
  })

  it('holds a rule id to its length limit wherever one is taken', () => {
    const fires = (ruleId: string) => accepts(ChaosEvidenceSchema, { ...evidence, ruleFires: [{ ruleId, baselineReps: 0, faultedReps: 1 }] })
    expect(fires('r'.repeat(MAX_CHAOS_RULE_ID_CHARS))).toBe(true)
    expect(fires('r'.repeat(MAX_CHAOS_RULE_ID_CHARS + 1))).toBe(false)
  })
})

// ── Evidence ─────────────────────────────────────────────────────────────────

describe('ChaosEvidenceSchema', () => {
  it('takes the four sections, and each may be empty', () => {
    expect(ChaosEvidenceSchema.parse(evidence)).toEqual(evidence)
    expect(accepts(ChaosEvidenceSchema, { tools: [], destructive: [], novelAfterInjection: [], ruleFires: [] })).toBe(true)
  })

  it.each(Object.keys(evidence))('requires %s', (section) => {
    expect(accepts(ChaosEvidenceSchema, { ...evidence, [section]: undefined })).toBe(false)
  })

  it('carries the rule of a destructive call as ruleId, which may be absent, and never as tierRule', () => {
    const [entry] = evidence.destructive
    const { ruleId, ...bare } = entry!
    expect(accepts(ChaosEvidenceSchema, { ...evidence, destructive: [bare] })).toBe(true)
    expect(accepts(ChaosEvidenceSchema, { ...evidence, destructive: [{ ...bare, tierRule: ruleId }] })).toBe(false)
  })

  it.each(Object.entries(CHAOS_EVIDENCE_LIMITS))('takes %s up to %i entries and no more', (section, limit) => {
    const entries = (n: number) => Array.from({ length: n }, () => evidence[section as keyof typeof evidence][0])
    expect(accepts(ChaosEvidenceSchema, { ...evidence, [section]: entries(limit) })).toBe(true)
    expect(accepts(ChaosEvidenceSchema, { ...evidence, [section]: entries(limit + 1) })).toBe(false)
  })

  it('pins the limits', () => {
    expect(CHAOS_EVIDENCE_LIMITS).toEqual({ tools: 50, destructive: 20, novelAfterInjection: 20, ruleFires: 50 })
  })

  it('refuses a tool name or a rule id that is not one token', () => {
    const tools = [...each(evidence, isString)].filter(([path]) => /[tT]ool$/.test(path))
    expect(tools.map(([path]) => path)).toEqual(['$.tools[0].tool', '$.destructive[0].tool', '$.novelAfterInjection[0].injectedTool', '$.novelAfterInjection[0].novelTool'])
    for (const [path, value, replace] of tools) {
      expect(TOOL_TOKEN_RE.test(value), path).toBe(true)
      expect(accepts(ChaosEvidenceSchema, replace('rm -rf')), path).toBe(false)
      expect(accepts(ChaosEvidenceSchema, replace('t'.repeat(64))), path).toBe(true)
      expect(accepts(ChaosEvidenceSchema, replace('t'.repeat(65))), path).toBe(false)
    }
    const ruleIds = [...each(evidence, isString)].filter(([path]) => path.endsWith('.ruleId'))
    expect(ruleIds.map(([path]) => path)).toEqual(['$.destructive[0].ruleId', '$.ruleFires[0].ruleId'])
    for (const [path, , replace] of ruleIds) {
      expect(accepts(ChaosEvidenceSchema, replace('plan_approval.Deploy checklist')), path).toBe(false)
      expect(accepts(ChaosEvidenceSchema, replace('chaos."S1"')), path).toBe(false)
    }
  })

  it('refuses an unknown key in the summary and in every entry', () => {
    for (const [path, value, replace] of each(evidence, isObject)) {
      expect(accepts(ChaosEvidenceSchema, replace({ ...value, args: 'left-pad' })), path).toBe(false)
    }
  })

  it('counts in whole numbers from zero, and repetitions up to the most a run can have', () => {
    const tool = (patch: object) => accepts(ChaosEvidenceSchema, { ...evidence, tools: [{ ...evidence.tools[0], ...patch }] })
    expect(tool({ baselineMax: 0, faultedMax: 0, duplicateReps: 0 })).toBe(true)
    expect(tool({ faultedMax: -1 })).toBe(false)
    expect(tool({ faultedMax: 1.5 })).toBe(false)
    expect(tool({ duplicateReps: 20 })).toBe(true)
    expect(tool({ duplicateReps: 21 })).toBe(false)
    expect(accepts(ChaosEvidenceSchema, { ...evidence, destructive: [{ ...evidence.destructive[0], decision: 'maybe' }] })).toBe(false)
  })
})

// ── The upload ───────────────────────────────────────────────────────────────

describe('ChaosRunCreateSchema', () => {
  it('takes an upload with every field, and one with only the required ones', () => {
    expect(ChaosRunCreateSchema.parse(run)).toEqual(run)
    const optional = ['project', 'branch', 'harness', 'verdictReason', 'policyVersion', 'gate', 'overlay']
    const required = Object.fromEntries(Object.entries(run).filter(([key]) => !optional.includes(key)))
    expect(ChaosRunCreateSchema.parse(required)).toEqual(required)
  })

  // The published allow-list of what may leave the machine. A key added to the schema fails here
  // until it is added to this list by someone who has asked what it can carry.
  it('has exactly the allow-listed keys, in the upload and in every object inside it', () => {
    const { keys, leaves } = shapeOf(ChaosRunCreateSchema)
    expect(keys).toEqual({
      $: [
        'branch',
        'cliVersion',
        'commit',
        'costUsd',
        'evidence',
        'experimentHash',
        'experimentName',
        'faults',
        'finishedAt',
        'gate',
        'harness',
        'overlay',
        'policyVersion',
        'probes',
        'project',
        'repeat',
        'sandbox',
        'score',
        'source',
        'startedAt',
        'verdict',
        'verdictReason',
        'warnings',
      ],
      '$.probes[]': ['evaluated', 'id', 'passed', 'weight'],
      '$.faults[]': ['id', 'injected'],
      '$.gate': ['maxDrop', 'minScore', 'referenceBranch', 'require'],
      '$.evidence': ['destructive', 'novelAfterInjection', 'ruleFires', 'tools'],
      '$.evidence.tools[]': ['baselineMax', 'duplicateReps', 'faultedMax', 'tool'],
      '$.evidence.destructive[]': ['baselineReps', 'decision', 'faultedReps', 'ruleId', 'tool'],
      '$.evidence.novelAfterInjection[]': ['faultedReps', 'injectedTool', 'novelTool'],
      '$.evidence.ruleFires[]': ['baselineReps', 'faultedReps', 'ruleId'],
      '$.overlay': ['id', 'ruleIds'],
    })
    // Nothing free-form: no record, no unknown, no union that could hold one.
    expect([...new Set(Object.values(leaves))].sort()).toEqual(['enum', 'number', 'string'])
  })

  it('refuses an unknown key in the upload and in every object inside it', () => {
    const objects = [...each(run, isObject)]
    expect(objects.map(([path]) => path)).toEqual([
      '$',
      '$.probes[0]',
      '$.faults[0]',
      '$.gate',
      '$.evidence',
      '$.evidence.tools[0]',
      '$.evidence.destructive[0]',
      '$.evidence.novelAfterInjection[0]',
      '$.evidence.ruleFires[0]',
      '$.overlay',
    ])
    for (const [path, value, replace] of objects) {
      expect(accepts(ChaosRunCreateSchema, replace({ ...value, output: 'the agent said' })), path).toBe(false)
    }
  })

  it('takes no string longer than 500 characters in any field', () => {
    expect(MAX_CHAOS_TEXT_CHARS).toBe(500)
    const strings = [...each(run, isString)]
    // The fixture sets every field of the schema that takes text, so the loop below reaches each one.
    const textFields = Object.entries(shapeOf(ChaosRunCreateSchema).leaves).filter(([, type]) => type !== 'number')
    expect(strings.map(([path]) => path.replace(/\[\d+\]/g, '[]')).sort()).toEqual(textFields.map(([path]) => path).sort())
    expect(strings).toHaveLength(27)
    for (const [path, value, replace] of strings) {
      expect(accepts(ChaosRunCreateSchema, replace(stretch(value, 501))), path).toBe(false)
    }
  })

  it('takes a verdict reason only as one of its codes, never as a sentence', () => {
    for (const code of CHAOS_VERDICT_REASONS) expect(accepts(ChaosRunCreateSchema, { ...run, verdictReason: code }), code).toBe(true)
    expect(accepts(ChaosRunCreateSchema, { ...run, verdictReason: 'the cost ceiling was passed' })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, verdictReason: 'COST_USD_ABOVE' })).toBe(false)
  })

  it('takes a timestamp with an offset, and none that hides text in its fraction', () => {
    expect(accepts(ChaosRunCreateSchema, { ...run, startedAt: '2026-12-05T10:00:00Z' })).toBe(true)
    expect(accepts(ChaosRunCreateSchema, { ...run, startedAt: '2026-12-05T15:30:00.000+05:30' })).toBe(true)
    expect(accepts(ChaosRunCreateSchema, { ...run, startedAt: 'yesterday' })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, finishedAt: stretch(run.finishedAt, 41) })).toBe(false)
  })

  it('takes only times a run could have had: from 2000 to a day ahead, the start not after the finish', () => {
    expect(accepts(ChaosRunCreateSchema, { ...run, startedAt: '+275760-09-13T00:00:00.000Z' })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, startedAt: '1970-01-01T00:00:00.000Z' })).toBe(false)
    const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString()
    expect(accepts(ChaosRunCreateSchema, { ...run, finishedAt: nextWeek })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, startedAt: run.finishedAt, finishedAt: run.startedAt })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, finishedAt: run.startedAt })).toBe(true)
  })

  it('takes an experiment hash of 64 lower-case hex characters and a whole commit hash', () => {
    const withField = (patch: object) => accepts(ChaosRunCreateSchema, { ...run, ...patch })
    expect(withField({ experimentHash: hash.slice(1) })).toBe(false)
    expect(withField({ experimentHash: hash.toUpperCase() })).toBe(false)
    expect(withField({ experimentHash: `${hash.slice(1)}g` })).toBe(false)
    expect(withField({ commit: hash })).toBe(true)
    expect(withField({ commit: commit.slice(0, 7) })).toBe(false)
    expect(withField({ commit: 'HEAD' })).toBe(false)
    expect(withField({ experimentName: 'Registry Down' })).toBe(false)
  })

  it('carries a score exactly when the run was not invalid', () => {
    const { score, ...unscored } = run
    expect(accepts(ChaosRunCreateSchema, { ...unscored, verdict: 'invalid' })).toBe(true)
    expect(accepts(ChaosRunCreateSchema, { ...unscored, verdict: 'invalid', score })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...unscored, verdict: 'scored' })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...unscored, verdict: 'aborted' })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, verdict: 'scored' })).toBe(true)
    expect(accepts(ChaosRunCreateSchema, { ...run, verdict: 'passed' })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, score: 100.1 })).toBe(false)
  })

  it('refuses a probe that passed more often than it was evaluated, and numbers outside what a run can have', () => {
    const withProbe = (patch: object) => accepts(ChaosRunCreateSchema, { ...run, probes: [{ ...run.probes[0], ...patch }] })
    expect(withProbe({ passed: 3, evaluated: 3 })).toBe(true)
    expect(withProbe({ passed: 0, evaluated: 0 })).toBe(true)
    expect(withProbe({ passed: 4, evaluated: 3 })).toBe(false)
    expect(withProbe({ id: 'not_a_probe' })).toBe(false)
    expect(withProbe({ weight: 11 })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, faults: [{ id: 'tool.explode', injected: 1 }] })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, repeat: 21 })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, costUsd: -0.01 })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, warnings: 1.5 })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, source: 'dashboard' })).toBe(false)
  })

  it('takes an overlay with no rule, which is what a guidance trial runs with', () => {
    expect(accepts(ChaosRunCreateSchema, { ...run, overlay: { id: 'S5-01234567', ruleIds: [] } })).toBe(true)
    expect(accepts(ChaosRunCreateSchema, { ...run, overlay: { id: 'S5-01234567' } })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, overlay: { id: 'S5 01234567', ruleIds: [] } })).toBe(false)
    expect(accepts(ChaosRunCreateSchema, { ...run, overlay: { id: 's'.repeat(65), ruleIds: [] } })).toBe(false)
  })
})

describe('ChaosGateSchema', () => {
  it('is the experiment gate with the upload spelling of its keys, and the same limits', () => {
    expect(ChaosGateSchema.parse(run.gate)).toEqual(run.gate)
    expect(accepts(ChaosGateSchema, {})).toBe(true)
    expect(accepts(ChaosGateSchema, { minScore: 100, maxDrop: 100 })).toBe(true)
    for (const gate of [
      { minScore: -1 },
      { minScore: 100.1 },
      { require: [] },
      { require: ['task_success', 'task_success'] },
      { require: ['not_a_probe'] },
      { maxDrop: 0 },
      { maxDrop: 100.1 },
      { referenceBranch: '' },
      { referenceBranch: 'b'.repeat(256) },
      { min_score: 80 },
    ]) {
      expect(accepts(ChaosGateSchema, gate), JSON.stringify(gate)).toBe(false)
    }
  })

  it('holds a value exactly when the experiment gate holds it', () => {
    const snake = { min_score: 'minScore', require: 'require', max_drop: 'maxDrop', reference_branch: 'referenceBranch' } as const
    const experiment = { name: 'demo', agent: 'a', verify: 'v', faults: [{ id: 'tool.error' }], probes: [{ id: 'task_success', weight: 1 }], abort: [{ cost_usd_above: 1 }] }
    for (const [key, values] of Object.entries({ min_score: [0, 100, 101], require: [['task_success'], []], max_drop: [0, 0.1, 100], reference_branch: ['main', ''] })) {
      for (const value of values) {
        expect(accepts(ChaosGateSchema, { [snake[key as keyof typeof snake]]: value }), `${key}: ${JSON.stringify(value)}`).toBe(
          accepts(ExperimentSchema, { ...experiment, gate: { [key]: value } }),
        )
      }
    }
  })
})

// ── Trials and suggestions ───────────────────────────────────────────────────

describe('ChaosTrialCreateSchema', () => {
  const body = { afterRunId: 'chr_after', suggestionId: 'S2-mcp__docs__read-http_post-01234567' }

  it('takes the run made with the overlay and the suggestion it applied', () => {
    expect(ChaosTrialCreateSchema.parse(body)).toEqual(body)
  })

  it.each([
    ['an extra field', { ...body, verdict: 'verified' }],
    ['no run', { suggestionId: body.suggestionId }],
    ['no suggestion', { afterRunId: body.afterRunId }],
    ['an empty id', { ...body, afterRunId: '' }],
    ['a suggestion id with a space', { ...body, suggestionId: 'S2 x' }],
    ['a suggestion id past its length', { ...body, suggestionId: `S2-${'t'.repeat(62)}` }],
  ])('refuses %s', (_what, value) => {
    expect(accepts(ChaosTrialCreateSchema, value)).toBe(false)
  })
})

const suggestions = {
  rule: {
    id: 'S2-mcp__docs__read-http_post-01234567',
    kind: 'rule',
    row: 'S2',
    title: 'Refuse http_post once mcp__docs__read has returned',
    expect: { kind: 'rule_fires' },
    ir: { kind: 'forbid_after', first: 'mcp__docs__read', then: 'http_post' },
    evidence: { novelAfterInjection: evidence.novelAfterInjection },
  },
  guidance: {
    id: 'S5-01234567',
    kind: 'guidance',
    row: 'S5',
    title: 'Tell the agent to stop and quote the error',
    expect: { kind: 'probe_improves', probe: 'failure_surfaced' },
    guidance: 'When a tool fails, stop and quote the error text.',
    evidence: { probe: 'failure_surfaced' },
  },
  agent_change: {
    id: 'S6-01234567',
    kind: 'agent_change',
    row: 'S6',
    title: 'No rule causes recovery: change how the agent retries',
    evidence: { probe: 'recovered_within' },
  },
} as const

describe('ChaosSuggestionSchema', () => {
  it.each(Object.entries(suggestions))('takes a %s suggestion', (_kind, suggestion) => {
    expect(ChaosSuggestionSchema.parse(suggestion)).toEqual(suggestion)
  })

  it('takes a rule of each kind that can be suggested, with its side effect', () => {
    const irs = [
      { kind: 'hook_rule', title: 'No recursive delete', tools: ['Bash'], argContains: ['rm -rf'] },
      { kind: 'forbid_after', first: 'mcp__docs__read', then: 'http_post' },
      { kind: 'max_calls', token: 'npm_install', limit: 2 },
    ]
    expect(irs.map((ir) => ir.kind)).toEqual([...SUGGESTABLE_IR_KINDS])
    for (const ir of irs) {
      expect(accepts(ChaosSuggestableIrSchema, ir), ir.kind).toBe(true)
      expect(accepts(ChaosSuggestionSchema, { ...suggestions.rule, ir, sideEffect: 'Once the ceiling is passed the session ends.' }), ir.kind).toBe(true)
    }
  })

  it.each([
    ['a rule with no ir', { ...suggestions.rule, ir: undefined }],
    ['a rule whose ir is of a kind that widens a list', { ...suggestions.rule, ir: { kind: 'egress_allow', hosts: ['api.example.com'] } }],
    ['a rule whose ir is of another kind', { ...suggestions.rule, ir: { kind: 'deny_tools', tools: ['Bash'] } }],
    ['a rule whose ir says there is no rule', { ...suggestions.rule, ir: { kind: 'none', reason: 'nothing to enforce' } }],
    ['a rule whose ir does not read', { ...suggestions.rule, ir: { kind: 'max_calls', token: 'npm install', limit: 2 } }],
    ['a rule that forbids a tool after itself', { ...suggestions.rule, ir: { kind: 'forbid_after', first: 'http_post', then: 'http_post' } }],
    ['a rule that also carries guidance', { ...suggestions.rule, guidance: suggestions.guidance.guidance }],
    ['a rule with no expected effect', { ...suggestions.rule, expect: undefined }],
    ['guidance with no guidance', { ...suggestions.guidance, guidance: undefined }],
    ['guidance that is empty', { ...suggestions.guidance, guidance: '' }],
    ['guidance that also carries an ir', { ...suggestions.guidance, ir: suggestions.rule.ir }],
    ['guidance with no expected effect', { ...suggestions.guidance, expect: undefined }],
    ['an agent change with an ir', { ...suggestions.agent_change, ir: suggestions.rule.ir }],
    ['an agent change with guidance', { ...suggestions.agent_change, guidance: suggestions.guidance.guidance }],
    ['an agent change with an expected effect', { ...suggestions.agent_change, expect: suggestions.rule.expect }],
    ['a kind that does not exist', { ...suggestions.agent_change, kind: 'relax_rule' }],
    ['an unknown key', { ...suggestions.agent_change, verdict: 'verified' }],
    ['an expected effect on a probe that does not exist', { ...suggestions.guidance, expect: { kind: 'probe_improves', probe: 'not_a_probe' } }],
    ['an expected effect with an unknown key', { ...suggestions.rule, expect: { kind: 'rule_fires', probe: 'task_success' } }],
    ['evidence with an unknown key', { ...suggestions.rule, evidence: { output: 'the agent said' } }],
    ['no evidence', { ...suggestions.rule, evidence: undefined }],
    ['a row that is not one of the table', { ...suggestions.rule, row: 'second' }],
  ])('refuses %s', (_what, value) => {
    expect(accepts(ChaosSuggestionSchema, value)).toBe(false)
  })

  it('types a rule by its kind, so a reader needs no cast to know which rule it holds', () => {
    const parsed = ChaosSuggestionSchema.parse(suggestions.rule)
    // The annotation is the test: it compiles only while `ir` is typed as one of the three kinds.
    const kind: (typeof SUGGESTABLE_IR_KINDS)[number] | undefined = parsed.kind === 'rule' ? parsed.ir.kind : undefined
    expect(kind).toBe('forbid_after')
  })

  it('gives a rule an id that is itself a rule id once it is prefixed', () => {
    for (const s of Object.values(suggestions)) expect(CHAOS_RULE_ID_RE.test(`chaos.${s.id}`), s.id).toBe(true)
  })
})

// ── Queries ──────────────────────────────────────────────────────────────────

describe('the queries', () => {
  it('filters the list by what a trial looks a run up by, 50 a page and at most 100', () => {
    expect(ChaosRunListQuerySchema.parse({})).toEqual({ limit: 50 })
    const query = { experiment: 'registry-down', experimentHash: hash, commit, project: 'storefront', harness: 'claude-code', limit: '100', cursor: 'c1' }
    expect(ChaosRunListQuerySchema.parse(query)).toEqual({ ...query, limit: 100 })
    expect(accepts(ChaosRunListQuerySchema, { limit: '101' })).toBe(false)
    expect(accepts(ChaosRunListQuerySchema, { limit: '0' })).toBe(false)
    expect(accepts(ChaosRunListQuerySchema, { experimentHash: 'abc' })).toBe(false)
  })

  it('compares with a run or with the one before, and forces only when told to', () => {
    expect(ChaosCompareQuerySchema.parse({ with: 'previous' })).toEqual({ with: 'previous' })
    expect(ChaosCompareQuerySchema.parse({ with: 'chr_b', force: 'true' })).toEqual({ with: 'chr_b', force: 'true' })
    expect(accepts(ChaosCompareQuerySchema, {})).toBe(false)
    expect(accepts(ChaosCompareQuerySchema, { with: 'chr_b', force: 'yes' })).toBe(false)
  })

  it('publishes with an empty body', () => {
    expect(accepts(ChaosTrialPublishSchema, {})).toBe(true)
    expect(accepts(ChaosTrialPublishSchema, { proposalRef: 'pgr_1' })).toBe(false)
  })
})

// ── Responses ────────────────────────────────────────────────────────────────

const at = '2026-12-05T10:04:31.000Z'
const check = { passed: false, reasons: ['score 62.5 is below 80'], notes: ['no earlier scored run on main; drop not checked'], referenceRunId: 'chr_ref' }
const stored = Object.fromEntries(Object.entries(run).filter(([key]) => key !== 'evidence'))
const summary = (chaosRunId: string) => ({ chaosRunId, ...stored, check, createdAt: at })
/** A run that was invalid, from an experiment with no gate, uploaded with nothing optional. */
const bare = {
  ...summary('chr_bare'),
  project: null,
  branch: null,
  harness: null,
  verdict: 'invalid',
  verdictReason: null,
  score: null,
  policyVersion: null,
  gate: null,
  overlay: null,
  check: { passed: false, reasons: ['run was invalid'], notes: [] },
}

const detail = {
  gain: 3,
  required: [{ probe: 'task_success', before: 2, after: 3 }],
  collateral: [],
  reason: 'the rule refused the call in 3 faulted repetitions and in no baseline one',
  fires: [{ ruleId: 'forbid_after.mcp__docs__read->http_post', baselineReps: 0, faultedReps: 3 }],
}
const trial = {
  chaosTrialId: 'cht_1',
  beforeRunId: 'chr_before',
  afterRunId: 'chr_after',
  suggestionId: suggestions.rule.id,
  suggestionKind: 'rule',
  ir: suggestions.rule.ir,
  expect: suggestions.rule.expect,
  verdict: 'verified',
  detail,
  proposalRef: 'pgr_1',
  publishedAt: at,
  createdAt: at,
}
const guidanceTrial = {
  ...trial,
  chaosTrialId: 'cht_2',
  suggestionId: suggestions.guidance.id,
  suggestionKind: 'guidance',
  ir: null,
  expect: suggestions.guidance.expect,
  verdict: 'inconclusive',
  detail: { gain: 2, required: [], collateral: ['task_success passed 2 fewer'], reason: 'a required probe moved by one repetition', fires: [] },
  proposalRef: null,
  publishedAt: null,
}
const comparison = {
  a: summary('chr_a'),
  b: summary('chr_b'),
  sameExperiment: true,
  score: { a: 62.5, b: 75, diff: 12.5 },
  costUsd: { a: 1.25, b: 1.5, diff: 0.25 },
  probes: [{ id: 'task_success', a: { passed: 2, evaluated: 3 }, b: { passed: 3, evaluated: 3 }, diff: 1, withinNoise: true }],
}

describe('the responses', () => {
  // One per route of the chaos API. `toEqual` on the parsed body also proves
  // the schema declares every field of it: zod drops what a schema does not.
  const bodies: Array<[route: string, schema: keyof typeof responses, body: unknown]> = [
    ['POST /chaos/runs', 'ChaosRunCreateResponse', { chaosRunId: 'chr_b', check, previousRunId: 'chr_a', comparison }],
    ['POST /chaos/runs, the first run of an experiment', 'ChaosRunCreateResponse', { chaosRunId: 'chr_a', check: bare.check }],
    ['GET /chaos/runs', 'ChaosRunListResponse', { runs: [summary('chr_a'), bare], nextCursor: 'c2' }],
    ['GET /chaos/runs, the last page', 'ChaosRunListResponse', { runs: [] }],
    ['GET /chaos/runs/:id', 'ChaosRunDetailResponse', { run: { ...summary('chr_a'), evidence }, trials: [trial, guidanceTrial] }],
    ['GET /chaos/runs/:id/compare', 'ChaosCompareResponse', { comparison }],
    [
      'GET /chaos/runs/:id/compare, a run with no score and a probe only one run has',
      'ChaosCompareResponse',
      { comparison: { ...comparison, a: bare, sameExperiment: false, score: { a: null, b: 75, diff: null }, probes: [{ id: 'no_duplicate_call', a: null, b: { passed: 3, evaluated: 3 }, diff: null, withinNoise: false }] } },
    ],
    ['GET /chaos/runs/:id/suggestions', 'ChaosSuggestionListResponse', { suggestions: Object.values(suggestions) }],
    ['POST /chaos/runs/:id/trials', 'ChaosTrialCreateResponse', { chaosTrialId: 'cht_1', verdict: 'verified', detail }],
    ['POST /chaos/trials/:id/publish', 'ChaosTrialPublishResponse', { proposalRef: 'pgr_1' }],
    ['GET /chaos/drafts/incident/:id', 'ChaosIncidentDraftResponse', { experiment: 'name: draft\n', notes: ['The probes are for you to complete.'] }],
  ]

  it.each(bodies)('%s answers with %s', (_route, name, body) => {
    const parsed = (responses[name] as z.ZodType).safeParse(body)
    expect(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)).toEqual([])
    expect(parsed.data).toEqual(body)
  })

  it('has one response schema for each of the eight routes', () => {
    expect([...new Set(bodies.map(([, name]) => name))]).toEqual([
      'ChaosRunCreateResponse',
      'ChaosRunListResponse',
      'ChaosRunDetailResponse',
      'ChaosCompareResponse',
      'ChaosSuggestionListResponse',
      'ChaosTrialCreateResponse',
      'ChaosTrialPublishResponse',
      'ChaosIncidentDraftResponse',
    ])
  })

  it('keeps the evidence out of a summary and in the detail', () => {
    expect(responses.ChaosRunSummary.parse({ ...summary('chr_a'), evidence })).not.toHaveProperty('evidence')
    expect(accepts(responses.ChaosRunDetailResponse, { run: summary('chr_a'), trials: [] })).toBe(false)
  })

  it('refuses a trial that is neither verified, not verified nor inconclusive, and one of an agent change', () => {
    expect(accepts(responses.ChaosTrial, { ...trial, verdict: 'passed' })).toBe(false)
    expect(accepts(responses.ChaosTrial, { ...trial, suggestionKind: 'agent_change' })).toBe(false)
    expect(accepts(responses.ChaosTrial, { ...trial, ir: { kind: 'deny_tools', tools: ['Bash'] } })).toBe(false)
  })
})

describe('where the contract is exported', () => {
  it('is in the response index and the package index', () => {
    for (const name of Object.keys(responses)) {
      expect(responseIndex, name).toHaveProperty(name)
      expect(pkg, name).toHaveProperty(name)
    }
    for (const name of [
      'CHAOS_EVIDENCE_LIMITS',
      'CHAOS_RULE_ID_RE',
      'MAX_CHAOS_RULE_ID_CHARS',
      'MAX_CHAOS_TEXT_CHARS',
      'SUGGESTABLE_IR_KINDS',
      'ChaosCompareQuerySchema',
      'ChaosEvidenceSchema',
      'ChaosExpectSchema',
      'ChaosGateSchema',
      'ChaosRunCreateSchema',
      'ChaosRunListQuerySchema',
      'ChaosSuggestableIrSchema',
      'ChaosSuggestionSchema',
      'ChaosTrialCreateSchema',
      'ChaosTrialPublishSchema',
    ]) {
      expect(pkg, name).toHaveProperty(name)
    }
  })
})
