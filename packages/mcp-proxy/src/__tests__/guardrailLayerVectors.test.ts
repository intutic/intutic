/**
 * The guardrail layer vectors through the MCP proxy.
 *
 * Each vector is a set of hook-rule guardrails, the rules `GET /api/v1/sop/rules`
 * serves for them, one tool call and the decision every layer must reach. A
 * real `PolicyClient` loads the served envelope over HTTP, and the call goes
 * through `matchRule` and the interceptor's decision: `block` is refused with
 * `SOP_RULE` and the rule id, `warn` is allowed with a `tool_flagged` event
 * naming the rule, `allow` is allowed with neither. A refusal wins over a
 * shadow match wherever it sits in the list.
 */
import { readFileSync } from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as node_os from 'node:os'
import * as node_path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GovernanceEmitter, type EventKind } from '../emitter.js'
import { ToolCallInterceptor } from '../interceptor.js'
import { PolicyClient } from '../policy.js'

interface LayerVector {
  name: string
  served: { hookRules: Array<{ id: string } & Record<string, unknown>> }
  toolCall: { tool: string; toolInput: Record<string, unknown> }
  expected: { decision: 'block' | 'warn' | 'allow'; ruleId: string | null }
}

const VECTORS_PATH = node_path.join(node_path.dirname(fileURLToPath(import.meta.url)), '../../../shared-types/fixtures/guardrail-layer-vectors.json')
// A missing or unreadable fixture throws here and fails the file: never a skip.
const vectors: LayerVector[] = (JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as { vectors: LayerVector[] }).vectors

class RecordingEmitter extends GovernanceEmitter {
  readonly emitted: Array<{ kind: string; reason?: string }> = []
  constructor() {
    super('http://localhost:0', '', node_path.join(node_os.homedir(), '.intutic-test', 'events.jsonl'), 'ws_layer')
  }
  override emit(kind: EventKind, _toolName: string, _toolInput: unknown, reason?: string): void {
    this.emitted.push({ kind, reason })
  }
}

describe('guardrail layer vectors through the MCP proxy', () => {
  let server: http.Server
  let baseUrl: string
  let body: unknown = { rules: [] }
  const paths: string[] = []

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      paths.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()))
  })

  /** A real PolicyClient that has loaded `hookRules` from the served envelope. */
  async function loaded(v: LayerVector): Promise<PolicyClient> {
    body = { rules: v.served.hookRules }
    paths.length = 0
    const policy = new PolicyClient(baseUrl, 'vk_test', 'ws_layer')
    await policy.refresh()
    expect(paths.some((p) => p.startsWith('/api/v1/sop/rules')), 'the rules came from the register').toBe(true)
    expect(policy.getRules().map((r) => r.id)).toEqual(v.served.hookRules.map((r) => r.id))
    return policy
  }

  it('reads the vector file, with every decision represented', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(32)
    // Rules scoped to roles, as served to a member of the vector's role: the
    // control plane serves a member's key only its role's rules, so this layer
    // must decide what it is served — a scoped rule it holds, none it lacks.
    const scoped = vectors.filter((v) => JSON.stringify(v).includes('"roles":'))
    expect(scoped.length, 'role-scoped vectors').toBeGreaterThanOrEqual(8)
    expect(scoped.some((v) => v.expected.decision === 'allow')).toBe(true)
    expect(scoped.some((v) => v.expected.decision === 'block')).toBe(true)
    const decisions = new Set(vectors.map((v) => v.expected.decision))
    for (const d of ['block', 'warn', 'allow']) expect(decisions, d).toContain(d)
  })

  it('matchRule answers two argument patterns on one read as each does alone', async () => {
    // The first respells one name, the second two: a reading kept for the
    // first must not stand for the second's.
    body = { rules: [
      { id: 'a', toolPattern: '^Bash$', argPattern: '"(?:command|COMMAND)":"git push"', action: 'block', reason: 'a' },
      { id: 'b', toolPattern: '^Bash$', argPattern: '"command":"shutdown', action: 'block', reason: 'b' },
    ] }
    const policy = new PolicyClient(baseUrl, 'vk_test', 'ws_layer')
    await policy.refresh()
    expect(policy.getRules().map((r) => r.id)).toEqual(['a', 'b'])
    expect(policy.matchRule('Bash', JSON.stringify({ COMMAND: 'shutdown now', opts: { cOmmand: 'ls' } }))?.id).toBe('b')
  })

  it('blocks a call naming two values too deep to compare', async () => {
    // Past the 100 levels any surface compares: they count as two values,
    // failing closed, and the rule still decides the call.
    body = { rules: [{ id: 'deep', toolPattern: '^Bash$', argPattern: '"command":"shutdown', action: 'block', reason: 'deep' }] }
    const policy = new PolicyClient(baseUrl, 'vk_test', 'ws_layer')
    await policy.refresh()
    const deep = (n: number): unknown => JSON.parse('['.repeat(3000) + n + ']'.repeat(3000))
    // Also under an object, before a shallow member: it nests as deep as its deepest member.
    for (const call of [
      { command: 'shutdown now', a: deep(1), A: deep(2) },
      { command: 'shutdown now', a: { d: deep(1), z: 1 }, A: { d: deep(2), z: 1 } },
    ]) {
      const decision = await new ToolCallInterceptor(policy, new RecordingEmitter(), true).decide('Bash', call)
      expect(decision).toMatchObject({ action: 'block', code: 'SOP_RULE', ruleId: 'deep' })
      expect(policy.matchRule('Bash', JSON.stringify(call))?.id).toBe('deep')
    }
  })

  it('blocks a call whose match throws, as a match would', async () => {
    // A backtracking match deeper than V8's stack throws RangeError; skipped
    // as a malformed rule is, it let the call run.
    body = { rules: [{ id: 'deep', toolPattern: '^Bash$', argPattern: '"command":"shutdown (a|b)*"', action: 'block', reason: 'deep' }] }
    const policy = new PolicyClient(baseUrl, 'vk_test', 'ws_layer')
    await policy.refresh()
    const call = { command: 'shutdown ' + 'ab'.repeat(3_000_000) }
    expect(() => new RegExp('"command":"shutdown (a|b)*"').test(JSON.stringify(call))).toThrow(RangeError)
    expect(policy.matchRule('Bash', JSON.stringify(call))?.id).toBe('deep')
    const decision = await new ToolCallInterceptor(policy, new RecordingEmitter(), true).decide('Bash', call)
    expect(decision).toMatchObject({ action: 'block', code: 'SOP_RULE', ruleId: 'deep' })
  })

  it('compares the values of a name given twice down to 100 levels, and counts deeper ones as two', async () => {
    // One limit on every surface, below every engine's stack: a pair nested
    // deeper than 100 levels is two values, never compared, so no exclusion
    // exempts the call.
    body = { rules: [{ id: 'dry', toolPattern: '^Bash$', argPattern: '^(?=[\\s\\S]*kubectl apply)(?![\\s\\S]*--dry-run)', action: 'block', reason: 'dry' }] }
    const policy = new PolicyClient(baseUrl, 'vk_test', 'ws_layer')
    await policy.refresh()
    const nest = (depth: number, o: unknown): unknown => Array.from({ length: depth - 1 }).reduce<unknown>((v) => [v], o)
    const call = (depth: number) => ({ command: 'kubectl apply -f x --dry-run', a: nest(depth, { x: 1, y: 2 }), A: nest(depth, { y: 2, x: 1 }) })
    const interceptor = new ToolCallInterceptor(policy, new RecordingEmitter(), true)
    expect(await interceptor.decide('Bash', call(100))).toMatchObject({ action: 'allow' })
    expect(policy.matchRule('Bash', JSON.stringify(call(100)))).toBeNull()
    expect(await interceptor.decide('Bash', call(101))).toMatchObject({ action: 'block', code: 'SOP_RULE', ruleId: 'dry' })
    expect(policy.matchRule('Bash', JSON.stringify(call(101)))?.id).toBe('dry')
    // The deep member before a shallow one: an object nests as deep as its deepest member.
    const under = (depth: number) => ({
      command: 'kubectl apply -f x --dry-run',
      a: { d: nest(depth - 1, { x: 1, y: 2 }), z: 1 },
      A: { d: nest(depth - 1, { y: 2, x: 1 }), z: 1 },
    })
    expect(await interceptor.decide('Bash', under(100))).toMatchObject({ action: 'allow' })
    expect(await interceptor.decide('Bash', under(101))).toMatchObject({ action: 'block', code: 'SOP_RULE', ruleId: 'dry' })
    expect(policy.matchRule('Bash', JSON.stringify(under(101)))?.id).toBe('dry')
  })

  for (const v of vectors) {
    it(`matchRule: ${v.name}`, async () => {
      const policy = await loaded(v)
      const rule = policy.matchRule(v.toolCall.tool, JSON.stringify(v.toolCall.toolInput ?? {}))
      if (v.expected.decision === 'allow') {
        expect(rule).toBeNull()
      } else {
        expect(rule?.id).toBe(v.expected.ruleId)
        expect(rule?.action).toBe(v.expected.decision)
      }
    })

    it(`interceptor: ${v.name}`, async () => {
      const policy = await loaded(v)
      const emitter = new RecordingEmitter()
      const decision = await new ToolCallInterceptor(policy, emitter, true).decide(v.toolCall.tool, v.toolCall.toolInput)
      const flagged = emitter.emitted.filter((e) => e.kind === 'tool_flagged').map((e) => e.reason ?? '')
      const { decision: expected, ruleId } = v.expected
      if (expected === 'block') {
        expect(decision).toMatchObject({ action: 'block', code: 'SOP_RULE', ruleId })
        expect(flagged).toEqual([])
      } else {
        expect(decision.action, JSON.stringify(decision)).toBe('allow')
        if (expected === 'warn') {
          expect(flagged).toHaveLength(1)
          expect(flagged[0]).toContain(`[${ruleId}]`)
        } else {
          expect(flagged).toEqual([])
        }
      }
    })
  }
})
