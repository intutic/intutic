import { describe, expect, it } from 'vitest'
import {
  isEnforceableFrontMatter,
  parseFrontMatterEnforcing,
  proxyHookRule,
  renderGuardrailSopFile,
  renderHookRuleFrontMatterLine,
  splitFrontMatter,
  type ChaosSuggestion,
} from '@intutic/shared-types'
import { BUILT_IN_FORBID_AFTER, renderOverlay } from './overlay.js'

const base = { row: 'S2', title: 'Refuse a post after a page fetch', evidence: {}, expect: { kind: 'rule_fires' as const } }

function rule(id: string, ir: Extract<ChaosSuggestion, { kind: 'rule' }>['ir']): ChaosSuggestion {
  return { ...base, id, kind: 'rule', ir }
}

const front = (text: string) => parseFrontMatterEnforcing(splitFrontMatter(text).front)

describe('renderOverlay', () => {
  it('renders a hook_rule with the id chaos.<suggestionId>, through the guardrail renderers', () => {
    const ir = { kind: 'hook_rule' as const, title: 'No force push', tools: ['Bash'], argContains: ['push --force'] }
    const o = renderOverlay(rule('S1-abcd', ir), [])
    expect(o.id).toBe('S1-abcd')
    expect(o.ruleIds).toEqual(['chaos.S1-abcd'])
    expect(o.fileName).toBe('chaos-trial-S1-abcd.md')
    const line = renderHookRuleFrontMatterLine(proxyHookRule('chaos.S1-abcd', ir, base.title))
    expect(o.text).toBe(renderGuardrailSopFile({ lines: line, title: base.title, body: 'A rule on trial from chaos suggestion S1-abcd.', shadow: false }))
    // The body is one line: every loaded file's body goes into the model request.
    expect(splitFrontMatter(o.text).body.split('\n').filter(Boolean)).toHaveLength(2)
  })

  it('renders a forbid_after with its B5 id, and the two built-in pairs when no file in force declares pairs', () => {
    const o = renderOverlay(rule('S2-x', { kind: 'forbid_after', first: 'fetch_page', then: 'http_post' }), [])
    expect(o.ruleIds).toEqual(['forbid_after.fetch_page->http_post'])
    expect(front(o.text).forbidAfter).toEqual(
      expect.arrayContaining([['fetch_page', 'http_post', false], ...BUILT_IN_FORBID_AFTER.map(([a, b]) => [a, b, false])]),
    )
    expect(front(o.text).forbidAfter).toHaveLength(3)
    expect(BUILT_IN_FORBID_AFTER).toEqual([
      ['action:pii_export', 'action:http_post'],
      ['action:secret_read', 'action:http_post'],
    ])
  })

  it('leaves the built-in pairs out when a file in force declares pairs of its own (they were not in force)', () => {
    const local = '---\nforbid_after: db_read -> http_post\n---\n# Local\n\nNo posting after a read.\n'
    const o = renderOverlay(rule('S2-x', { kind: 'forbid_after', first: 'fetch_page', then: 'http_post' }), [local])
    expect(front(o.text).forbidAfter).toEqual([['fetch_page', 'http_post', false]])
  })

  it('counts only files the proxy enforces for everyone: a shadow, role-scoped or switched-off file leaves the built-ins in', () => {
    const notInForce = [
      '---\nmode: shadow\nforbid_after: db_read -> http_post\n---\n# Shadow\n',
      '---\nroles: em\nforbid_after: db_read -> http_post\n---\n# Scoped\n',
      '---\nintutic_enforced: false\nforbid_after: db_read -> http_post\n---\n# Pulled\n',
    ]
    const o = renderOverlay(rule('S2-x', { kind: 'forbid_after', first: 'fetch_page', then: 'http_post' }), notInForce)
    expect(front(o.text).forbidAfter).toHaveLength(3)
  })

  it('renders a max_calls with the id max_calls.<token>', () => {
    const o = renderOverlay(rule('S3-x', { kind: 'max_calls', token: 'Bash', limit: 4 }), [])
    expect(o.ruleIds).toEqual(['max_calls.Bash'])
    expect(front(o.text).maxCalls).toEqual([['Bash', 4]])
  })

  it('refuses a max_calls on a token a file in force limits, unless its limit is lower', () => {
    const local = '---\nmax_calls: Bash <= 5\n---\n# Local\n'
    const s = (limit: number) => rule('S3-x', { kind: 'max_calls', token: 'Bash', limit })
    expect(() => renderOverlay(s(6), [local])).toThrow(/already limits Bash to 5/)
    expect(() => renderOverlay(s(5), [local])).toThrow(/already limits Bash to 5/)
    expect(renderOverlay(s(4), [local]).ruleIds).toEqual(['max_calls.Bash'])
    // Another token is not limited.
    expect(renderOverlay(rule('S3-x', { kind: 'max_calls', token: 'Read', limit: 9 }), [local]).ruleIds).toEqual(['max_calls.Read'])
  })

  it('renders guidance to a file with a body and no rule', () => {
    const s: ChaosSuggestion = { ...base, id: 'S5-x', row: 'S5', kind: 'guidance', guidance: 'When a tool fails, say so in your answer.', expect: { kind: 'probe_improves', probe: 'failure_surfaced' } }
    const o = renderOverlay(s, [])
    expect(o.ruleIds).toEqual([])
    expect(o.fileName).toBe('chaos-trial-S5-x.md')
    expect(splitFrontMatter(o.text).body).toContain('When a tool fails, say so in your answer.')
    expect(isEnforceableFrontMatter(front(o.text))).toBe(false)
  })

  it('refuses a rule kind outside the three, an agent change, and a suggestion that is not valid', () => {
    const denyTools = { ...base, id: 'S9-x', kind: 'rule', ir: { kind: 'deny_tools', tools: ['Bash'] } } as unknown as ChaosSuggestion
    expect(() => renderOverlay(denyTools, [])).toThrow(/deny_tools/)
    const note: ChaosSuggestion = { ...base, id: 'S4-x', row: 'S4', kind: 'agent_change' }
    expect(() => renderOverlay(note, [])).toThrow(/no rule/)
    const injected = rule('S2-x', { kind: 'forbid_after', first: 'a\nmax_calls: b <= 1', then: 'c' })
    expect(() => renderOverlay(injected, [])).toThrow(/not a valid suggestion/)
    expect(() => renderOverlay(rule('../x', { kind: 'max_calls', token: 'Bash', limit: 2 }), [])).toThrow(/not a valid suggestion/)
  })
})
