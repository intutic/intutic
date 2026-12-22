import { describe, expect, it } from 'vitest'
import { firstMatch, parseRules, serialiseToolInput, supportsArgPatterns, type SopRule } from '../soprules.js'

// Port of packages/intutic-clawde/tests/test_gate_soprules.py.

const APPLY = { command: 'kubectl apply -f k8s/catalogue-dep.yaml' }

const DIGEST_RULE = {
  id: 'sp_pin',
  toolPattern: '^shell$',
  argPattern: 'kubectl\\s+apply(?!.*@sha256:)',
  action: 'block',
  reason: 'deploy must reference a digest-pinned image',
}

function rules(...rows: Record<string, unknown>[]): SopRule[] {
  return parseRules({ rules: rows })
}

describe('parsing', () => {
  it('reads the documented envelope', () => {
    expect(rules(DIGEST_RULE)).toHaveLength(1)
  })

  it.each(['rules', 'items', 'data'])('accepts the %s envelope key', (key) => {
    expect(parseRules({ [key]: [DIGEST_RULE] })).toHaveLength(1)
  })

  it('accepts a bare list', () => {
    expect(parseRules([DIGEST_RULE])).toHaveLength(1)
  })

  it('ignores an unrecognised action', () => {
    expect(rules({ ...DIGEST_RULE, action: 'quarantine' })).toEqual([])
  })

  it('ignores a rule with no tool pattern', () => {
    expect(rules({ ...DIGEST_RULE, toolPattern: '' })).toEqual([])
  })

  it('keeps an absent argPattern as null, not empty string', () => {
    const { argPattern: _drop, ...rest } = DIGEST_RULE
    const r = rules(rest)[0]!
    expect(r.argPattern).toBeNull()
  })

  it('survives a non-object row', () => {
    expect(parseRules({ rules: ['nope', null, DIGEST_RULE] })).toHaveLength(1)
  })

  it('survives a garbage payload', () => {
    expect(parseRules('not json at all')).toEqual([])
  })
})

describe('serialisation', () => {
  it('matches the JSON.stringify shape', () => {
    expect(serialiseToolInput({ command: 'ls', ctx: 'prod-cluster', n: 1, s: 'café' })).toBe(
      '{"command":"ls","ctx":"prod-cluster","n":1,"s":"café"}',
    )
  })

  it('turns null/undefined into an empty object', () => {
    expect(serialiseToolInput(null)).toBe('{}')
    expect(serialiseToolInput(undefined)).toBe('{}')
  })
})

describe('matching', () => {
  it('the rule that was previously unsayable now matches', () => {
    expect(firstMatch(rules(DIGEST_RULE), 'shell', APPLY)).not.toBeNull()
  })

  it('a digest-pinned apply is allowed', () => {
    const pinned = { command: 'kubectl apply -f k8s/x.yaml  # img@sha256:abc' }
    expect(firstMatch(rules(DIGEST_RULE), 'shell', pinned)).toBeNull()
  })

  it('unrelated shell calls are untouched', () => {
    for (const cmd of ['make test', 'git status', 'ls -la']) {
      expect(firstMatch(rules(DIGEST_RULE), 'shell', { command: cmd })).toBeNull()
    }
  })

  it('two patterns on one read answer as each does alone', () => {
    // The first respells one name, the second two: a reading kept for the
    // first must not stand for the second's.
    const a = { ...DIGEST_RULE, id: 'sp_a', argPattern: '"(?:command|COMMAND)":"git push"' }
    const b = { ...DIGEST_RULE, id: 'sp_b', argPattern: '"command":"shutdown' }
    const call = { COMMAND: 'shutdown now', opts: { cOmmand: 'ls' } }
    expect(firstMatch(rules(b), 'shell', call)?.id).toBe('sp_b')
    expect(firstMatch(rules(a, b), 'shell', call)?.id).toBe('sp_b')
  })

  it('matches a call naming two values too deep to compare', () => {
    // Past the 100 levels any surface compares: they count as two values,
    // failing closed, and the rule still decides the call.
    const deep = (n: number): unknown => JSON.parse('['.repeat(3000) + n + ']'.repeat(3000))
    const b = { ...DIGEST_RULE, id: 'sp_b', argPattern: '"command":"shutdown' }
    expect(firstMatch(rules(b), 'shell', { command: 'shutdown now', a: deep(1), A: deep(2) })?.id).toBe('sp_b')
    // An object nests as deep as its deepest member, a shallow one after it included.
    expect(firstMatch(rules(b), 'shell', { command: 'shutdown now', a: { d: deep(1), z: 1 }, A: { d: deep(2), z: 1 } })?.id).toBe('sp_b')
  })

  it('compares the values of a name given twice down to 100 levels, and counts deeper ones as two', () => {
    // One limit on every surface, below every engine's stack: a pair nested
    // deeper than 100 levels is two values, never compared, so no exclusion
    // exempts the call.
    const nest = (depth: number, o: unknown): unknown => Array.from({ length: depth - 1 }).reduce<unknown>((v) => [v], o)
    const dry = { ...DIGEST_RULE, id: 'sp_dry', argPattern: '^(?=[\\s\\S]*kubectl apply)(?![\\s\\S]*--dry-run)' }
    const call = (depth: number) => ({ command: 'kubectl apply -f x --dry-run', a: nest(depth, { x: 1, y: 2 }), A: nest(depth, { y: 2, x: 1 }) })
    expect(firstMatch(rules(dry), 'shell', call(100))).toBeNull()
    expect(firstMatch(rules(dry), 'shell', call(101))?.id).toBe('sp_dry')
    // The deep member before a shallow one: an object nests as deep as its deepest member.
    const under = (depth: number) => ({
      command: 'kubectl apply -f x --dry-run',
      a: { d: nest(depth - 1, { x: 1, y: 2 }), z: 1 },
      A: { d: nest(depth - 1, { y: 2, x: 1 }), z: 1 },
    })
    expect(firstMatch(rules(dry), 'shell', under(100))).toBeNull()
    expect(firstMatch(rules(dry), 'shell', under(101))?.id).toBe('sp_dry')
  })

  it('the tool pattern still gates the match', () => {
    expect(firstMatch(rules(DIGEST_RULE), 'read_file', APPLY)).toBeNull()
  })

  it('the most severe matching rule decides, wherever it sits in the list', () => {
    const warn = { ...DIGEST_RULE, id: 'sp_first', action: 'warn' }
    const hold = { ...DIGEST_RULE, id: 'sp_hold', action: 'require_approval' }
    expect(firstMatch(rules(warn, DIGEST_RULE), 'shell', APPLY)!.id).toBe('sp_pin')
    expect(firstMatch(rules(warn, hold), 'shell', APPLY)!.id).toBe('sp_hold')
    expect(firstMatch(rules(warn, hold, DIGEST_RULE), 'shell', APPLY)!.id).toBe('sp_pin')
    expect(firstMatch(rules(hold, warn), 'shell', APPLY)!.id).toBe('sp_hold')
  })

  it('among rules of the deciding severity, the first in control-plane order wins', () => {
    const warn2 = { ...DIGEST_RULE, id: 'sp_warn2', action: 'warn' }
    const warn1 = { ...DIGEST_RULE, id: 'sp_warn1', action: 'warn' }
    expect(firstMatch(rules(warn1, warn2), 'shell', APPLY)!.id).toBe('sp_warn1')
    expect(firstMatch(rules(DIGEST_RULE, { ...DIGEST_RULE, id: 'sp_pin2' }), 'shell', APPLY)!.id).toBe('sp_pin')
  })

  it('a broken block rule does not hide a matching warn rule', () => {
    const broken = { ...DIGEST_RULE, id: 'sp_old', toolPattern: '([unclosed' }
    const warn = { ...DIGEST_RULE, id: 'sp_warn', action: 'warn' }
    expect(firstMatch(rules(warn, broken), 'shell', APPLY)!.id).toBe('sp_warn')
  })

  it('an uncompilable rule is skipped, not thrown', () => {
    const broken = { ...DIGEST_RULE, id: 'sp_old', toolPattern: '^shell$ WHERE kubectl\\s+apply(?!.*@sha256', argPattern: null }
    expect(firstMatch(rules(broken), 'shell', APPLY)).toBeNull()
  })

  it('a rule whose match throws decides the call, as a match would', () => {
    // A backtracking match deeper than V8's stack throws RangeError; skipped
    // as a malformed rule is, it let the call run.
    const deep = { ...DIGEST_RULE, id: 'sp_deep', toolPattern: '^Bash$', argPattern: '"command":"shutdown (a|b)*"' }
    const call = { command: 'shutdown ' + 'ab'.repeat(3_000_000) }
    expect(() => new RegExp(deep.argPattern).test(serialiseToolInput(call))).toThrow(RangeError)
    expect(firstMatch(rules(deep), 'Bash', call)?.id).toBe('sp_deep')
  })

  it('a broken rule does not mask a later good one', () => {
    const broken = { ...DIGEST_RULE, id: 'sp_old', toolPattern: '([unclosed' }
    expect(firstMatch(rules(broken, DIGEST_RULE), 'shell', APPLY)!.id).toBe('sp_pin')
  })

  it('the arg pattern sees every field, not just command', () => {
    const r = rules({ ...DIGEST_RULE, argPattern: 'prod-cluster', id: 'sp_ctx' })
    expect(firstMatch(r, 'shell', { command: 'ls', ctx: 'prod-cluster' })).not.toBeNull()
  })
})

describe('capability probe', () => {
  it('reports support when a usable argPattern arrives', () => {
    expect(supportsArgPatterns(rules(DIGEST_RULE))).toBe(true)
  })

  it('reports no support for a tool-name-only rule', () => {
    const { argPattern: _drop, ...rest } = DIGEST_RULE
    expect(supportsArgPatterns(rules(rest))).toBe(false)
  })

  it('an uncompilable argPattern does not count as support', () => {
    expect(supportsArgPatterns(rules({ ...DIGEST_RULE, argPattern: '([unclosed' }))).toBe(false)
  })
})
