/**
 * handler.ts — the AgentCore Gateway REQUEST interceptor Lambda handler.
 *
 * Deployed as a Gateway REQUEST interceptor (see
 * apps/docs/integrations/agentcore.md for the `create-gateway`/
 * `update-gateway` `--interceptor-configurations` walkthrough). AWS invokes
 * this function synchronously, once per gateway request, before the gateway
 * calls the real MCP target — see types.ts's module doc for the exact event/
 * response shapes this file implements, confirmed against AWS's current
 * devguide.
 *
 * # What gets governed, and what deliberately passes through unchanged
 *
 * A `tools/call` gets the full check: DLP, SOP `BLOCK:` rules, guardrails.
 *
 * What else the client sends a server gets the DLP scan alone, its
 * credential and destructive-command patterns and the workspace's PII
 * detectors (`message` on the gateway-check request): a request's parameters
 * (a `resources/read` URI, a prompt's arguments, a tool call's `_meta`), the
 * client's answer to a server's own request (sampling, elicitation, roots), a
 * notification, and `initialize` (the client describing itself). A request
 * that matches is refused, as a tool call is. An answer, a notification or
 * `initialize` goes on with each match replaced, as the MCP proxy does; one
 * that carries a destructive command, or cannot be redacted, is withheld: an
 * answer replaced by an error so the server is not left waiting, a
 * notification not sent, `initialize` refused. AWS does not document whether
 * the gateway hands answers and notifications to this interceptor; when it
 * does, they are checked.
 *
 * What routes a message is checked too (`routing`): its method, its id, a
 * list request's `cursor`, a `progressToken`, the `requestId` a cancellation
 * names. It is never redacted, since a redacted value routes nowhere: a match
 * keeps the whole message back, and an answer whose own id matched gets no
 * error, which would carry the id to the server. This interceptor sees
 * requests only and keeps nothing between them, so unlike the MCP proxy it
 * cannot tell a cursor or token the server handed out from one the client
 * made up: it checks them all. A message is not sent for the check when all
 * it carries is a method MCP defines, numbers too short for a card number and
 * empty members. A `tools/call` missing `params.name` gets this check alone,
 * then passes through for the target or the gateway's own JSON-RPC
 * validation to answer. A body that is not one JSON-RPC message (a batch, a
 * bare value, a `method` or `id` of the wrong type) is refused, and so is a
 * message nested too deep to check, whatever `INTUTIC_FAIL_OPEN` says.
 *
 * # Fail-open vs fail-closed on a control-plane failure
 *
 * Defaults to FAIL CLOSED (deny) when the control-plane call itself fails —
 * times out, network-errors, returns a non-2xx/unparseable body, or answers
 * `GOVERNANCE_UNAVAILABLE` because one of its own checks could not run — as
 * `/api/v1/hook-gate` and the gate SDKs do. A 400 (`INVALID_REQUEST`) is a
 * denial whatever `INTUTIC_FAIL_OPEN` says: the request is wrong, not the
 * control plane down. So is a 403 `INSUFFICIENT_SCOPE`: the key lacks the
 * `gateway:use` scope the route needs, a fault in its configuration. A shadow-mode workspace's degraded allow is an allow. A Gateway an operator explicitly
 * wired an interceptor onto is a production governance boundary — see
 * apps/docs/integrations/agentcore.md for the reasoning and the
 * `INTUTIC_FAIL_OPEN=true` escape hatch for operators who have judged their
 * own uptime requirements differently.
 *
 * # Both interception points share this file, matching AWS's own reference
 * pass-through example (gateway-interceptors-examples.html): a REQUEST
 * event never carries `mcp.gatewayResponse`, a RESPONSE event always does —
 * that presence check is the documented discriminator. This Lambda's own
 * `interceptionPoints` config (see the docs walkthrough) attaches it as
 * REQUEST only; `handleResponseInterceptor` exists so an operator who
 * mistakenly (or deliberately, to compose custom response-side logic)
 * attaches the SAME Lambda ARN to the RESPONSE slot gets an honest
 * pass-through rather than a runtime crash on an unhandled event shape.
 *
 * @module
 */

import type {
  McpInterceptorEvent,
  McpInterceptorOutput,
  McpRequestInterceptorEvent,
  McpResponseInterceptorEvent,
  McpToolsCallBody,
  JsonRpcErrorBody,
} from './types.js'

// ─── Configuration (env vars — see apps/docs/integrations/agentcore.md) ───

export interface InterceptorConfig {
  /** e.g. https://your-intutic-control-plane.example.com */
  controlPlaneUrl: string
  /** A workspace virtual key (`vk_...`), sent as `Authorization: Bearer`. */
  apiKey: string
  /** Milliseconds before the control-plane call is treated as a failure. Default 3000. */
  timeoutMs: number
  /** Verdict on a control-plane call failure. Default false (fail CLOSED). */
  failOpen: boolean
  /** Optional — attached to the request for control-plane log correlation only. */
  gatewayId?: string
}

/**
 * Reads the Lambda's configuration from its environment. Exported for an
 * operator composing their own interceptor (see
 * {@link composeRequestInterceptor}); throws when a required variable is
 * missing, so a misconfigured Lambda fails loudly on its first invocation.
 */
export function readConfig(): InterceptorConfig {
  const controlPlaneUrl = process.env.INTUTIC_CONTROL_PLANE_URL
  const apiKey = process.env.INTUTIC_API_KEY
  if (!controlPlaneUrl) throw new Error('INTUTIC_CONTROL_PLANE_URL is not configured')
  if (!apiKey) throw new Error('INTUTIC_API_KEY is not configured')

  return {
    controlPlaneUrl: controlPlaneUrl.replace(/\/+$/, ''),
    apiKey,
    timeoutMs: Number(process.env.INTUTIC_TIMEOUT_MS ?? 3000),
    failOpen: process.env.INTUTIC_FAIL_OPEN === 'true',
    gatewayId: process.env.AGENTCORE_GATEWAY_ID,
  }
}

export interface GatewayCheckResponse {
  allowed: boolean
  reason?: string
  /** `GOVERNANCE_UNAVAILABLE` on a shadow workspace's degraded allow; `INVALID_REQUEST` on a 400; `INSUFFICIENT_SCOPE` for a key without the scope. */
  code?: string
  degraded?: boolean
  /** For an answer, notification or `initialize` that matched: its content with each match replaced. */
  redacted?: unknown
  /** The message's own id is what matched, so no error goes back under it. */
  idMatched?: boolean
}

/** The control plane's code for a call whose checks could not run. */
const GOVERNANCE_UNAVAILABLE = 'GOVERNANCE_UNAVAILABLE'

/** The control plane's code for a key without a scope the route needs (`requiredScopes`). */
const INSUFFICIENT_SCOPE = 'INSUFFICIENT_SCOPE'

/**
 * Call `POST /api/v1/integrations/agentcore/gateway-check`
 * for a verdict.
 *
 * Never throws for an ordinary "the call was denied" outcome, nor for a 400
 * (`INVALID_REQUEST`) or a 403 `INSUFFICIENT_SCOPE`, both returned as a
 * denial — only for a genuine failure to
 * get a verdict (network error, timeout, non-2xx, unparseable body, or
 * `GOVERNANCE_UNAVAILABLE`), which the caller maps to `config.failOpen`.
 */
export async function checkToolCall(
  config: InterceptorConfig,
  args: { toolName: string; toolInput: unknown; sessionId?: string; message?: SentKind; routing?: Routing },
): Promise<GatewayCheckResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)

  try {
    const res = await fetch(`${config.controlPlaneUrl}/api/v1/integrations/agentcore/gateway-check`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        toolName: args.toolName,
        toolInput: args.toolInput,
        sessionId: args.sessionId,
        gatewayId: config.gatewayId,
        message: args.message,
        routing: args.routing !== undefined && Object.keys(args.routing).length > 0 ? args.routing : undefined,
      }),
      signal: controller.signal,
    })

    if (!res.ok) {
      const errorBody = (await res.json().catch(() => null)) as
        | { code?: unknown; reason?: unknown; detail?: unknown; requiredScopes?: unknown }
        | null
      if (res.status === 400) {
        const why = typeof errorBody?.reason === 'string' ? errorBody.reason : 'HTTP 400'
        return { allowed: false, code: 'INVALID_REQUEST', reason: `the control plane rejected the request (INVALID_REQUEST): ${why}` }
      }
      if (errorBody?.code === INSUFFICIENT_SCOPE) {
        const scopes = Array.isArray(errorBody.requiredScopes) ? errorBody.requiredScopes.filter((s) => typeof s === 'string') : []
        const needs = scopes.length > 0 ? `it needs the ${scopes.join(' or ')} scope` : 'it lacks a scope it needs'
        const detail = typeof errorBody.detail === 'string' ? ` — ${errorBody.detail}` : ''
        return { allowed: false, code: INSUFFICIENT_SCOPE, reason: `the control plane refused the API key (${INSUFFICIENT_SCOPE}): ${needs}${detail}` }
      }
      if (errorBody?.code === GOVERNANCE_UNAVAILABLE) {
        throw new Error(`governance check unavailable (${GOVERNANCE_UNAVAILABLE})`)
      }
      throw new Error(`gateway-check returned HTTP ${res.status}`)
    }

    const body = (await res.json()) as unknown
    if (
      typeof body !== 'object' ||
      body === null ||
      typeof (body as { allowed?: unknown }).allowed !== 'boolean'
    ) {
      throw new Error('gateway-check returned an unparseable body')
    }
    const verdict = body as GatewayCheckResponse
    if (!verdict.allowed && verdict.code === GOVERNANCE_UNAVAILABLE) {
      throw new Error(`governance check unavailable (${GOVERNANCE_UNAVAILABLE})`)
    }
    return verdict
  } finally {
    clearTimeout(timer)
  }
}

/** A pass-through REQUEST output: the original body, unchanged. */
function passThroughRequest(body: unknown): McpInterceptorOutput {
  return { interceptorOutputVersion: '1.0', mcp: { transformedGatewayRequest: { body } } }
}

/** A denial short-circuit: the gateway returns this JSON-RPC error to the caller without ever calling the target. */
function denyResponse(id: number | string | null | undefined, reason: string): McpInterceptorOutput {
  const errorBody: JsonRpcErrorBody = {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32000, message: `Blocked by Intutic governance: ${reason}` },
  }
  return {
    interceptorOutputVersion: '1.0',
    mcp: { transformedGatewayResponse: { statusCode: 200, body: errorBody } },
  }
}

function isToolsCall(body: McpRequestBody): body is McpRequestBody & McpToolsCallBody {
  return body.method === 'tools/call'
}

type McpRequestBody = McpRequestInterceptorEvent['mcp']['gatewayRequest']['body']

/** What kind of client message the gateway check scans without the tool rules. */
type SentKind = 'request' | 'answer' | 'notification' | 'initialize'

/** What routes a message, sent for the check as `routing`. */
type Routing = Partial<Record<'id' | 'cursor' | 'progressToken' | 'requestId', unknown>>

/**
 * The methods MCP (revision 2025-06-18) defines for a client to send. None of these names can
 * match a pattern or detector, so a message that carries nothing else the
 * check looks for is not sent for it; any other method is.
 */
const MCP_CLIENT_METHODS = new Set([
  'initialize', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/templates/list', 'resources/read',
  'resources/subscribe', 'resources/unsubscribe', 'prompts/list', 'prompts/get', 'completion/complete', 'logging/setLevel',
  'notifications/initialized', 'notifications/cancelled', 'notifications/progress', 'notifications/roots/list_changed',
])

/**
 * The `params` member that routes a notification, held out of the scan: the
 * token of the progress it reports, the id of the request it cancels.
 */
const ROUTING = new Map<string, keyof Routing>([['notifications/progress', 'progressToken'], ['notifications/cancelled', 'requestId']])

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * One JSON-RPC message as MCP sends it: an object with `jsonrpc: "2.0"`, a
 * `method` that is a string if present, and an `id` that is a string, a number
 * or null if present. Anything else, a batch included, is refused unread.
 */
function isEnvelope(body: unknown): body is McpRequestBody {
  if (!isRecord(body) || body.jsonrpc !== '2.0') return false
  const { method, id } = body
  return (method === undefined || typeof method === 'string')
    && (id === undefined || id === null || typeof id === 'string' || typeof id === 'number')
}

/**
 * Deeper than any MCP message nests, and well short of where a recursive walk
 * on the way to the target overflows the stack: this file's own, and
 * `JSON.stringify` on Node 22, the Lambda runtime's included, near 5,000 levels.
 */
const MAX_DEPTH = 1000

/**
 * Whether a message nests objects and arrays more than {@link MAX_DEPTH} levels
 * inside it, walked without recursion: one iterator per open level, so what it
 * holds grows with the depth, not the size.
 */
function nestedTooDeep(message: unknown): boolean {
  const open: Array<Iterator<unknown>> = []
  const enter = (v: unknown): boolean => {
    if (typeof v === 'object' && v !== null) open.push((Array.isArray(v) ? v : Object.values(v))[Symbol.iterator]())
    return open.length - 1 > MAX_DEPTH
  }
  if (enter(message)) return true
  while (open.length > 0) {
    const next = open[open.length - 1].next()
    if (next.done === true) open.pop()
    else if (enter(next.value)) return true
  }
  return false
}

/**
 * Whether `value` holds what the check could match: a string anywhere, object
 * keys included, or a number of 13 digits or more, as long as the shortest
 * card number. Nothing else a pattern or detector finds is written without a
 * letter or a separator; a shorter number's fraction is glued to it by `.`,
 * which the detectors do not take for a boundary.
 */
function mayMatch(value: unknown): boolean {
  if (typeof value === 'string') return true
  if (typeof value === 'number') return Math.abs(value) >= 1e12
  if (Array.isArray(value)) return value.some(mayMatch)
  return isRecord(value) && Object.keys(value).length > 0
}

/** Whether a message's members may carry a match: any member but `params`, `result` or `error` does, by its name. */
function carriesText(members: Record<string, unknown>): boolean {
  return Object.entries(members).some(([key, value]) => !['params', 'result', 'error'].includes(key) || mayMatch(value))
}

/**
 * What a client message carries for the DLP check — every member but
 * `jsonrpc`, `id` and `method`, less the `params` members that route it or
 * that the tool check covers — its routing values, which the check scans and
 * never redacts (those {@link mayMatch} admits), and how to put a redacted
 * copy back in its place, the members held out restored.
 */
function sentContent(body: McpRequestBody): {
  kind: SentKind
  label: string
  content: Record<string, unknown>
  routing: Routing
  put: (redacted: unknown) => McpRequestBody
} {
  const { jsonrpc, id, method, ...members } = body
  const kind: SentKind = method === undefined ? 'answer'
    : id === undefined ? 'notification'
      : method === 'initialize' ? 'initialize' : 'request'
  const params = members.params
  const held: Record<string, unknown> = {}
  const routing: Routing = {}
  const route = (key: keyof Routing, value: unknown): void => {
    if (mayMatch(value)) routing[key] = value
  }
  route('id', id)
  let progressToken: { value: unknown } | undefined
  if (method !== undefined && isRecord(params)) {
    const scanned: Record<string, unknown> = { ...params }
    const hold = (key: string): boolean => {
      if (!Object.hasOwn(scanned, key)) return false
      held[key] = scanned[key]
      delete scanned[key]
      return true
    }
    const routingKey = ROUTING.get(method)
    if (routingKey !== undefined && hold(routingKey)) route(routingKey, held[routingKey])
    // A cursor goes back as the server wrote it; a redacted one would break paging.
    if (method.endsWith('/list') && hold('cursor')) route('cursor', held.cursor)
    // The tool check covers these when it runs, which it does only for a named tool.
    if (method === 'tools/call' && typeof scanned.name === 'string') {
      hold('name')
      hold('arguments')
    }
    // One token per message is routing; another, in a progress notification's
    // `_meta`, is checked and redacted as content.
    if (isRecord(scanned._meta) && Object.hasOwn(scanned._meta, 'progressToken') && !Object.hasOwn(held, 'progressToken')) {
      const { progressToken: token, ...meta } = scanned._meta
      progressToken = { value: token }
      route('progressToken', token)
      if (Object.keys(meta).length > 0) scanned._meta = meta
      else delete scanned._meta
    }
    if (Object.keys(scanned).length > 0) members.params = scanned
    else delete members.params
  }
  return {
    kind,
    label: method ?? 'answer to a server request',
    content: members,
    routing,
    put: (redacted) => {
      const out: Record<string, unknown> = isRecord(redacted) ? { ...redacted } : {}
      if (method !== undefined && isRecord(params)) {
        const restored: Record<string, unknown> = { ...(isRecord(out.params) ? out.params : {}), ...held }
        if (progressToken !== undefined) restored._meta = { ...(isRecord(restored._meta) ? restored._meta : {}), progressToken: progressToken.value }
        out.params = restored
      }
      return { ...out, jsonrpc, ...(id === undefined ? {} : { id }), ...(method === undefined ? {} : { method }) } as McpRequestBody
    },
  }
}

/**
 * The DLP check of what a client message carries besides a tool call's
 * arguments. Undefined when it may go on unchanged; otherwise what to return
 * instead: a request's refusal, a redacted copy, or, when there is none, the
 * message withheld.
 */
async function checkSent(
  config: InterceptorConfig,
  body: McpRequestBody,
  sessionId: string | undefined,
): Promise<McpInterceptorOutput | undefined> {
  const sent = sentContent(body)
  const { method } = body
  // A named tool call's routing values go with its tool check; this check is
  // for what else it carries.
  const named = method === 'tools/call' && isRecord(body.params) && typeof body.params.name === 'string'
  const due = named
    ? carriesText(sent.content)
    : (method !== undefined && !MCP_CLIENT_METHODS.has(method)) || Object.keys(sent.routing).length > 0 || carriesText(sent.content)
  if (!due) return undefined
  let verdict: GatewayCheckResponse
  // Whether the control plane scanned the message: not when the call failed,
  // or was refused for the request itself (`code`, a 400 or a missing scope).
  let scanned = true
  try {
    verdict = await checkToolCall(config, { toolName: sent.label, toolInput: sent.content, sessionId, message: sent.kind, routing: named ? undefined : sent.routing })
  } catch (err) {
    if (config.failOpen) return undefined
    scanned = false
    verdict = { allowed: false, reason: `Intutic governance check failed (${err instanceof Error ? err.message : String(err)}) — failing closed` }
  }
  if (verdict.allowed) return undefined
  if (verdict.code !== undefined) scanned = false
  const reason = verdict.reason ?? 'denied by policy'
  if (sent.kind === 'request') return denyResponse(body.id, reason)
  if (verdict.redacted !== undefined) return passThroughRequest(sent.put(verdict.redacted))
  // The client is waiting on its initialize, as on any request.
  if (sent.kind === 'initialize') return denyResponse(body.id, reason)
  // An answer whose own id matched, or was never checked, gets no error,
  // which would carry the id to the server; the server is left to time its
  // request out. An id too short to match anything goes back with the error.
  if (sent.kind === 'notification' || verdict.idMatched === true || (!scanned && Object.hasOwn(sent.routing, 'id'))) {
    // Not sent: the gateway answers the client's POST itself, as a server accepts a notification.
    return { interceptorOutputVersion: '1.0', mcp: { transformedGatewayResponse: { statusCode: 202, body: null } } }
  }
  // The server gets an error in place of the answer, so it is not left
  // waiting, and is not told what matched: it is who the value is kept from.
  const withheld: JsonRpcErrorBody = {
    jsonrpc: '2.0',
    id: body.id ?? null,
    error: { code: -32603, message: '[Intutic Governance] The client\'s answer was withheld.' },
  }
  return passThroughRequest(withheld)
}

async function handleRequestInterceptor(
  event: McpRequestInterceptorEvent,
  config: InterceptorConfig,
): Promise<McpInterceptorOutput> {
  const { body, headers } = event.mcp.gatewayRequest
  // Only present when the gateway's `passRequestHeaders` interceptor config
  // is enabled (see types.ts's module doc) — absent otherwise, and that is
  // fine: sessionId is a correlation aid for control-plane logging, never
  // part of the allow/deny decision itself.
  const sessionId = headers?.['Mcp-Session-Id']

  // A batch or a malformed message: what it carries cannot be told apart, so
  // none of it goes on unchecked.
  if (!isEnvelope(body)) return denyResponse(null, 'the request body is not a single JSON-RPC message')
  // Unreadable, not the control plane down, so `INTUTIC_FAIL_OPEN` does not apply.
  if (nestedTooDeep(body)) return denyResponse(body.id, `the message nests more than ${MAX_DEPTH} levels deep and cannot be checked`)

  const sentVerdict = await checkSent(config, body, sessionId)
  if (sentVerdict?.mcp.transformedGatewayResponse) return sentVerdict
  // What goes on: the message, or the copy the credential check redacted. A
  // tool call's own check still applies to that copy.
  const forwarded = (sentVerdict?.mcp.transformedGatewayRequest?.body ?? body) as McpRequestBody

  if (!isToolsCall(forwarded) || typeof forwarded.params?.name !== 'string') {
    // Not a tool call (or malformed one) — nothing more for this gate to decide.
    return passThroughRequest(forwarded)
  }

  const toolName = forwarded.params.name
  const toolInput = forwarded.params.arguments
  // Its id and progress token, which the tool check scans with its name.
  const { routing } = sentContent(forwarded)

  try {
    const verdict = await checkToolCall(config, { toolName, toolInput, sessionId, routing })
    if (verdict.allowed) return passThroughRequest(forwarded)
    return denyResponse(forwarded.id, verdict.reason ?? 'denied by policy')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (config.failOpen) {
      return passThroughRequest(forwarded)
    }
    return denyResponse(forwarded.id, `Intutic governance check failed (${message}) — failing closed`)
  }
}

/**
 * RESPONSE-interceptor path — see this module's doc for why it exists.
 * Always a pass-through: this Lambda's job is the pre-execution veto, and it
 * has already run (or been bypassed by a short-circuit) on the REQUEST side.
 */
function handleResponseInterceptor(event: McpResponseInterceptorEvent): McpInterceptorOutput {
  const { gatewayResponse } = event.mcp
  return {
    interceptorOutputVersion: '1.0',
    mcp: {
      transformedGatewayResponse: {
        statusCode: gatewayResponse.statusCode,
        body: gatewayResponse.body,
      },
    },
  }
}

/**
 * Your own REQUEST-interceptor logic, for {@link composeRequestInterceptor}.
 * Return `transformedGatewayRequest` to let the call continue (optionally
 * with a rewritten body), or `transformedGatewayResponse` to answer or reject
 * it yourself.
 */
export type RequestInterceptorLogic = (
  event: McpRequestInterceptorEvent,
) => McpInterceptorOutput | Promise<McpInterceptorOutput>

/**
 * Composes an operator's own REQUEST-interceptor logic with Intutic's check
 * into ONE Lambda handler. A gateway takes at most one REQUEST interceptor
 * (see apps/docs/integrations/agentcore.md), so two cannot be attached side
 * by side.
 *
 * Order and outcomes:
 *
 * 1. `ownLogic` runs first. If it short-circuits
 *    (`transformedGatewayResponse`), that answer is returned as-is and
 *    Intutic is never called.
 * 2. Otherwise Intutic checks the body `ownLogic` forwards, which may be a
 *    rewrite of the original, because that is what reaches the target. The
 *    check is the one {@link handler} runs.
 * 3. Allowed: `ownLogic`'s output is returned unchanged. Denied: the Intutic
 *    denial is returned instead. Redacted (an answer, a notification or
 *    `initialize` that carried a credential or personal data): Intutic's
 *    copy of the forwarded body, with each match replaced, or the message
 *    withheld, is returned instead.
 * 4. A control-plane failure follows `INTUTIC_FAIL_OPEN` (closed by default),
 *    exactly as {@link handler} does. If `ownLogic` THROWS, the call is denied
 *    regardless of that flag: the flag is about Intutic's availability, and
 *    letting an unchecked call through because the operator's own code
 *    crashed would be failing open on someone else's behalf.
 *
 * RESPONSE events pass through unchanged, as in {@link handler}.
 */
export function composeRequestInterceptor(
  ownLogic: RequestInterceptorLogic,
): (event: McpInterceptorEvent) => Promise<McpInterceptorOutput> {
  return async (event) => {
    const config = readConfig()

    if ('gatewayResponse' in event.mcp && event.mcp.gatewayResponse != null) {
      return handleResponseInterceptor(event as McpResponseInterceptorEvent)
    }
    const requestEvent = event as McpRequestInterceptorEvent

    let own: McpInterceptorOutput
    try {
      own = await ownLogic(requestEvent)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return denyResponse(
        requestEvent.mcp.gatewayRequest.body.id,
        `custom interceptor logic failed (${message}) — failing closed`,
      )
    }
    if (own.mcp.transformedGatewayResponse) return own

    const forwarded = (own.mcp.transformedGatewayRequest?.body ??
      requestEvent.mcp.gatewayRequest.body) as McpRequestInterceptorEvent['mcp']['gatewayRequest']['body']
    const verdict = await handleRequestInterceptor(
      { ...requestEvent, mcp: { ...requestEvent.mcp, gatewayRequest: { ...requestEvent.mcp.gatewayRequest, body: forwarded } } },
      config,
    )
    // Intutic's denial, or its redacted copy of what `ownLogic` forwards, wins.
    const rewritten = verdict.mcp.transformedGatewayRequest?.body !== forwarded
    return verdict.mcp.transformedGatewayResponse || rewritten ? verdict : own
  }
}

/**
 * Lambda entry point. Matches AWS's own reference pass-through example's
 * discriminator: `gatewayResponse` present => RESPONSE interceptor event,
 * absent => REQUEST interceptor event.
 */
export async function handler(event: McpInterceptorEvent): Promise<McpInterceptorOutput> {
  const config = readConfig()

  if ('gatewayResponse' in event.mcp && event.mcp.gatewayResponse != null) {
    return handleResponseInterceptor(event as McpResponseInterceptorEvent)
  }

  return handleRequestInterceptor(event as McpRequestInterceptorEvent, config)
}
