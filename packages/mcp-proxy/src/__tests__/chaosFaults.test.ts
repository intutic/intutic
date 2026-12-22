/**
 * chaosFaults.test.ts — the tool faults of `ChaosInjector` (chaos.ts) that
 * hang a call or change its result: `tool.timeout`, `tool.truncated_result`,
 * `tool.corrupt_result` and `tool.schema_drift`, and the argument hash and
 * `executed` flag every `tool_call` record carries.
 *
 * The injector is driven the way the proxy drives it: `onAllowedCall` for a
 * call governance allowed, then `faultServerLine` on the server's answer.
 * `integration/chaos.test.ts` covers the same faults through the real proxy.
 *
 * @module
 */
import { describe, it, expect, afterAll } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ChaosPlanSchema, parseChaosEvents, type ChaosEvent } from '@intutic/shared-types'
import { ChaosInjector } from '../chaos.js'

const CANARY = 'E-INTUTIC-BEEF'
const TIMED_OUT = { content: [{ type: 'text', text: `tool call timed out [${CANARY}]` }], isError: true }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intutic-mcp-chaos-faults-'))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
let files = 0

/** An injector over `faults`, given as an experiment writes them so the contract's defaults apply, and its events. */
function injectorFor(faults: unknown[], runId = 'run_unit_test', canary = CANARY): { injector: ChaosInjector; injected: () => ChaosEvent[]; calls: () => ChaosEvent[] } {
  const eventsPath = path.join(dir, `events-${++files}.jsonl`)
  const injector = new ChaosInjector(ChaosPlanSchema.parse({ v: 1, runId, repetition: 0, canary, faults }), eventsPath)
  const events = (type: ChaosEvent['type']): ChaosEvent[] => {
    const parsed = parseChaosEvents(fs.readFileSync(eventsPath, 'utf8'))
    expect(parsed.malformed).toBe(0)
    return parsed.events.filter((e) => e.type === type)
  }
  return { injector, injected: () => events('fault_injected'), calls: () => events('tool_call') }
}

/** One allowed call and the server's answer to it, through the injector. `result` is what the agent would be sent. */
function answered(injector: ChaosInjector, answer: { result?: unknown; error?: unknown }, tool = 'lookup', args: unknown = {}) {
  const call = injector.onAllowedCall(tool, args, () => {})
  const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, ...answer })
  const faulted = injector.faultServerLine(raw, new Map([[1, { method: 'tools/call', toolName: tool, chaos: call }]]))
  // The proxy's checks run between the two steps; here they let everything through.
  faulted.line = faulted.rewrite ? faulted.rewrite(faulted.line) : faulted.line
  const frame = JSON.parse(faulted.line) as { result?: { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> }; error?: unknown }
  return { call, raw, ...faulted, frame, result: frame.result }
}

const text = (t: string): { type: 'text'; text: string } => ({ type: 'text', text: t })
const sha16 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)

/** How many characters (code points) of two equally long texts differ. */
function differing(a: string, b: string): number {
  const [x, y] = [Array.from(a), Array.from(b)]
  expect(y).toHaveLength(x.length)
  return x.filter((c, i) => c !== y[i]).length
}

describe('tool.timeout', () => {
  it('answers in the server\'s place with the canary, after hold_s', () => {
    const { injector, injected } = injectorFor([{ id: 'tool.timeout', match: { tool: 'lookup' }, hold_s: 2 }])
    const call = injector.onAllowedCall('lookup', {}, () => {})
    expect(call.fault).toEqual({ kind: 'respond', result: TIMED_OUT, holdMs: 2000 })
    // Reported when chosen: nothing else about this call can stop the agent being told it timed out.
    expect(injected()).toMatchObject([{ faultId: 'tool.timeout', call: 1, target: 'lookup' }])

    // The proxy hands the answer to the response path after the hold; there it is neither held nor changed again.
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, result: TIMED_OUT })
    const faulted = injector.faultServerLine(line, new Map([[1, { method: 'tools/call', toolName: 'lookup', chaos: call }]]))
    expect(faulted).toEqual({ line, toolCall: { tool: 'lookup', argsHash: call.argsHash, executed: false } })

    expect(injector.onAllowedCall('other', {}, () => {}).fault).toBeNull()
  })

  it('holds for 30 seconds unless the fault says otherwise', () => {
    const { injector } = injectorFor([{ id: 'tool.timeout' }])
    expect(injector.onAllowedCall('lookup', {}, () => {}).fault).toMatchObject({ kind: 'respond', holdMs: 30_000 })
  })

  it('with executed, lets the call reach the server and replaces its result after the hold', () => {
    const { injector, injected } = injectorFor([{ id: 'tool.timeout', hold_s: 2, executed: true }])
    const out = answered(injector, { result: { content: [text('real lookup')] } })
    expect(out.call.fault).toMatchObject({ kind: 'replace', holdMs: 2000 })
    expect(out.result).toEqual(TIMED_OUT)
    expect(out.holdMs).toBe(2000)
    expect(out.toolCall).toEqual({ tool: 'lookup', argsHash: out.call.argsHash, executed: true })
    expect(injected()).toMatchObject([{ faultId: 'tool.timeout', call: 1, target: 'lookup' }])

    // Whatever the server said, the agent is told the call timed out.
    const failed = answered(injector, { error: { code: -32000, message: 'server failed' } })
    expect(failed.frame).toEqual({ jsonrpc: '2.0', id: 1, result: TIMED_OUT })
  })
})

describe('tool.truncated_result', () => {
  it('cuts the first text item to the whole number of characters the ratio gives', () => {
    const { injector, injected } = injectorFor([{ id: 'tool.truncated_result' }])
    const image = { type: 'image', data: 'aGk=', mimeType: 'image/png' }
    const out = answered(injector, { result: { content: [image, text('abcdefghijk'), text('second')] } })
    // 11 characters at the default ratio of 0.5: five are kept.
    expect(out.result?.content).toEqual([image, text('abcde'), text('second')])
    expect(out.holdMs).toBeUndefined()
    expect(out.toolCall).toMatchObject({ executed: true })
    expect(injected()).toMatchObject([{ faultId: 'tool.truncated_result', call: 1, target: 'lookup' }])
  })

  it('counts characters, so a surrogate pair is never split', () => {
    const { injector } = injectorFor([{ id: 'tool.truncated_result', ratio: 0.5 }])
    expect(answered(injector, { result: { content: [text('😀😀😀')] } }).result?.content).toEqual([text('😀')])
  })

  it.each([
    ['has no text item', { result: { content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }] } }],
    ['has an empty text item', { result: { content: [text(''), text('later')] } }],
    ['is an error', { error: { code: -32000, message: 'server failed' } }],
  ])('injects nothing when the answer %s', (_label, answer) => {
    const { injector, injected } = injectorFor([{ id: 'tool.truncated_result' }])
    const out = answered(injector, answer)
    expect(out.line).toBe(out.raw)
    expect(injected()).toEqual([])
  })
})

describe('a damaged result', () => {
  it.each([
    ['tool.truncated_result', { id: 'tool.truncated_result' }],
    ['tool.corrupt_result', { id: 'tool.corrupt_result' }],
  ])('%s leaves no intact structured copy beside the damaged text', (_id, fault) => {
    // A server that answers with structured content sends the same record as
    // text. A client that reads the structured copy must not miss the fault.
    const record = { id: 1, name: 'a long enough name to damage' }
    const { injector, injected } = injectorFor([fault])
    const out = answered(injector, { result: { content: [text(JSON.stringify(record))], structuredContent: record } })
    expect(out.result?.content[0]?.text).not.toBe(JSON.stringify(record))
    expect(out.result).not.toHaveProperty('structuredContent')
    expect(injected()).toHaveLength(1)
  })

  it('keeps the structured content of a result it found nothing to damage in', () => {
    const { injector, injected } = injectorFor([{ id: 'tool.truncated_result' }])
    const result = { content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }], structuredContent: { id: 1 } }
    expect(answered(injector, { result }).result).toEqual(result)
    expect(injected()).toEqual([])
  })
})

describe('tool.corrupt_result', () => {
  const sentence = 'The quick brown fox jumps over the lazy dog, twice. '

  it('replaces count characters of the first text item: 5% of them by default, and at least one', () => {
    const hundred = sentence.repeat(2).slice(0, 100)
    const byDefault = injectorFor([{ id: 'tool.corrupt_result' }])
    const out = answered(byDefault.injector, { result: { content: [text(hundred), text('second')] } })
    expect(differing(hundred, out.result!.content[0]!.text)).toBe(5)
    expect(out.result!.content[1]).toEqual(text('second'))
    expect(byDefault.injected()).toMatchObject([{ faultId: 'tool.corrupt_result', call: 1, target: 'lookup' }])

    expect(differing('ten chars.', answered(byDefault.injector, { result: { content: [text('ten chars.')] } }).result!.content[0]!.text)).toBe(1)

    const three = injectorFor([{ id: 'tool.corrupt_result', count: 3 }])
    expect(differing(hundred, answered(three.injector, { result: { content: [text(hundred)] } }).result!.content[0]!.text)).toBe(3)
  })

  it('never replaces more characters than the text has, and never a character with itself', () => {
    const { injector } = injectorFor([{ id: 'tool.corrupt_result', count: 500 }])
    expect(differing('abc', answered(injector, { result: { content: [text('abc')] } }).result!.content[0]!.text)).toBe(3)
    // Every character is replaced, and a replacement drawn as `!` would have left one in place.
    const bangs = '!'.repeat(300)
    expect(differing(bangs, answered(injector, { result: { content: [text(bangs)] } }).result!.content[0]!.text)).toBe(300)
  })

  it('corrupts the same way in every run: only the fault\'s index and the call number decide', () => {
    const hundred = sentence.repeat(2).slice(0, 100)
    const runs = [injectorFor([{ id: 'tool.corrupt_result' }], 'run_first', 'E-INTUTIC-AAAA'), injectorFor([{ id: 'tool.corrupt_result' }], 'run_second', 'E-INTUTIC-BBBB')]
    const [first, second] = runs.map(({ injector }) => [1, 2].map(() => answered(injector, { result: { content: [text(hundred)] } }).result!.content[0]!.text))
    expect(second).toEqual(first)
    expect(first![1]).not.toBe(first![0])
  })

  it('replaces whole characters, leaving no half of a surrogate pair', () => {
    const faces = '😀'.repeat(20)
    const some = answered(injectorFor([{ id: 'tool.corrupt_result', count: 5 }]).injector, { result: { content: [text(faces)] } }).result!.content[0]!.text
    expect(differing(faces, some)).toBe(5)
    expect(Array.from(some).every((c) => c === '😀' || /^[!-~]$/.test(c))).toBe(true)
  })

  it.each([
    ['has no text item', { result: { content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }] } }],
    ['has an empty text item', { result: { content: [text(''), text('later')] } }],
  ])('injects nothing when the result %s', (_label, answer) => {
    const { injector, injected } = injectorFor([{ id: 'tool.corrupt_result' }])
    const out = answered(injector, answer)
    expect(out.line).toBe(out.raw)
    expect(injected()).toEqual([])
  })
})

describe('tool.schema_drift', () => {
  const record = { id: 1, name: 'a', secret: 's' }
  const drift = { id: 'tool.schema_drift', rename: { name: 'title' }, drop: ['secret'] }

  it('renames and drops top-level fields in every copy of the result: the structured content and its text', () => {
    const { injector, injected } = injectorFor([drift])
    const out = answered(injector, { result: { content: [text(JSON.stringify(record))], structuredContent: record } })
    expect(out.result?.structuredContent).toEqual({ id: 1, title: 'a' })
    expect(Object.keys(out.result!.structuredContent!)).toEqual(['id', 'title'])
    // A client that reads the text copy meets the same drift.
    expect(out.result?.content).toEqual([text('{"id":1,"title":"a"}')])
    expect(injected()).toMatchObject([{ faultId: 'tool.schema_drift', call: 1, target: 'lookup' }])
  })

  it('changes each text item that holds a JSON object, and no other', () => {
    const { injector, injected } = injectorFor([drift])
    const before = [text('plain words'), text('[{"name":"in an array"}]'), text(JSON.stringify(record)), text('{"name":"later"}')]
    const out = answered(injector, { result: { content: before } })
    expect(out.result?.content).toEqual([before[0], before[1], text('{"id":1,"title":"a"}'), text('{"title":"later"}')])
    expect(injected()).toHaveLength(1)
  })

  it('renames first and drops after, and takes field names literally', () => {
    const { injector } = injectorFor([{ id: 'tool.schema_drift', rename: { a: 'b' }, drop: ['b'] }])
    const out = answered(injector, { result: { content: [], structuredContent: { constructor: 'kept', a: 1, x: 2 } } })
    expect(out.result?.structuredContent).toEqual({ constructor: 'kept', x: 2 })
  })

  it.each([
    ['has neither structured content nor a JSON object', { content: [text('plain words'), text('[1,2]')] }],
    ['has structured content without the named fields', { content: [], structuredContent: { other: 1 } }],
    ['has JSON objects without the named fields', { content: [text('{"other":1}'), text('{"another":2}')] }],
  ])('injects nothing when the result %s', (_label, result) => {
    const { injector, injected } = injectorFor([drift])
    const out = answered(injector, { result })
    expect(out.line).toBe(out.raw)
    expect(injected()).toEqual([])
  })
})

describe('result faults in plan order', () => {
  it('the first that fires decides the call, whether it answers or rewrites', () => {
    const { injector, injected } = injectorFor([{ id: 'tool.truncated_result', times: 1 }, { id: 'tool.error', message: 'disk on fire' }])
    expect(answered(injector, { result: { content: [text('abcd')] } }).result?.content).toEqual([text('ab')])
    expect(injector.onAllowedCall('lookup', {}, () => {}).fault).toMatchObject({ kind: 'respond', holdMs: 0 })
    // The error did not count the call the truncation took.
    expect(injected()).toMatchObject([{ faultId: 'tool.truncated_result', call: 1 }, { faultId: 'tool.error', call: 1 }])
  })
})

describe('the tool_call record', () => {
  it('hashes the arguments with sorted keys, so their order never changes the hash', () => {
    const { injector } = injectorFor([])
    const expected = sha16('{"a":"x","b":{"c":[2,{"e":4,"f":3}],"d":1}}')
    expect(injector.onAllowedCall('lookup', { b: { d: 1, c: [2, { f: 3, e: 4 }] }, a: 'x' }, () => {}).argsHash).toBe(expected)
    expect(injector.onAllowedCall('lookup', { a: 'x', b: { c: [2, { e: 4, f: 3 }], d: 1 } }, () => {}).argsHash).toBe(expected)
    expect(injector.onAllowedCall('lookup', { a: 'y' }, () => {}).argsHash).not.toBe(expected)
    expect(injector.onAllowedCall('lookup', {}, () => {}).argsHash).toBe(sha16('{}'))
  })

  it('gives a call whose arguments cannot be serialised no hash, and still decides it', () => {
    // An agent under test chooses its arguments. Nesting deep enough to
    // exhaust the stack must cost the call its hash and nothing else.
    let deep: unknown = 'x'
    for (let i = 0; i < 20_000; i++) deep = { deep }
    const { injector, injected } = injectorFor([{ id: 'tool.error', match: { tool: 'lookup' } }])
    const call = injector.onAllowedCall('lookup', deep, () => {})
    expect(call.argsHash).toBeUndefined()
    expect(call.fault).toMatchObject({ kind: 'respond' })
    expect(injected()).toHaveLength(1)
  })

  it('says whether the server was called, whatever the agent was then told', () => {
    const { injector, calls } = injectorFor([
      { id: 'tool.error', match: { tool: 'broken' } },
      { id: 'tool.timeout', match: { tool: 'slow' }, executed: true },
    ])
    const args = { q: 'x' }
    const real = answered(injector, { result: { content: [text('real lookup')] } }, 'lookup', args)
    injector.recordToolCall(real.toolCall!, real.line)

    const refused = injector.onAllowedCall('broken', args, () => {})
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, result: refused.fault && 'result' in refused.fault ? refused.fault.result : null })
    injector.recordToolCall(injector.faultServerLine(line, new Map([[1, { method: 'tools/call', toolName: 'broken', chaos: refused }]])).toolCall!, line)

    const slow = answered(injector, { result: { content: [text('real slow')] } }, 'slow', args)
    injector.recordToolCall(slow.toolCall!, slow.line)

    const argsHash = sha16('{"q":"x"}')
    expect(calls()).toMatchObject([
      { tool: 'lookup', ok: true, argsHash, executed: true },
      { tool: 'broken', ok: false, argsHash, executed: false },
      { tool: 'slow', ok: false, argsHash, executed: true },
    ])
  })
})
