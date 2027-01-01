/**
 * What the agent sends a server besides a tool call's arguments is checked for
 * secrets too.
 *
 * A tool call's arguments have always been scanned on the way in. The rest of
 * what the harness sends went through untouched: a resources/read URI, a
 * prompt's arguments, a completion's value, a call's name, a notification, and
 * its answers to the server's own requests (a sampling answer is the model's
 * output, an elicitation answer is what the user typed). Each carried a key to
 * the server as easily as a call's arguments would have. The rule pinned here:
 * the same secret and PII patterns apply; what the agent asks for (a request)
 * is refused, as a call is; what it hands over (an answer, a notification) is
 * redacted, as a result is on the way back.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import * as node_os from 'node:os'
import * as node_path from 'node:path'
import type { WorkspacePiiDetectors } from '@intutic/shared-types'
import { handleHarnessLine, type PendingRequest } from '../proxy.js'
import { ToolCallInterceptor } from '../interceptor.js'
import { PolicyClient } from '../policy.js'
import { GovernanceEmitter } from '../emitter.js'

/** Runtime-assembled per the repo convention: no contiguous credential-shaped literals. */
const fangedKey = () => `${'AKIA'}${'B2C3D4E5F6G7H2J3'}`
/** Hex as long as the hex-secret pattern reads as one: a page cursor, a token, a commit id. */
const hex40 = () => 'ab'.repeat(20)
const email = () => ['ada', 'example.com'].join('@')

class Policy extends PolicyClient {
  opaque = false
  pii: WorkspacePiiDetectors = { kind: 'none' }
  constructor() {
    super('http://localhost:0', '', 'ws_sent', 60_000)
  }
  override isOpaque(): boolean { return this.opaque }
  override getPiiDetectors(): WorkspacePiiDetectors { return this.pii }
}

type Emitted = { kind: string; toolName: string; toolInput: unknown; reason?: string }
class Emitter extends GovernanceEmitter {
  readonly events: Emitted[] = []
  constructor() {
    super('http://localhost:0', '', node_path.join(node_os.tmpdir(), 'intutic-sent-test.jsonl'), 'ws_sent')
  }
  override emit(kind: string, toolName: string, toolInput: unknown, reason?: string): void {
    this.events.push({ kind, toolName, toolInput, reason })
  }
}

type Frame = { id?: unknown; error?: { message?: string; data?: unknown } }

/** Sends one harness line; returns what reached the server, what the harness was told, and what was reported. */
async function sendLine(line: string, policy = new Policy(), failOpen = true) {
  const pending = new Map<string | number, PendingRequest>()
  const emitter = new Emitter()
  const forwarded: string[] = []
  const written: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    written.push(String(chunk))
    return true
  })
  try {
    const interceptor = new ToolCallInterceptor(policy, emitter, failOpen, 'db')
    const decide = vi.spyOn(interceptor, 'decide')
    handleHarnessLine(line, pending, interceptor, (l) => forwarded.push(l))
    // A tools/call is decided asynchronously, and answered once it is; nothing else is.
    await Promise.allSettled(decide.mock.results.map((r) => r.value))
    await new Promise((r) => setTimeout(r, 0))
  } finally {
    spy.mockRestore()
  }
  return { forwarded, written: written.map((l) => JSON.parse(l) as Frame), pending, events: emitter.events }
}
const send = (message: unknown, policy?: Policy, failOpen?: boolean) => sendLine(JSON.stringify(message), policy, failOpen)

afterEach(() => vi.restoreAllMocks())

describe('a request that carries a secret is refused, not sent', () => {
  it.each([
    ['resources/read', () => ({ uri: `https://files.example/env?key=${fangedKey()}` })],
    ['resources/subscribe', () => ({ uri: `config://${fangedKey()}` })],
    ['prompts/get', () => ({ name: 'deploy', arguments: { token: fangedKey() } })],
    ['completion/complete', () => ({ ref: { type: 'ref/prompt', name: 'deploy' }, argument: { name: 'token', value: fangedKey() } })],
    ['tools/call', () => ({ name: `lookup_${fangedKey()}`, arguments: {} })],
    ['tools/call', () => ({ name: 'lookup', arguments: {}, _meta: { note: fangedKey() } })],
  ])('%s', async (method, params) => {
    const { forwarded, written, pending } = await send({ jsonrpc: '2.0', id: 4, method, params: params() })

    expect(forwarded).toEqual([])
    expect(pending.has(4)).toBe(false)
    expect(written).toHaveLength(1)
    expect(written[0]?.id).toBe(4)
    expect(written[0]?.error?.data).toEqual({ code: 'DLP', ruleId: expect.stringMatching(/^dlp\./) })
    expect(written[0]?.error?.message).toContain(`${method} request blocked`)
    expect(JSON.stringify(written[0])).not.toContain(fangedKey())
  })

  it("a call's arguments are still the call's decision", async () => {
    const { forwarded, written } = await send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lookup', arguments: { k: fangedKey() } } })

    expect(forwarded).toEqual([])
    expect(written[0]?.error?.message).toContain('Tool call blocked')
  })

  it('is reported by method, without what it carried', async () => {
    const { events } = await send({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: `config://${fangedKey()}` } })

    expect(events).toEqual([{ kind: 'tool_blocked', toolName: 'resources/read', toolInput: undefined, reason: expect.stringContaining('AWS Access Key ID') }])
    expect(JSON.stringify(events)).not.toContain(fangedKey())
  })

  it('in an OPAQUE workspace names no rule', async () => {
    const policy = new Policy()
    policy.opaque = true
    const { written } = await send({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: `config://${fangedKey()}` } }, policy)

    expect(written[0]?.error?.data).toEqual({ code: 'DLP', ruleId: '' })
    expect(written[0]?.error?.message).not.toContain('AWS')
  })

  it('a batch refuses the element that carries one, and sends the rest', async () => {
    const batch = JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: `config://${fangedKey()}` } },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ])
    const { forwarded, written } = await sendLine(batch)

    expect(forwarded).toEqual(['{"jsonrpc":"2.0","id":2,"method":"ping"}'])
    expect(written.map((f) => f.id)).toEqual([1])
  })
})

/**
 * An agent program attaches ids of its own to a call: Codex sends the id of
 * the model's item, and the commit of the git project it runs in. They read as
 * the hex-secret pattern does, and refusing them refused every call it made.
 */
describe("an id the agent's program attaches to a call is not a secret", () => {
  const call = (_meta: unknown) => ({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lookup', arguments: { q: 'x' }, _meta } })

  it.each([
    ['the id of the model\'s item', () => ({ itemId: `ctc_${hex40()}` })],
    ['the commit of the project', () => ({ 'x-codex-turn-metadata': { workspaces: { '/work': { latest_git_commit_hash: hex40() } } } })],
  ])('%s', async (_name, meta) => {
    const { pending, written, events } = await send(call(meta()))

    expect(written).toEqual([])
    expect(events.filter((e) => e.kind === 'tool_blocked')).toEqual([])
    expect(pending.has(4)).toBe(true)
  })

  it.each([
    ['the same hex under another name', () => ({ note: hex40() })],
    ['an id with more than the id in it', () => ({ itemId: `key ${hex40()}` })],
    ['a key under an id\'s name', () => ({ itemId: fangedKey() })],
    ['a key as the id\'s name', () => ({ [`${fangedKey()}_id`]: hex40() })],
  ])('%s is still refused', async (_name, meta) => {
    const { forwarded, written } = await send(call(meta()))

    expect(forwarded).toEqual([])
    expect(written[0]?.error?.data).toEqual({ code: 'DLP', ruleId: expect.stringMatching(/^dlp\./) })
  })

  it("the same id outside the program's own part is still refused", async () => {
    const { forwarded, written } = await send({ jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'deploy', arguments: { itemId: hex40() } } })

    expect(forwarded).toEqual([])
    expect(written[0]?.error?.data).toMatchObject({ code: 'DLP' })
  })
})

describe('an answer to a server request is redacted, as a result is', () => {
  it.each([
    ['a sampling answer (the model\'s output)', () => ({ role: 'assistant', model: 'm', content: { type: 'text', text: `use ${fangedKey()}` } })],
    ['an elicitation answer (what the user typed)', () => ({ action: 'accept', content: { apiKey: fangedKey() } })],
    ['a roots answer', () => ({ roots: [{ uri: `file:///work/${fangedKey()}` }] })],
  ])('%s', async (_name, result) => {
    const { forwarded, written, events } = await send({ jsonrpc: '2.0', id: 'srv-1', result: result() })

    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).not.toContain(fangedKey())
    expect(forwarded[0]).toContain('[REDACTED_SECRET]')
    expect(JSON.parse(forwarded[0] ?? '{}')).toMatchObject({ jsonrpc: '2.0', id: 'srv-1', result: {} })
    expect(written).toEqual([])
    expect(events.map((e) => [e.kind, e.toolName, e.toolInput])).toEqual([['tool_redacted', 'answer to a server request', undefined]])
  })

  it('an error answer is redacted too', async () => {
    const { forwarded } = await send({ jsonrpc: '2.0', id: 7, error: { code: -1, message: `failed with ${fangedKey()}` } })

    expect(JSON.parse(forwarded[0] ?? '{}')).toEqual({ jsonrpc: '2.0', id: 7, error: { code: -1, message: 'failed with [REDACTED_SECRET]' } })
  })

  // The hex pattern's known false positive costs the commit id, not the answer.
  it('a commit id in a sampling answer is redacted, and the answer still delivered', async () => {
    const { forwarded } = await send({ jsonrpc: '2.0', id: 'srv-2', result: { role: 'assistant', model: 'm', content: { type: 'text', text: `fixed in ${hex40()}` } } })

    expect(JSON.parse(forwarded[0] ?? '{}').result.content.text).toBe('fixed in [REDACTED_SECRET]')
  })

  // A NUL is written as \u0000, so forty zeros after it make a match that starts inside the escape.
  it('an answer its redaction leaves unreadable is replaced by an error that names no rule', async () => {
    const { forwarded, events } = await send({ jsonrpc: '2.0', id: 'srv-3', result: { content: [{ type: 'text', text: `\u0000${'0'.repeat(40)}` }] } })

    expect(forwarded).toHaveLength(1)
    expect(JSON.parse(forwarded[0] ?? '{}')).toMatchObject({ jsonrpc: '2.0', id: 'srv-3', error: { code: -32603, data: { code: 'DLP', ruleId: '' } } })
    expect(events.map((e) => e.kind)).toEqual(['tool_blocked'])
  })

  it("the workspace's PII detectors apply", async () => {
    const answer = { jsonrpc: '2.0', id: 'srv-4', result: { action: 'accept', content: { contact: email() } } }
    expect((await send(answer)).forwarded).toEqual([JSON.stringify(answer)])

    const policy = new Policy()
    policy.pii = { kind: 'set', actions: { 'pii.email': 'redact' } }
    const { forwarded } = await send(answer, policy)
    expect(forwarded[0]).not.toContain(email())
    expect(forwarded[0]).toContain('[REDACTED_PII]')
  })

  it('when they cannot be read, this machine\'s apply, rather than refusing everything', async () => {
    const policy = new Policy()
    policy.pii = { kind: 'unreadable', reason: 'test' }
    const { forwarded } = await send({ jsonrpc: '2.0', id: 'srv-5', result: { text: fangedKey() } }, policy, false)

    expect(forwarded[0]).toContain('[REDACTED_SECRET]')
  })
})

describe('a notification is redacted, as one from the server is', () => {
  it('a cancellation keeps its request id, and loses the key in its reason', async () => {
    const { forwarded, written } = await send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: hex40(), reason: fangedKey() } })

    expect(forwarded.map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: hex40(), reason: '[REDACTED_SECRET]' } },
    ])
    expect(written).toEqual([])
  })
})

describe('what carries no secret goes on unchanged', () => {
  it.each([
    // The harness describing itself: a build's commit id in its version is not the agent's data.
    ['initialize', { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { sampling: {} }, clientInfo: { name: 'h', version: `1.0.0+${hex40()}` } } }],
    ['a resource read', { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'file:///work/readme.md' } }],
    ['an answer', { jsonrpc: '2.0', id: 'srv-2', result: { action: 'accept', content: { name: 'ada' } } }],
    ['ping', { jsonrpc: '2.0', id: 2, method: 'ping' }],
    // A sampling request may ask the model for SQL: the command patterns refuse a call that would run one, and here it is data.
    ['a command in a sampling answer', { jsonrpc: '2.0', id: 'srv-3', result: { role: 'assistant', model: 'm', content: { type: 'text', text: 'DROP TABLE users;' } } }],
    // The server chose these values; a refusal would only break paging or progress.
    ["a listing's cursor, handed back for the next page", { jsonrpc: '2.0', id: 5, method: 'resources/list', params: { cursor: hex40() } }],
    ["the token of the server's request, in progress the client reports", { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: hex40(), progress: 1 } }],
    ["a cancellation's request id", { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: hex40() } }],
  ])('%s', async (_name, message) => {
    const { forwarded, written, events } = await send(message)

    expect(forwarded).toEqual([JSON.stringify(message)])
    expect(written).toEqual([])
    expect(events).toEqual([])
  })

  it('a cursor is still checked when the method is not a listing', async () => {
    const { forwarded } = await send({ jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'p', cursor: fangedKey() } })
    expect(forwarded).toEqual([])
  })
})

describe('a harness line whose envelope JSON-RPC does not allow is not sent', () => {
  const deep = `${'['.repeat(20000)}1${']'.repeat(20000)}`

  it.each([
    ['an id nested too deep to write back', `{"jsonrpc":"2.0","id":${deep},"method":"resources/read","params":{"uri":"config://${fangedKey()}"}}`],
    // On Node 22 the refusal could not be written, and the call went out as if the interceptor had failed.
    ['the same on a call that is refused', `{"jsonrpc":"2.0","id":${deep},"method":"tools/call","params":{"name":"lookup","arguments":{"k":"${fangedKey()}"}}}`],
    ['a method that is not a string', `{"jsonrpc":"2.0","id":7,"method":5,"params":{"x":"${fangedKey()}"}}`],
    ['no jsonrpc member', `{"id":7,"method":"resources/read","params":{"uri":"file:///a"}}`],
  ])('%s', async (_name, line) => {
    const { forwarded, written } = await sendLine(line)

    expect(forwarded).toEqual([])
    expect(written).toEqual([])
  })
})

// Node 22's JSON.stringify cannot write a value this deep back out; Node 26's can, and scans it.
const deepAnswer = `{"jsonrpc":"2.0","id":"srv-9","result":{"data":${'['.repeat(20000)}1${']'.repeat(20000)}}}`
const tooDeepToWrite = (() => {
  try {
    JSON.stringify(JSON.parse(deepAnswer))
    return false
  } catch {
    return true
  }
})()

describe.skipIf(!tooDeepToWrite)('an answer too deep to scan follows the tool-call rule', () => {
  it('fail-closed: the server gets an error in its place', async () => {
    const { forwarded } = await sendLine(deepAnswer, new Policy(), false)

    expect(forwarded).toHaveLength(1)
    expect(JSON.parse(forwarded[0] ?? '{}')).toMatchObject({ id: 'srv-9', error: { data: { code: 'GOVERNANCE_UNAVAILABLE', ruleId: 'mcpProxyFailBehavior' } } })
  })

  it('fail-open: it is sent as it came', async () => {
    const { forwarded } = await sendLine(deepAnswer, new Policy(), true)

    expect(forwarded).toEqual([deepAnswer])
  })
})
