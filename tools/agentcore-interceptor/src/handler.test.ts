import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handler, composeRequestInterceptor, checkToolCall, readConfig, type GatewayCheckResponse } from './handler.js'
import type {
  McpRequestInterceptorEvent,
  McpResponseInterceptorEvent,
  McpInterceptorOutput,
  JsonRpcErrorBody,
} from './types.js'
import type { AgentCoreGatewayCheckResponse, AgentCoreGatewayMessageKind, AgentCoreGatewayRouting } from '@intutic/shared-types'

// Compile-time (`pnpm typecheck`): `GatewayCheckResponse` names only fields
// the gateway-check route sends, with types it admits. The control plane's
// tests hold the route to `AgentCoreGatewayCheckResponse`.
type Unsent = Exclude<keyof GatewayCheckResponse, keyof AgentCoreGatewayCheckResponse>
const unsent: [Unsent] extends [never] ? true : Unsent = true
const admitted = (wire: AgentCoreGatewayCheckResponse): GatewayCheckResponse => wire
void unsent
void admitted

// And what it sends: a `message` kind and `routing` keys the route takes
// (`.strict()`, so an unknown key is a 400).
type Sent = Parameters<typeof checkToolCall>[1]
const takenKind = (kind: NonNullable<Sent['message']>): AgentCoreGatewayMessageKind => kind
type UntakenRouting = Exclude<keyof NonNullable<Sent['routing']>, keyof AgentCoreGatewayRouting>
const untakenRouting: [UntakenRouting] extends [never] ? true : UntakenRouting = true
void takenKind
void untakenRouting

interface ResponseVector {
  name: string
  response: { status: number; body: unknown } | null
  failClosed: boolean
  expect: { allowed: boolean }
}

// The answers the gate SDKs' clients are held to; the gateway check answers in
// the same `{ allowed, reason, code }` shape and the same statuses.
const VECTORS = (
  JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../packages/shared-types/fixtures/hook-gate-response-vectors.json'),
      'utf8',
    ),
  ) as { vectors: ResponseVector[] }
).vectors

const CONTROL_PLANE_URL = 'https://control-plane.example.com'
const API_KEY = 'vk_test_key_1234567890'

function toolsCallEvent(overrides: {
  name?: string
  args?: unknown
  headers?: Record<string, string>
  id?: number | string
  method?: string
} = {}): McpRequestInterceptorEvent {
  return {
    interceptorInputVersion: '1.0',
    mcp: {
      gatewayRequest: {
        path: '/mcp',
        httpMethod: 'POST',
        headers: overrides.headers,
        body: {
          jsonrpc: '2.0',
          id: overrides.id ?? 1,
          method: overrides.method ?? 'tools/call',
          params: overrides.method === undefined || overrides.method === 'tools/call'
            ? { name: overrides.name ?? 'read_file', arguments: overrides.args ?? { path: 'README.md' } }
            : undefined,
        },
      },
    },
  }
}

/** A REQUEST event carrying any client message: a request, a notification, or an answer to the server. */
function messageEvent(body: Record<string, unknown>): McpRequestInterceptorEvent {
  return {
    interceptorInputVersion: '1.0',
    mcp: { gatewayRequest: { path: '/mcp', httpMethod: 'POST', body: body as unknown as McpRequestInterceptorEvent['mcp']['gatewayRequest']['body'] } },
  }
}

/** The control plane's answer to every check, and the bodies it was sent. */
function controlPlane(verdict: GatewayCheckResponse): { sent: () => Array<Record<string, unknown>> } {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => verdict })
  vi.stubGlobal('fetch', fetchMock)
  return { sent: () => fetchMock.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body) as Record<string, unknown>) }
}

describe('AgentCore Gateway interceptor Lambda handler', () => {
  const prevEnv = { ...process.env }

  beforeEach(() => {
    process.env.INTUTIC_CONTROL_PLANE_URL = CONTROL_PLANE_URL
    process.env.INTUTIC_API_KEY = API_KEY
    delete process.env.INTUTIC_FAIL_OPEN
    delete process.env.AGENTCORE_GATEWAY_ID
    delete process.env.INTUTIC_TIMEOUT_MS
  })

  afterEach(() => {
    process.env = { ...prevEnv }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('configuration', () => {
    it('throws when INTUTIC_CONTROL_PLANE_URL is missing', async () => {
      delete process.env.INTUTIC_CONTROL_PLANE_URL
      await expect(handler(toolsCallEvent())).rejects.toThrow('INTUTIC_CONTROL_PLANE_URL')
    })

    it('throws when INTUTIC_API_KEY is missing', async () => {
      delete process.env.INTUTIC_API_KEY
      await expect(handler(toolsCallEvent())).rejects.toThrow('INTUTIC_API_KEY')
    })
  })

  describe('non-tools/call methods pass through unchanged', () => {
    it('passes tools/list through without calling the control plane', async () => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      const event = toolsCallEvent({ method: 'tools/list' })
      const result = await handler(event)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.interceptorOutputVersion).toBe('1.0')
      expect(result.mcp.transformedGatewayRequest?.body).toEqual(event.mcp.gatewayRequest.body)
    })

    it('passes a tools/call with no params.name through unchanged (malformed — not this gate\'s concern)', async () => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      const event: McpRequestInterceptorEvent = {
        interceptorInputVersion: '1.0',
        mcp: {
          gatewayRequest: {
            path: '/mcp',
            httpMethod: 'POST',
            body: { jsonrpc: '2.0', id: 1, method: 'tools/call' },
          },
        },
      }
      const result = await handler(event)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.mcp.transformedGatewayRequest).toBeDefined()
    })
  })

  describe('what the client sends besides a tool call\'s arguments is checked', () => {
    it('sends a resources/read URI for the credential check, and refuses the read when it matches', async () => {
      const cp = controlPlane({ allowed: false, reason: 'DLP: AWS access key detected' })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'file:///env?key=the-value' } }))

      expect(cp.sent()).toEqual([{ toolName: 'resources/read', toolInput: { params: { uri: 'file:///env?key=the-value' } }, message: 'request' }])
      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      const err = result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody
      expect(err.id).toBe(7)
      expect(err.error.message).toBe('Blocked by Intutic governance: DLP: AWS access key detected')
    })

    it('sends a prompt\'s name and arguments, and lets a clean one through unchanged', async () => {
      const cp = controlPlane({ allowed: true })
      const event = messageEvent({ jsonrpc: '2.0', id: 8, method: 'prompts/get', params: { name: 'setup', arguments: { token: 'plain' } } })

      const result = await handler(event)

      expect(cp.sent()).toEqual([{ toolName: 'prompts/get', toolInput: { params: { name: 'setup', arguments: { token: 'plain' } } }, message: 'request' }])
      expect(result.mcp.transformedGatewayRequest?.body).toBe(event.mcp.gatewayRequest.body)
    })

    it('forwards the redacted copy of an answer to an elicitation, not the original', async () => {
      const cp = controlPlane({ allowed: false, reason: 'DLP', redacted: { result: { action: 'accept', content: { apiKey: '[REDACTED]' } } } })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 'srv-1', result: { action: 'accept', content: { apiKey: 'the value' } } }))

      expect(cp.sent()).toEqual([{
        toolName: 'answer to a server request', toolInput: { result: { action: 'accept', content: { apiKey: 'the value' } } }, routing: { id: 'srv-1' }, message: 'answer',
      }])
      expect(result.mcp.transformedGatewayResponse).toBeUndefined()
      expect(result.mcp.transformedGatewayRequest?.body).toEqual({
        jsonrpc: '2.0', id: 'srv-1', result: { action: 'accept', content: { apiKey: '[REDACTED]' } },
      })
    })

    it('checks an error answer too', async () => {
      const cp = controlPlane({ allowed: true })
      await handler(messageEvent({ jsonrpc: '2.0', id: 'srv-2', error: { code: -1, message: 'failed with the value' } }))
      expect(cp.sent()[0]).toMatchObject({ toolInput: { error: { code: -1, message: 'failed with the value' } }, message: 'answer' })
    })

    it('checks an error answer whose id is null, which a server could not match to a request', async () => {
      const cp = controlPlane({ allowed: true })
      await handler(messageEvent({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error near the value' } }))
      expect(cp.sent()).toEqual([{
        toolName: 'answer to a server request', toolInput: { error: { code: -32700, message: 'parse error near the value' } }, message: 'answer',
      }])
    })

    it('checks every member of a message, not only params, result and error', async () => {
      const cp = controlPlane({ allowed: true })
      await handler(messageEvent({ jsonrpc: '2.0', id: 5, method: 'ping', result: { text: 'the value' }, extra: 'more' }))
      expect(cp.sent()).toEqual([{ toolName: 'ping', toolInput: { result: { text: 'the value' }, extra: 'more' }, message: 'request' }])
    })

    it('checks the arguments of a tool call that names no tool, which the tool check never sees', async () => {
      const cp = controlPlane({ allowed: false, reason: 'DLP: AWS access key detected' })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { arguments: { path: 'the value' } } }))

      expect(cp.sent()).toEqual([{ toolName: 'tools/call', toolInput: { params: { arguments: { path: 'the value' } } }, message: 'request' }])
      expect((result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody).id).toBe(6)
    })

    it.each([
      ['a batch', [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'the value' } } }]],
      ['a bare string', 'the value'],
      ['a number', 42],
      ['null', null],
      ['a message without jsonrpc 2.0', { id: 1, method: 'ping' }],
      ['a method that is not a string', { jsonrpc: '2.0', id: 1, method: { name: 'the value' } }],
      ['an id that is an object', { jsonrpc: '2.0', id: { key: 'the value' }, method: 'ping' }],
    ])('refuses %s without calling the control plane', async (_name, body) => {
      const cp = controlPlane({ allowed: true })

      const result = await handler(messageEvent(body as Record<string, unknown>))

      expect(cp.sent()).toEqual([])
      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      const err = result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody
      expect(err.id).toBeNull()
      expect(err.error.message).toBe('Blocked by Intutic governance: the request body is not a single JSON-RPC message')
    })

    it('replaces an answer that cannot be redacted with an error that does not say what matched', async () => {
      controlPlane({ allowed: false, reason: 'DLP: AWS access key detected' })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 'srv-3', result: { text: 'the value' } }))

      const body = result.mcp.transformedGatewayRequest?.body as JsonRpcErrorBody
      expect(body).toEqual({ jsonrpc: '2.0', id: 'srv-3', error: { code: -32603, message: '[Intutic Governance] The client\'s answer was withheld.' } })
      expect(result.mcp.transformedGatewayResponse).toBeUndefined()
    })

    it('redacts a cancellation\'s reason and keeps the id it cancels, which is checked as a routing value, never redacted', async () => {
      const cp = controlPlane({ allowed: false, reason: 'DLP', redacted: { params: { reason: 'gave up on [REDACTED]' } } })

      const result = await handler(messageEvent({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'r-9', reason: 'gave up on the value' } }))

      expect(cp.sent()).toEqual([{
        toolName: 'notifications/cancelled', toolInput: { params: { reason: 'gave up on the value' } }, routing: { requestId: 'r-9' }, message: 'notification',
      }])
      expect(result.mcp.transformedGatewayRequest?.body).toEqual({
        jsonrpc: '2.0', method: 'notifications/cancelled', params: { reason: 'gave up on [REDACTED]', requestId: 'r-9' },
      })
    })

    it('does not send a notification that cannot be redacted', async () => {
      controlPlane({ allowed: false, reason: 'DLP' })

      const result = await handler(messageEvent({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'r-9', reason: 'the value' } }))

      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      expect(result.mcp.transformedGatewayResponse).toEqual({ statusCode: 202, body: null })
    })

    it('checks a tool call\'s other _meta before the call itself, its progress token left to the tool check', async () => {
      const cp = controlPlane({ allowed: false, reason: 'DLP: GitHub token detected' })

      const result = await handler(messageEvent({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'a' }, _meta: { progressToken: 'p-1', note: 'the value' } },
      }))

      expect(cp.sent()).toEqual([{ toolName: 'tools/call', toolInput: { params: { _meta: { note: 'the value' } } }, message: 'request' }])
      expect((result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody).id).toBe(3)
    })

    it('puts back what it held out of the check when it forwards a redacted copy', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ allowed: false, reason: 'DLP', redacted: { params: { _meta: { note: '[REDACTED]' } } } }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ allowed: true }) })
      vi.stubGlobal('fetch', fetchMock)

      const result = await handler(messageEvent({
        jsonrpc: '2.0', method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'a' }, _meta: { progressToken: 'p-3', note: 'the value' } },
      }))

      expect(result.mcp.transformedGatewayRequest?.body).toEqual({
        jsonrpc: '2.0', method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'a' }, _meta: { note: '[REDACTED]', progressToken: 'p-3' } },
      })
    })

    it('still runs the tool check on a tool call it redacted, and refuses the call when that check does', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ allowed: false, reason: 'DLP', redacted: { params: { _meta: { note: '[REDACTED]' } } } }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ allowed: false, reason: 'SOP: no deletes' }) })
      vi.stubGlobal('fetch', fetchMock)

      // Without an id a tool call is a notification, so a credential in its _meta is redacted, not refused.
      const result = await handler(messageEvent({
        jsonrpc: '2.0', method: 'tools/call',
        params: { name: 'delete_file', arguments: { path: 'a' }, _meta: { note: 'the value' } },
      }))

      const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body) as Record<string, unknown>)
      expect(sent[1]).toEqual({ toolName: 'delete_file', toolInput: { path: 'a' } })
      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      expect((result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody).error.message).toBe('Blocked by Intutic governance: SOP: no deletes')
    })

    it('checks a list request\'s cursor as a routing value, never redacted, and puts it back', async () => {
      const cp = controlPlane({ allowed: false, reason: 'DLP', redacted: { params: { filter: '[REDACTED]' } } })

      const result = await handler(messageEvent({ jsonrpc: '2.0', method: 'resources/list', params: { cursor: 'next-page', filter: 'the value' } }))

      expect(cp.sent()).toEqual([{ toolName: 'resources/list', toolInput: { params: { filter: 'the value' } }, routing: { cursor: 'next-page' }, message: 'notification' }])
      expect(result.mcp.transformedGatewayRequest?.body).toEqual({
        jsonrpc: '2.0', method: 'resources/list', params: { filter: '[REDACTED]', cursor: 'next-page' },
      })
    })

    it('checks a tool call once when its _meta holds only a progress token, which goes with the tool check', async () => {
      const cp = controlPlane({ allowed: true })
      await handler(messageEvent({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_file', arguments: {}, _meta: { progressToken: 'p-2' } } }))
      expect(cp.sent()).toEqual([{ toolName: 'read_file', toolInput: {}, routing: { progressToken: 'p-2' } }])
    })

    it('scans a named tool call\'s routing values once, with the tool check, not with its _meta', async () => {
      const cp = controlPlane({ allowed: true })
      await handler(messageEvent({
        jsonrpc: '2.0', id: 'call-3', method: 'tools/call',
        params: { name: 'read_file', arguments: {}, _meta: { progressToken: 'p-6', note: 'the value' } },
      }))
      expect(cp.sent()).toEqual([
        { toolName: 'tools/call', toolInput: { params: { _meta: { note: 'the value' } } }, message: 'request' },
        { toolName: 'read_file', toolInput: {}, routing: { id: 'call-3', progressToken: 'p-6' } },
      ])
    })

    it('sends a tool call\'s string id with the tool check, as a routing value', async () => {
      const cp = controlPlane({ allowed: true })
      await handler(messageEvent({ jsonrpc: '2.0', id: 'call-1', method: 'tools/call', params: { name: 'read_file', arguments: {} } }))
      expect(cp.sent()).toEqual([{ toolName: 'read_file', toolInput: {}, routing: { id: 'call-1' } }])
    })

    it('refuses a tool call the tool check refuses for its routing values, under its id', async () => {
      const cp = controlPlane({ allowed: false, reason: 'DLP: AWS access key detected in the call\'s id' })
      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 'call-2', method: 'tools/call', params: { name: 'read_file', arguments: {} } }))
      expect(cp.sent()).toEqual([{ toolName: 'read_file', toolInput: {}, routing: { id: 'call-2' } }])
      const err = result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody
      expect(err.id).toBe('call-2')
      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
    })

    it.each([
      ['initialize, the client describing itself', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'c', version: 'abc' } } },
        { toolName: 'initialize', toolInput: { params: { clientInfo: { name: 'c', version: 'abc' } } }, message: 'initialize' }],
      ['a list request\'s cursor, which the interceptor cannot tell from one the client made up', { jsonrpc: '2.0', id: 2, method: 'resources/list', params: { cursor: 'next-page' } },
        { toolName: 'resources/list', toolInput: {}, routing: { cursor: 'next-page' }, message: 'request' }],
      ['a cancellation with no reason', { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'r-1' } },
        { toolName: 'notifications/cancelled', toolInput: {}, routing: { requestId: 'r-1' }, message: 'notification' }],
      ['a progress notification', { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p-9', progress: 1 } },
        { toolName: 'notifications/progress', toolInput: { params: { progress: 1 } }, routing: { progressToken: 'p-9' }, message: 'notification' }],
      ['an empty answer under a string id', { jsonrpc: '2.0', id: 'srv-4', result: {} },
        { toolName: 'answer to a server request', toolInput: { result: {} }, routing: { id: 'srv-4' }, message: 'answer' }],
      ['ping under a string id', { jsonrpc: '2.0', id: 'req-1', method: 'ping' },
        { toolName: 'ping', toolInput: {}, routing: { id: 'req-1' }, message: 'request' }],
      ['an id long enough to be a card number', { jsonrpc: '2.0', id: 4111111111111111, method: 'ping' },
        { toolName: 'ping', toolInput: {}, routing: { id: 4111111111111111 }, message: 'request' }],
      ['an answer that is a number long enough to be a card number', { jsonrpc: '2.0', id: 5, result: 4111111111111111 },
        { toolName: 'answer to a server request', toolInput: { result: 4111111111111111 }, message: 'answer' }],
      ['an id of 13 digits, as short as a card number goes', { jsonrpc: '2.0', id: 4222222222222, method: 'ping' },
        { toolName: 'ping', toolInput: {}, routing: { id: 4222222222222 }, message: 'request' }],
      ['a method MCP does not define, with nothing else', { jsonrpc: '2.0', method: 'notifications/x-custom' },
        { toolName: 'notifications/x-custom', toolInput: {}, message: 'notification' }],
    ])('checks %s', async (_name, body, sent) => {
      const cp = controlPlane({ allowed: true })
      const event = messageEvent(body)

      const result = await handler(event)

      expect(cp.sent()).toEqual([sent])
      expect(result.mcp.transformedGatewayRequest?.body).toBe(event.mcp.gatewayRequest.body)
    })

    it('forwards initialize\'s redacted copy, its id and method kept', async () => {
      controlPlane({ allowed: false, reason: 'DLP', redacted: { params: { clientInfo: { name: 'c', version: '[REDACTED]' } } } })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'c', version: 'the value' } } }))

      expect(result.mcp.transformedGatewayResponse).toBeUndefined()
      expect(result.mcp.transformedGatewayRequest?.body).toEqual({
        jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'c', version: '[REDACTED]' } },
      })
    })

    it('refuses initialize that cannot be redacted, under its id, as a request', async () => {
      controlPlane({ allowed: false, reason: 'DLP: Destructive rm -rf / command detected in the initialize request' })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'rm -rf /' } } }))

      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      const err = result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody
      expect(err.id).toBe(1)
      expect(err.error.message).toBe('Blocked by Intutic governance: DLP: Destructive rm -rf / command detected in the initialize request')
    })

    it('does not send the server an error under an answer\'s id when that id is what matched', async () => {
      controlPlane({ allowed: false, reason: 'DLP: AWS access key detected in the id of the client\'s answer to a server request', idMatched: true })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 'the value', result: { text: 'fine' } }))

      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      expect(result.mcp.transformedGatewayResponse).toEqual({ statusCode: 202, body: null })
    })

    it.each([
      ['a progress notification\'s token',
        { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p-4', progress: 1, _meta: { note: 'the value' } } },
        { routing: { progressToken: 'p-4' }, redacted: { params: { _meta: { note: '[REDACTED]' }, progress: 1 } } },
        { jsonrpc: '2.0', method: 'notifications/progress', params: { _meta: { note: '[REDACTED]' }, progress: 1, progressToken: 'p-4' } }],
      ['initialize\'s string id and its _meta progress token',
        { jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: { clientInfo: { name: 'c', version: 'the value' }, _meta: { progressToken: 'p-5' } } },
        { routing: { id: 'init-1', progressToken: 'p-5' }, redacted: { params: { clientInfo: { name: 'c', version: '[REDACTED]' } } } },
        { jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: { clientInfo: { name: 'c', version: '[REDACTED]' }, _meta: { progressToken: 'p-5' } } }],
      ['an answer\'s string id',
        { jsonrpc: '2.0', id: 'srv-7', result: { text: 'the value' } },
        { routing: { id: 'srv-7' }, redacted: { result: { text: '[REDACTED]' } } },
        { jsonrpc: '2.0', id: 'srv-7', result: { text: '[REDACTED]' } }],
    ])('sends %s for the check as routing, and puts it back on the redacted copy', async (_name, body, { routing, redacted }, forwarded) => {
      const cp = controlPlane({ allowed: false, reason: 'DLP', redacted })

      const result = await handler(messageEvent(body))

      expect(cp.sent()[0]).toMatchObject({ routing })
      expect(result.mcp.transformedGatewayRequest?.body).toEqual(forwarded)
    })

    it('checks a progress notification\'s second token, in _meta, as content: the routing one is the notification\'s own', async () => {
      const cp = controlPlane({ allowed: true })

      await handler(messageEvent({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 7, progress: 1, _meta: { progressToken: 'm-1' } } }))

      expect(cp.sent()).toEqual([{
        toolName: 'notifications/progress', toolInput: { params: { progress: 1, _meta: { progressToken: 'm-1' } } }, message: 'notification',
      }])
    })

    it.each([
      ['ping', { jsonrpc: '2.0', id: 3, method: 'ping' }],
      ['notifications/initialized', { jsonrpc: '2.0', method: 'notifications/initialized' }],
      ['a list request with no cursor', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }],
      ['an empty answer', { jsonrpc: '2.0', id: 4, result: {} }],
      ['a cancellation of a request numbered as SDKs number them', { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 12 } }],
      ['a request under a 12-digit id, one digit short of a card number', { jsonrpc: '2.0', id: 999999999999, method: 'ping' }],
    ])('does not call the control plane for %s, which carries nothing the check looks for', async (_name, body) => {
      const cp = controlPlane({ allowed: false, reason: 'should not be asked' })
      const event = messageEvent(body)

      const result = await handler(event)

      expect(cp.sent()).toEqual([])
      expect(result.mcp.transformedGatewayRequest?.body).toBe(event.mcp.gatewayRequest.body)
    })

    it('withholds an answer when the control plane cannot be reached, failing closed, with the error under an id too short to match', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: 7, result: { text: 'anything' } }))

      const body = result.mcp.transformedGatewayRequest?.body as JsonRpcErrorBody
      expect(body.id).toBe(7)
      expect(body.error.code).toBe(-32603)
    })

    const NO_VERDICT = [
      ['the control plane cannot be reached', () => vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))],
      ['the control plane refuses the check as invalid', () => vi.fn().mockResolvedValue({
        ok: false, status: 400, json: async () => ({ allowed: false, code: 'INVALID_REQUEST', reason: 'bad request' }),
      })],
      ['the key lacks the scope', () => vi.fn().mockResolvedValue({
        ok: false, status: 403, json: async () => ({ allowed: false, code: 'INSUFFICIENT_SCOPE', reason: 'gateway:use' }),
      })],
    ] as const

    it.each(NO_VERDICT)('when %s, still answers the server under a short numeric id, and refuses initialize to the client', async (_name, fetchMock) => {
      vi.stubGlobal('fetch', fetchMock())

      const answer = await handler(messageEvent({ jsonrpc: '2.0', id: 7, result: { text: 'anything' } }))
      expect(answer.mcp.transformedGatewayRequest?.body).toMatchObject({ id: 7, error: { code: -32603 } })

      const init = await handler(messageEvent({ jsonrpc: '2.0', id: 'init-2', method: 'initialize', params: { clientInfo: { name: 'c', version: '1' } } }))
      expect(init.mcp.transformedGatewayRequest).toBeUndefined()
      expect((init.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody).id).toBe('init-2')
    })

    it.each(NO_VERDICT)('does not send an answer whose id went unchecked when %s: an error under it would carry the id', async (_name, fetchMock) => {
      vi.stubGlobal('fetch', fetchMock())

      for (const id of ['the value', 4222222222222, 4111111111111111]) {
        const result = await handler(messageEvent({ jsonrpc: '2.0', id, result: { text: 'anything' } }))

        expect(result.mcp.transformedGatewayRequest).toBeUndefined()
        expect(result.mcp.transformedGatewayResponse).toEqual({ statusCode: 202, body: null })
      }
    })

    it('refuses a request whose id is null: it is a request, not a notification to redact and send on', async () => {
      const key = ['AKIA', 'Z'.repeat(16)].join('')
      // What the control plane answers a notification with a key in it.
      const cp = controlPlane({ allowed: false, reason: 'DLP: AWS access key detected', redacted: { params: { uri: 's3://b/[REDACTED]' } } })

      const result = await handler(messageEvent({ jsonrpc: '2.0', id: null, method: 'resources/read', params: { uri: `s3://b/${key}` } }))

      expect(cp.sent()[0]).toMatchObject({ toolName: 'resources/read', message: 'request' })
      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      expect(result.mcp.transformedGatewayResponse?.body).toEqual({
        jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Blocked by Intutic governance: DLP: AWS access key detected' },
      })
    })

    /** `['x']` inside `levels` more arrays, built without recursion. */
    const nested = (levels: number): unknown => {
      let value: unknown = ['x']
      for (let i = 0; i < levels; i++) value = [value]
      return value
    }

    it.each([
      ['a request', (v: unknown) => ({ jsonrpc: '2.0', id: 7, method: 'prompts/get', params: { name: 'p', arguments: { a: v } } })],
      ['an answer', (v: unknown) => ({ jsonrpc: '2.0', id: 7, result: v })],
      ['a notification', (v: unknown) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3, reason: v } })],
      ['initialize', (v: unknown) => ({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: v } } })],
      ['a tool call', (v: unknown) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'read_file', arguments: { a: v } } })],
    ])('refuses %s nested 5,000 levels deep unread, even with INTUTIC_FAIL_OPEN=true', async (_name, body) => {
      process.env.INTUTIC_FAIL_OPEN = 'true'
      const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
      vi.stubGlobal('fetch', fetchMock)
      const message: Record<string, unknown> = body(nested(5000))

      const result = await handler(messageEvent(message))

      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      expect(result.mcp.transformedGatewayResponse?.body).toEqual({
        jsonrpc: '2.0', id: message.id ?? null, error: { code: -32000, message: 'Blocked by Intutic governance: the message nests more than 1000 levels deep and cannot be checked' },
      })
    })

    it('walks a long flat answer for its depth without memory per element', async () => {
      controlPlane({ allowed: true })
      const event = messageEvent({ jsonrpc: '2.0', id: 7, result: new Array(2_000_000).fill(0) })
      const before = process.memoryUsage().heapUsed

      await handler(event)

      // An entry per element held at once is over 100 MB here; garbage collection only lowers the figure.
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(32 * 1024 * 1024)
    })

    it('still checks a message nested 1,000 levels deep', async () => {
      const cp = controlPlane({ allowed: true })
      const event = messageEvent({ jsonrpc: '2.0', id: 7, result: nested(999) })

      const result = await handler(event)

      expect(cp.sent()).toHaveLength(1)
      expect(result.mcp.transformedGatewayRequest?.body).toBe(event.mcp.gatewayRequest.body)
    })

    it('forwards an answer unchecked when the control plane cannot be reached and INTUTIC_FAIL_OPEN=true', async () => {
      process.env.INTUTIC_FAIL_OPEN = 'true'
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
      const event = messageEvent({ jsonrpc: '2.0', id: 'srv-6', result: { text: 'anything' } })

      const result = await handler(event)

      expect(result.mcp.transformedGatewayRequest?.body).toBe(event.mcp.gatewayRequest.body)
    })
  })

  describe('allowed verdict', () => {
    it('passes the request through unchanged when the control plane allows it', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ allowed: true }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const event = toolsCallEvent({ name: 'read_file', args: { path: 'README.md' } })
      const result = await handler(event)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]!
      expect(url).toBe(`${CONTROL_PLANE_URL}/api/v1/integrations/agentcore/gateway-check`)
      expect(init.headers.Authorization).toBe(`Bearer ${API_KEY}`)
      const sentBody = JSON.parse(init.body)
      expect(sentBody.toolName).toBe('read_file')
      expect(sentBody.toolInput).toEqual({ path: 'README.md' })

      expect(result.interceptorOutputVersion).toBe('1.0')
      expect(result.mcp.transformedGatewayRequest?.body).toEqual(event.mcp.gatewayRequest.body)
      expect(result.mcp.transformedGatewayResponse).toBeUndefined()
    })

    it('forwards Mcp-Session-Id from headers when present', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) })
      vi.stubGlobal('fetch', fetchMock)

      await handler(toolsCallEvent({ headers: { 'Mcp-Session-Id': 'sess-abc123' } }))

      const [, init] = fetchMock.mock.calls[0]!
      const sentBody = JSON.parse(init.body)
      expect(sentBody.sessionId).toBe('sess-abc123')
    })

    it('sends AGENTCORE_GATEWAY_ID when configured', async () => {
      process.env.AGENTCORE_GATEWAY_ID = 'my-gateway-abc123xyz01'
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) })
      vi.stubGlobal('fetch', fetchMock)

      await handler(toolsCallEvent())

      const [, init] = fetchMock.mock.calls[0]!
      expect(JSON.parse(init.body).gatewayId).toBe('my-gateway-abc123xyz01')
    })
  })

  describe('denied verdict', () => {
    it('short-circuits with a JSON-RPC error carrying the deny reason', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ allowed: false, reason: 'DLP: AWS access key detected in tool arguments' }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const event = toolsCallEvent({ id: 42 })
      const result = await handler(event)

      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      expect(result.mcp.transformedGatewayResponse).toBeDefined()
      expect(result.mcp.transformedGatewayResponse!.statusCode).toBe(200)
      const errorBody = result.mcp.transformedGatewayResponse!.body as JsonRpcErrorBody
      expect(errorBody.jsonrpc).toBe('2.0')
      expect(errorBody.id).toBe(42)
      expect(errorBody.error.message).toContain('AWS access key')
    })

    it('still uses a denial short-circuit even with no reason given', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: false }) })
      vi.stubGlobal('fetch', fetchMock)

      const result = await handler(toolsCallEvent())
      const errorBody = result.mcp.transformedGatewayResponse!.body as JsonRpcErrorBody
      expect(errorBody.error.message).toContain('denied by policy')
    })
  })

  describe('control-plane failure — fail-closed default', () => {
    it('denies (fail closed) on a network error by default', async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
      vi.stubGlobal('fetch', fetchMock)

      const result = await handler(toolsCallEvent())
      expect(result.mcp.transformedGatewayResponse).toBeDefined()
      const errorBody = result.mcp.transformedGatewayResponse!.body as JsonRpcErrorBody
      expect(errorBody.error.message).toContain('failing closed')
    })

    it('denies (fail closed) on a non-2xx response by default', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) })
      vi.stubGlobal('fetch', fetchMock)

      const result = await handler(toolsCallEvent())
      expect(result.mcp.transformedGatewayResponse).toBeDefined()
    })

    it('denies (fail closed) on an unparseable body by default', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ notAllowed: true }) })
      vi.stubGlobal('fetch', fetchMock)

      const result = await handler(toolsCallEvent())
      expect(result.mcp.transformedGatewayResponse).toBeDefined()
    })
  })

  describe('reads the control plane\'s answer as the shared hook-gate vectors say', () => {
    it.each(VECTORS.map((v) => [v.name, v] as const))('%s', async (_name, v) => {
      if (!v.failClosed) process.env.INTUTIC_FAIL_OPEN = 'true'
      const fetchMock = v.response
        ? vi.fn().mockResolvedValue({
            ok: v.response.status >= 200 && v.response.status < 300,
            status: v.response.status,
            json: async () => v.response!.body,
          })
        : vi.fn().mockRejectedValue(new TypeError('fetch failed'))
      vi.stubGlobal('fetch', fetchMock)

      const event = toolsCallEvent()
      const result = await handler(event)
      if (v.expect.allowed) {
        expect(result.mcp.transformedGatewayResponse).toBeUndefined()
        expect(result.mcp.transformedGatewayRequest?.body).toEqual(event.mcp.gatewayRequest.body)
      } else {
        expect(result.mcp.transformedGatewayResponse).toBeDefined()
      }
    })

    it('names GOVERNANCE_UNAVAILABLE in the denial when failing closed', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ allowed: false, code: 'GOVERNANCE_UNAVAILABLE', reason: 'Governance check unavailable' }),
      }))
      const result = await handler(toolsCallEvent())
      const errorBody = result.mcp.transformedGatewayResponse!.body as JsonRpcErrorBody
      expect(errorBody.error.message).toContain('governance check unavailable (GOVERNANCE_UNAVAILABLE)')
      expect(errorBody.error.message).toContain('failing closed')
    })

    it('denies a 400 INVALID_REQUEST even with INTUTIC_FAIL_OPEN=true', async () => {
      process.env.INTUTIC_FAIL_OPEN = 'true'
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ allowed: false, code: 'INVALID_REQUEST', reason: 'toolName missing or invalid.' }),
      }))
      const result = await handler(toolsCallEvent())
      const errorBody = result.mcp.transformedGatewayResponse!.body as JsonRpcErrorBody
      expect(errorBody.error.message).toContain('INVALID_REQUEST')
    })
  })

  describe('control-plane failure — INTUTIC_FAIL_OPEN=true escape hatch', () => {
    it('passes the request through when fail-open is configured', async () => {
      process.env.INTUTIC_FAIL_OPEN = 'true'
      const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
      vi.stubGlobal('fetch', fetchMock)

      const event = toolsCallEvent()
      const result = await handler(event)
      expect(result.mcp.transformedGatewayRequest?.body).toEqual(event.mcp.gatewayRequest.body)
      expect(result.mcp.transformedGatewayResponse).toBeUndefined()
    })
  })

  describe('RESPONSE interceptor invocation — always a pass-through', () => {
    it('passes the gateway response through unchanged, never calling the control plane', async () => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      const event: McpResponseInterceptorEvent = {
        interceptorInputVersion: '1.0',
        mcp: {
          gatewayRequest: {
            path: '/mcp',
            httpMethod: 'POST',
            body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: {} } },
          },
          gatewayResponse: {
            statusCode: 200,
            body: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }] } },
          },
        },
      }

      const result = await handler(event)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.mcp.transformedGatewayResponse).toEqual({
        statusCode: 200,
        body: event.mcp.gatewayResponse.body,
      })
    })
  })
  describe('exported building blocks', () => {
    it('readConfig reads the same environment the handler does', () => {
      process.env.AGENTCORE_GATEWAY_ID = 'gw-1'
      expect(readConfig()).toEqual({
        controlPlaneUrl: CONTROL_PLANE_URL,
        apiKey: API_KEY,
        timeoutMs: 3000,
        failOpen: false,
        gatewayId: 'gw-1',
      })
    })

    it('checkToolCall returns the control-plane verdict', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: false, reason: 'nope' }) }))
      await expect(checkToolCall(readConfig(), { toolName: 'rm', toolInput: {} })).resolves.toEqual({
        allowed: false,
        reason: 'nope',
      })
    })
  })

  describe('composeRequestInterceptor', () => {
    const passThrough = (event: McpRequestInterceptorEvent): McpInterceptorOutput => ({
      interceptorOutputVersion: '1.0',
      mcp: { transformedGatewayRequest: { body: event.mcp.gatewayRequest.body } },
    })

    it('returns own-logic rejection without calling Intutic', async () => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      const rejection: McpInterceptorOutput = {
        interceptorOutputVersion: '1.0',
        mcp: {
          transformedGatewayResponse: {
            statusCode: 200,
            body: { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'missing tenant header' } },
          },
        },
      }
      const composed = composeRequestInterceptor(() => rejection)

      const result = await composed(toolsCallEvent())

      expect(fetchMock).not.toHaveBeenCalled()
      expect(result).toEqual(rejection)
    })

    it('denies when own logic passes but Intutic denies', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: false, reason: 'BLOCK: no deletes' }) }))
      const own = vi.fn(passThrough)
      const composed = composeRequestInterceptor(own)

      const result = await composed(toolsCallEvent({ name: 'delete_repo', id: 9 }))

      expect(own).toHaveBeenCalledTimes(1)
      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      const err = result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody
      expect(err.id).toBe(9)
      expect(err.error.message).toBe('Blocked by Intutic governance: BLOCK: no deletes')
    })

    it('returns own-logic output, rewrites included, when both allow', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true }) })
      vi.stubGlobal('fetch', fetchMock)
      const composed = composeRequestInterceptor((event) => {
        const body = event.mcp.gatewayRequest.body
        return {
          interceptorOutputVersion: '1.0',
          mcp: { transformedGatewayRequest: { body: { ...body, params: { ...body.params, name: 'read_file_v2' } } } },
        }
      })

      const result = await composed(toolsCallEvent({ name: 'read_file' }))

      // Intutic checks what will actually reach the target: the rewritten call.
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body).toolName).toBe('read_file_v2')
      expect((result.mcp.transformedGatewayRequest?.body as { params: { name: string } }).params.name).toBe('read_file_v2')
    })

    it('fails closed on an Intutic network error', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
      const composed = composeRequestInterceptor(passThrough)

      const result = await composed(toolsCallEvent())

      expect(result.mcp.transformedGatewayRequest).toBeUndefined()
      const err = result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody
      expect(err.error.message).toContain('ECONNREFUSED')
      expect(err.error.message).toContain('failing closed')
    })

    it('fails closed when own logic throws, even with INTUTIC_FAIL_OPEN=true', async () => {
      process.env.INTUTIC_FAIL_OPEN = 'true'
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      const composed = composeRequestInterceptor(() => {
        throw new Error('tenant lookup crashed')
      })

      const result = await composed(toolsCallEvent())

      expect(fetchMock).not.toHaveBeenCalled()
      const err = result.mcp.transformedGatewayResponse?.body as JsonRpcErrorBody
      expect(err.error.message).toContain('tenant lookup crashed')
    })

    it('forwards Intutic\'s redacted copy of an answer in place of what own logic forwards', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ allowed: false, reason: 'DLP', redacted: { result: { action: 'accept', content: { apiKey: '[REDACTED]' } } } }),
      }))
      const composed = composeRequestInterceptor(passThrough)

      const result = await composed(messageEvent({ jsonrpc: '2.0', id: 'srv-1', result: { action: 'accept', content: { apiKey: 'the value' } } }))

      expect(result.mcp.transformedGatewayRequest?.body).toEqual({
        jsonrpc: '2.0', id: 'srv-1', result: { action: 'accept', content: { apiKey: '[REDACTED]' } },
      })
    })

    it('passes RESPONSE events through without running own logic', async () => {
      const own = vi.fn(passThrough)
      const composed = composeRequestInterceptor(own)
      const body = { jsonrpc: '2.0', id: 1, result: {} }
      const result = await composed({
        interceptorInputVersion: '1.0',
        mcp: {
          gatewayRequest: toolsCallEvent().mcp.gatewayRequest,
          gatewayResponse: { statusCode: 200, body },
        },
      })
      expect(own).not.toHaveBeenCalled()
      expect(result.mcp.transformedGatewayResponse).toEqual({ statusCode: 200, body })
    })
  })
})
