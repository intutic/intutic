/**
 * The hold classifier: which shell commands a `review_before: action:*` hold
 * catches, in both emitted dialects — the JavaScript the JS gates run and the
 * Python the bash gates' extractor runs (`GATE_PY_LIB`).
 *
 * It matched each needle as a plain substring, so anything that separated two
 * words without being exactly one space dodged the hold. A gap regex fixed
 * that and then took seconds in the JS gates, and a minute in bash, on a few
 * hundred kilobytes of crafted command; both dialects now run the linear
 * phrase matcher, and must agree with each other and with every other
 * classifier on the shared vectors.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { expectLinearTime, expectLinearTimes } from './linearTime.js'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACTION_NEEDLES, FORCE_PUSH_TOKEN, GATE_PY_LIB, emitJsActionClassifier } from '../../src/harness/gateBody.js'
import { PHRASES_PY_SOURCE } from '../../src/lib/phrasesPy.js'
import { TEST_OUTCOME_PY_SOURCE } from '../../src/lib/testOutcomePy.js'
import { SCOPE_MATCH_PY_SOURCE } from '../../src/lib/scopeMatchPy.js'
import { RULE_RECORD_PY_SOURCE } from '../../src/lib/ruleRecordPy.js'
import { SHELL_PARSE_PY_SOURCE } from '../../src/lib/shellParsePy.js'
import { REFUSAL_DETAIL_PY_SOURCE } from '../../src/lib/refusalDetailPy.js'

/**
 * The vectors every command classifier shares — the proxy's actions.rs,
 * `@intutic/gate`, intutic-clawde and this one — so all of them hold the same
 * spellings. The hold classifier knows four tokens; a vector that classifies
 * only to others (`npm\ttest` is a test run) must classify to none here.
 *
 * Among the near-misses (`notHeld`), each names a needle's word without the
 * needle: a hold on a command nobody is running teaches people to disable the
 * hook. What no classifier avoids, because the rule's intent does not allow
 * it: a needle quoted inside a command that may consume it (`psql -c "drop
 * table t"`) is held. The text of a lone `echo`, `printf` or `git commit` is
 * not (`falsePositives`).
 */
const VECTORS = JSON.parse(
  readFileSync(join(__dirname, '../../../../packages/proxy/src/plugins/anomaly/action_vectors.json'), 'utf-8'),
) as { held: Array<[string, string[]]>; notHeld: string[]; falsePositives: Array<[string, string]>; adversarial: Array<[string, number]> }
/**
 * The lane vectors' classify cases: the lane tokens, the
 * force-push compound and the out-of-tree `rm -rf` (Q3), which every
 * classifier, these two included, must give the same tokens.
 */
const LANE_CLASSIFY = (
  JSON.parse(readFileSync(join(__dirname, '../../../../packages/shared-types/fixtures/lane-vectors.json'), 'utf-8')) as { classify: Array<[string, string[]]> }
).classify
// The needle tokens, and the force-push compound the classifier adds after them.
const HOLD_TOKENS = new Set([...ACTION_NEEDLES.map(([a]) => a), FORCE_PUSH_TOKEN])
const forHold = (tokens: string[]) => tokens.filter((t) => HOLD_TOKENS.has(t)).join(' ')
const ALL_HELD = [...VECTORS.held, ...LANE_CLASSIFY.filter(([c]) => !VECTORS.held.some(([h]) => h === c))]
const HELD: ReadonlyArray<readonly [string, string]> = ALL_HELD
  .map(([c, t]) => [c, forHold(t)] as const)
  .filter(([, t]) => t !== '')
const NOT_HELD: readonly string[] = [...VECTORS.notHeld, ...ALL_HELD.filter(([, t]) => forHold(t) === '').map(([c]) => c)]

/**
 * Runs `GATE_PY_LIB` the way the extractor does and returns, per input, the
 * action string and the CPU milliseconds the classifier took — the best of
 * three runs, measured inside Python, so neither interpreter start-up nor a busy
 * machine is counted against it.
 */
function pythonActions(inputs: ReadonlyArray<readonly [string, string]>): Promise<Array<[string, number]>> {
  const program = [
    'import json, os, sys, time',
    'lib = {}',
    'exec(os.environ["INTUTIC_PY_LIB"], lib)',
    // Windows counts CPU time in steps of 15.6 ms.
    'clock = time.perf_counter if sys.platform == "win32" else time.process_time',
    'out = []',
    'for tool, command in json.load(sys.stdin):',
    '    best = None',
    '    for _ in range(3):',
    '        t0 = clock()',
    '        a = lib["intutic_actions"](tool, command)',
    '        took = (clock() - t0) * 1000',
    '        best = took if best is None else min(best, took)',
    '    out.append([a, best])',
    'print(json.dumps(out))',
  ].join('\n')
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', program], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, INTUTIC_PY_LIB: GATE_PY_LIB },
    })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => (out += d))
    child.stderr.on('data', (d: string) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`python classifier exited ${code}: ${err}`))
      resolve(JSON.parse(out) as Array<[string, number]>)
    })
    child.stdin.end(JSON.stringify(inputs))
  })
}

const jsActions = new Function(`${emitJsActionClassifier()}\nreturn intuticActions;`)() as (
  tool: string,
  command: string,
) => string

const tokens = (s: string) => s.trim().split(/\s+/).filter(Boolean).join(' ')

const ALL = [...HELD.map(([c]) => c), ...NOT_HELD]
/** Each adversarial vector at a sixteenth of its size and at its size: the linear-time check's n and 16n. */
const ADVERSARIAL = VECTORS.adversarial.map(([unit, times]) => {
  const base = Math.ceil(times / 16)
  return { 1: unit.repeat(base), 16: unit.repeat(base * 16) }
})
let python: Map<string, string>
let pythonAdversarialMs: Array<{ 1: number; 16: number }>
let pythonWrite: string

beforeAll(async () => {
  const out = await pythonActions([
    ...ALL.map((c) => ['Bash', c] as const),
    ...ADVERSARIAL.flatMap((c) => [['Bash', c[1]] as const, ['Bash', c[16]] as const]),
    ['Write', 'git push'] as const,
  ])
  python = new Map(ALL.map((c, i) => [c, out[i]![0]]))
  pythonAdversarialMs = ADVERSARIAL.map((_, i) => ({ 1: out[ALL.length + 2 * i]![1], 16: out[ALL.length + 2 * i + 1]![1] }))
  pythonWrite = out[out.length - 1]![0]
})

describe('the hold classifier', () => {
  it('reads the shared vectors', () => {
    expect(HELD.length).toBeGreaterThan(20)
    expect(NOT_HELD.length).toBeGreaterThan(10)
    expect(ADVERSARIAL.length).toBeGreaterThan(5)
  })

  it.each(HELD)('holds %j as %s', (command, expected) => {
    expect(tokens(python.get(command)!), 'bash gate (Python)').toBe(expected)
    expect(tokens(jsActions('Bash', command)), 'JS gate').toBe(expected)
  })

  it.each(NOT_HELD)('does not hold %j', (command) => {
    expect(tokens(python.get(command)!), 'bash gate (Python)').toBe('')
    expect(tokens(jsActions('Bash', command)), 'JS gate').toBe('')
  })

  it.each(VECTORS.adversarial.map(([unit, times], i) => [unit, times, i] as const))(
    'classifies %j repeated up to %i times in linear time in both dialects',
    (unit, _times, i) => {
      expectLinearTime(`JS gate, ${JSON.stringify(unit)}`, (scale) => jsActions('Bash', ADVERSARIAL[i]![scale]))
      expectLinearTimes(`bash gate (Python), ${JSON.stringify(unit)}`, pythonAdversarialMs[i]![1], pythonAdversarialMs[i]![16])
    },
  )

  it('does not read what a command only carries', async () => {
    const cases = VECTORS.falsePositives.filter(([, token]) => HOLD_TOKENS.has(token))
    expect(cases.length).toBeGreaterThan(5)
    const py = await pythonActions(cases.map(([c]) => ['Bash', c] as const))
    cases.forEach(([command, token], i) => {
      expect(jsActions('Bash', command), `js: ${command}`).not.toContain(token)
      expect(py[i]![0], `python: ${command}`).not.toContain(token)
    })
  })

  it('classifies shell tools only', () => {
    expect(jsActions('Write', 'git push')).toBe(' ')
    expect(pythonWrite).toBe(' ')
  })

  it.each([
    ['phrases.py', PHRASES_PY_SOURCE],
    ['test_outcome.py', TEST_OUTCOME_PY_SOURCE],
    ['scope_match.py', SCOPE_MATCH_PY_SOURCE],
    ['rule_record.py', RULE_RECORD_PY_SOURCE],
    ['shell_parse.py', SHELL_PARSE_PY_SOURCE],
    ['refusal_detail.py', REFUSAL_DETAIL_PY_SOURCE],
  ])('emits a byte-identical copy of intutic-clawde’s %s', (file, source) => {
    const clawde = readFileSync(join(__dirname, '../../../../packages/intutic-clawde/intutic_clawde/gate', file), 'utf-8')
    expect(source).toBe(clawde)
  })
})
