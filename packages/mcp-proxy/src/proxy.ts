/**
 * proxy.ts — McpGovernanceProxy: transparent stdio MCP proxy with governance interception.
 *
 * Architecture (proxy mode):
 *   Harness stdin → [McpGovernanceProxy] → real MCP server stdin
 *   Real MCP server stdout → [McpGovernanceProxy] → Harness stdout
 *
 * Architecture (standalone mode — the `intutic` harness entry):
 *   Harness ↔ [McpGovernanceProxy as MCP Server] ↔ Control Plane REST API
 *   Exposes governance tools: intutic_governance_status, intutic_list_sops, intutic_list_incidents,
 *   intutic_hold_status, intutic_mcp_registry_status, intutic_mcp_budget_remaining.
 *
 * Architecture (remote bridge mode — `--remote-url`, see remoteBridge.ts):
 *   Harness stdin → [McpGovernanceProxy] → remote MCP server (HTTP/SSE)
 *   Remote MCP server → [McpGovernanceProxy] → Harness stdout
 *   The harness still spawns this proxy as an ordinary stdio child process —
 *   only the UPSTREAM side changes, from a spawned child's stdin/stdout to an
 *   MCP SDK client transport talking HTTP/SSE. `handleHarnessLine` (request
 *   direction) and `handleServerLine` (response direction) are the exact same
 *   functions proxy mode uses; remoteBridge.ts only supplies a different
 *   upstream and a different `forward`.
 *
 * CRITICAL: Never write to process.stdout except for valid JSON-RPC frames.
 *           All logging MUST go to process.stderr via @intutic/logger.
 *
 * JSON-RPC framing: newline-delimited JSON (one JSON object per line).
 *
 * @module
 */

import * as node_child from 'node:child_process'
import * as node_readline from 'node:readline'
import { createStderrLogger as createLogger } from './stderrLog.js'
import type { ProxyConfig } from './config.js'
import { PolicyClient } from './policy.js'
import { GovernanceEmitter, detectionFinding } from './emitter.js'
import { ToolCallInterceptor, holdReason, type Block } from './interceptor.js'
import {
  LIST_INCIDENTS_ARGS,
  budgetRemaining,
  describeFailure,
  governanceStatus,
  sopListPath,
  holdStatus,
  incidentListPath,
  readControlPlane,
  registryStatus,
} from './agentTools.js'
import { isOpaqueRefusal, opaqueRefusalData, type RefusalData } from './refusals.js'
import { redactText as redactMcpText, setWorkspacePii, type DlpFinding } from './dlp.js'
import { answeredRequest, isAnswer, isEnvelope } from './openRequest.js'
import { scanText, injectionSeverity, setDynamicInjectionPatterns, type InjectionSource } from './injection.js'
import { toolPoisoning, dlpEscalation, type AnomalyFinding } from './anomaly/index.js'
import { SessionState } from './session.js'
import { ValkeySessionStore, type SharedSessionStore } from './sessionStore.js'
import { GuardedValkey } from './guardedValkey.js'
import { McpBudgetEnforcer, ValkeyBudgetStore } from './budget.js'
import { WasmRunner } from './wasm/runner.js'
import { CloudRuleSet, fetchRuleBinaryFrom, refusalDetail } from './wasm/cloudRules.js'
import { checkTofu, decideTofuAction, tofuReport, type ToolDefinition } from './tofu.js'
import { RegistryObserver } from './registryObserver.js'
import { ApprovalHolds } from './approvalHold.js'
import { callerIdentity, type CallerIdentity } from './identity.js'
import { OPAQUE_REFUSAL_MESSAGE, normalizeToolDefinition, type McpToolDefinition } from '@intutic/shared-types'
import type { DecisionDetailResponse, WireFields } from '@intutic/shared-types'
import { PACKAGE_VERSION } from './version.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { watchWasmDir, type WasmDirWatcher } from './wasm/watch.js'
import type { ChaosCall, ChaosInjector } from './chaos.js'

const log = createLogger('mcp-governance-proxy')

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: string | number | null
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface McpToolsCallParams {
  name: string
  arguments?: Record<string, unknown>
}

/**
 * A refusal frame, the one place that decides what the agent is told. In an
 * OPAQUE workspace (`opaque`) a refusal on workspace policy
 * (`isOpaqueRefusal`) is sent as `opaqueMessage`, built around
 * `OPAQUE_REFUSAL_MESSAGE`, with `opaqueRefusalData`: the same JSON-RPC code
 * and `error.data.code`, no rule. Otherwise `message` and `data`, exactly as
 * before the mode existed. Only the frame changes; logs and emitted events
 * keep the full reason.
 */
function refusalResponse(
  id: string | number | null,
  data: RefusalData,
  opaque: boolean,
  message: string,
  opaqueMessage: string,
): JsonRpcResponse {
  const hide = opaque && isOpaqueRefusal(data)
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32603, // Internal error (closest standard code to "blocked")
      message: hide ? opaqueMessage : message,
      data: hide ? opaqueRefusalData(data) : data,
    },
  }
}

const BLOCKED = '[Intutic Governance] Tool call blocked: '

/**
 * The error that takes the place of an answer the harness must not get. It
 * says the call ran (or the server answered), because it did: only delivery
 * is refused, and an agent told nothing ran would run it again. In an OPAQUE
 * workspace it does not say why.
 */
function withheldAnswer(
  id: string | number | null | undefined,
  method: string,
  data: RefusalData,
  why: string,
  opaque: boolean,
): string {
  const ran = method === 'tools/call' ? 'The tool call already ran' : `The server answered ${method}`
  return JSON.stringify(
    refusalResponse(
      id ?? null,
      data,
      opaque,
      `[Intutic Governance] Result withheld: ${why}. ${ran}; its output was not delivered.`,
      `[Intutic Governance] Result withheld: ${OPAQUE_REFUSAL_MESSAGE} ${ran}; its output was not delivered.`,
    ),
  )
}

/**
 * Build a JSON-RPC 2.0 error response for a blocked tool call. `data` names
 * the refusal for a client that reads it programmatically (refusals.ts).
 */
function buildBlockResponse(id: string | number | null, reason: string, data: RefusalData, opaque: boolean): JsonRpcResponse {
  return refusalResponse(id, data, opaque, BLOCKED + reason, BLOCKED + OPAQUE_REFUSAL_MESSAGE)
}

/** The `error.data` of a block decision: its code, rule id and detail. */
function blockData(decision: Block): RefusalData {
  return { code: decision.code, ruleId: decision.ruleId, ...decision.detail }
}

/**
 * The JSON-RPC error for a call held for approval. Same code as a block (the
 * call did not run), a message that says "held" rather than "blocked", and
 * the hold id in `data` for a client that reads it programmatically — empty
 * when the hold could not be recorded, so there is nothing to approve yet.
 */
function buildHoldResponse(id: string | number | null, reason: string, holdId: string, ruleId: string, opaque: boolean): JsonRpcResponse {
  return refusalResponse(
    id,
    { code: 'HELD', ruleId, status: 'pending_approval', holdId },
    opaque,
    `[Intutic Governance] Tool call ${reason}`,
    // An OPAQUE workspace's hold names the hold, not the rule.
    `[Intutic Governance] Tool call ${holdReason(OPAQUE_REFUSAL_MESSAGE, holdId)}`,
  )
}

/**
 * Who a per-member MCP budget counts when the control plane has not named the
 * member behind this proxy's key: the key's prefix, else the OS user. Callers
 * with neither share one allowance.
 */
export function fallbackBudgetCaller(identity: CallerIdentity): string {
  if (identity.apiKeyPrefix) return `key:${identity.apiKeyPrefix}`
  if (identity.osUser) return `os:${identity.osUser}`
  return 'unknown'
}

/**
 * Write a JSON-RPC frame to stdout (the ONLY valid place to write in a stdio MCP proxy).
 */
function writeFrame(frame: unknown): void {
  process.stdout.write(JSON.stringify(frame) + '\n')
}

/** What the harness asked for under a given request id, awaiting its response. */
export interface PendingRequest {
  method: string
  toolName?: string
  /** Under a chaos plan: the call's argument hash and the fault chosen for it, until its result is recorded (chaos.ts). */
  chaos?: ChaosCall
}

/** What `handleHarnessLine` needs to inject faults when a chaos plan is loaded (chaos.ts). */
export interface ChaosHooks {
  injector: ChaosInjector
  /** Hand a synthesized upstream line to the response path, as if the server had sent it. */
  respond: (line: string) => void
}

/** The outcome of inspecting one server→harness line. */
export interface ServerLineOutcome {
  /** The line to forward — possibly rewritten. */
  line: string
  /**
   * Set when the line carried a result or an error that answers no open
   * request, was a batch, or was not a JSON-RPC object at all: nothing is
   * forwarded, and `line` is empty.
   */
  dropped?: true
  /**
   * Set with `dropped` on a line that is not a JSON-RPC object (not JSON, or
   * JSON that is not an object): a server printing to stdout, more likely than
   * a server smuggling, so it is logged but not reported as a finding.
   */
  notJsonRpc?: true
  /**
   * Set when inspecting the line threw (one nested deeper than the proxy can
   * walk, say). An answer is replaced by a withheld error, so the harness is
   * not left waiting on it; a request or notification goes on as its envelope.
   */
  uninspectable?: true
  /** Set when content was redacted: the tool it came from, else the method (`resources/read`, `sampling/createMessage`…). */
  redactedTool?: string
  /** Pattern descriptions redacted out of the result. */
  redactions?: string[]
  /** Set when a tools/list response was filtered or had descriptions overridden. */
  curated?: { hidden: number; overridden: number }
  /**
   * The (post-curation) tool array, set whenever this line was a `tools/list`
   * response — regardless of whether curation changed anything — so the
   * caller can run TOFU pinning (tofu.ts) over it. `undefined` for every
   * other line.
   */
  toolsListTools?: Array<Record<string, unknown>>
  /**
   * Every tool the upstream server declared, as it declared them — before
   * curation hid any or an override rewrote a description. Set alongside
   * `toolsListTools`; the registry gets these.
   */
  toolsListUpstream?: McpToolDefinition[]
  /**
   * The upstream server's own `{name, description, inputSchema}` per tool,
   * untruncated, before curation hid any or an override rewrote a
   * description — what TOFU pins (tofu.ts), so an owner's own curation change
   * never reads as the server's. Set alongside `toolsListTools`.
   */
  toolsListPinned?: ToolDefinition[]
  /** The JSON-RPC id of the `tools/list` response, needed to build a block
   *  frame in the caller if TOFU refuses it. Set alongside `toolsListTools`. */
  toolsListMsgId?: string | number | null
  /**
   * Prompt-injection findings (injection.ts) from this line, one entry per
   * scanned surface that matched — an answer, or what a request or
   * notification from the server carries (`tool_result`), yields at most one
   * entry; a `tools/list` response can yield one per tool whose
   * (post-curation) definition matched. The
   * caller (`handleServerLine`) emits `injection_detected` (and, on a
   * response-direction block, `tool_blocked`) from these — `processServerLine`
   * itself stays a pure function with no emitter access, the same reason
   * `redactedTool`/`redactions` exist as outcome fields rather than emitting
   * directly.
   */
  injectionFindings?: Array<{ source: InjectionSource; toolName: string; patterns: string[] }>
  /**
   * Set when a response-direction injection match, under `mcpInjectionAction:
   * 'block'`, caused `line` to carry a withheld-result error frame instead of
   * the real result (or, for a request or notification from the server, the
   * line without what it carried) — mirrors `redactedTool` for the injection
   * path, so the caller can log/emit the block distinctly from a redaction.
   */
  injectionBlocked?: boolean
  /**
   * Phase 2's `dlp_escalation` finding (anomaly/detectors.ts), set when a
   * `tools/call`/`resources/read` result carried ≥3 distinct DLP-redacted
   * pattern types. Severity-escalation only — see `dlpEscalation`'s own doc
   * comment for why this never becomes a NEW block: the content is already
   * redacted (`redactions` above), and this proxy's DLP scan already blocks
   * any request-direction finding unconditionally, so escalating an
   * already-redacted RESPONSE protects nothing further.
   */
  dlpEscalation?: AnomalyFinding
  /**
   * Phase 2's `tool_poisoning` finding (anomaly/detectors.ts), set on a
   * `tools/list` response whose post-curation tool descriptions matched
   * `toolPoison.ts`'s 7-pattern scanner. Report-only, same as
   * `injectionFindings` on this same response type — never removes or
   * blocks a listing.
   */
  toolPoisoning?: AnomalyFinding
}

/** The members that route a JSON-RPC message, which inspection never rewrites. */
const ENVELOPE: ReadonlySet<string> = new Set(['jsonrpc', 'id', 'method'])

/**
 * Members that route an exchange rather than reach the model: the client hands
 * a cursor back for the next page, and matches a progress token or a
 * cancelled request's id to a request of its own. A redacted one breaks the
 * exchange, so it is left as the server sent it (and still scanned).
 */
const NEXT_CURSOR = ['result', 'nextCursor'] as const
const ROUTING = new Map<string, readonly [string, string]>([
  ['notifications/progress', ['params', 'progressToken']],
  ['notifications/cancelled', ['params', 'requestId']],
])

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** The refusal for an answer the proxy could not inspect: the call ran, its output is not delivered. */
const UNINSPECTABLE: RefusalData = { code: 'RESULT_WITHHELD_DLP', ruleId: 'dlp.uninspectable' }

/** Splits a server line into its envelope and what it carries: result, error, params, anything else. */
function splitLine(msg: object): { envelope: Record<string, unknown>; content: Record<string, unknown> } {
  // No prototype: a member named `__proto__` is kept as a member, not taken as one.
  const envelope: Record<string, unknown> = Object.create(null)
  const content: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(msg)) (ENVELOPE.has(key) ? envelope : content)[key] = value
  return { envelope, content }
}

/**
 * DLP-redacts what a server line carries, except the string or number at
 * `routing` (see NEXT_CURSOR). `content` is the redacted copy (the input itself
 * when nothing matched), or undefined when a redaction spanned JSON syntax and
 * the copy no longer parses.
 */
function redactContent(
  content: Record<string, unknown>,
  routing?: readonly [string, string],
  redact: (text: string) => { redacted: string; findings: DlpFinding[] } = redactMcpText,
): { content?: Record<string, unknown>; findings: DlpFinding[] } {
  const { subject, held } = holdRouting(content, routing)
  const { redacted, findings } = redact(JSON.stringify(subject))
  if (findings.length === 0) return { content, findings }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(redacted) as Record<string, unknown>
  } catch {
    return { findings }
  }
  const restored = routing && parsed[routing[0]]
  if (routing && held !== undefined && isRecord(restored)) restored[routing[1]] = held
  return { content: parsed, findings }
}

/** `content` without the string or number at `routing`, and that value. */
function holdRouting(
  content: Record<string, unknown>,
  routing?: readonly [string, string],
): { subject: Record<string, unknown>; held?: string | number } {
  const [outerKey = '', innerKey = ''] = routing ?? []
  const outer = content[outerKey]
  const held = routing && isRecord(outer) ? outer[innerKey] : undefined
  if (!isRecord(outer) || (typeof held !== 'string' && typeof held !== 'number')) return { subject: content }
  return { subject: { ...content, [outerKey]: { ...outer, [innerKey]: undefined } }, held }
}

/** What routes a message the harness sends: a listing's cursor, which the server handed out, or a ROUTING value. */
const sentRouting = (method: string | undefined): readonly [string, string] | undefined =>
  method?.endsWith('/list') ? ['params', 'cursor'] : ROUTING.get(method ?? '')

/**
 * The error a server gets in place of an answer the agent sent that may not
 * reach it, so its request does not hang. It never says what matched.
 */
function withheldSent(id: string | number | null | undefined, data: RefusalData): string {
  const message = `[Intutic Governance] The client's answer was withheld: ${OPAQUE_REFUSAL_MESSAGE}`
  return JSON.stringify(refusalResponse(id ?? null, data, true, message, message))
}

/** A name that says its value is an id, and a value that is nothing but a long hex one. */
const ID_NAME = /(?:^|_)(?:id|hash|sha)$|(?:Id|Hash|Sha)$/
const HEX_ID = /^(?:[a-z]+_)?[0-9a-f]{40,}$/

/**
 * Leaves the ids out of the scan of a request's `_meta`, which the agent's
 * program writes, not the model: Codex puts the id of the model's item and the
 * project's git commit there, and both read as the hex-secret pattern does.
 */
const blankId = (name: string, value: unknown): unknown =>
  typeof value === 'string' && ID_NAME.test(name) && HEX_ID.test(value) ? '' : value

/**
 * DLP over what a harness message carries besides a call's arguments, which
 * `decide` scans. What the agent asks for is refused, as a call is: a request
 * (a resource URI, a prompt's arguments, a call's name or `_meta`). What it
 * hands over is redacted, as a result is on the way back: an answer to a
 * request of the server's (the model's sampling output, what the user typed
 * for an elicitation) and a notification. An answer whose redaction no longer
 * parses is replaced by an error, and such a notification is not sent.
 * `initialize` is the harness describing itself, and is not scanned. True when
 * the line was dealt with here, so the caller sends nothing more.
 */
function inspectSent(msg: Record<string, unknown>, interceptor: ToolCallInterceptor, forward: (line: string) => void): boolean {
  const method = typeof msg['method'] === 'string' ? msg['method'] : undefined
  if (method === 'initialize') return false
  const { envelope, content } = splitLine(msg)
  if (Object.keys(content).length === 0) return false
  const id = msg['id'] as string | number | null | undefined
  const routing = sentRouting(method)

  if (method !== undefined && (method === 'tools/call' || (id !== undefined && id !== null))) {
    const scanned = method === 'tools/call' ? content : holdRouting(content, routing).subject
    const params = scanned['params']
    const subject = `${method} request`
    const refused = isRecord(params)
      ? interceptor.checkSent(method, subject, {
        ...scanned, params: { ...params, _meta: undefined, ...(method === 'tools/call' && { arguments: undefined }) },
      }) ?? interceptor.checkSent(method, subject, { _meta: params['_meta'] }, blankId)
      : interceptor.checkSent(method, subject, scanned)
    if (!refused) return false
    writeFrame(refusalResponse(id ?? null, blockData(refused), interceptor.opaque, `[Intutic Governance] ${refused.reason}`,
      `[Intutic Governance] ${method} request blocked: ${OPAQUE_REFUSAL_MESSAGE}`))
    return true
  }

  const label = method ?? 'answer to a server request'
  let redaction: { content?: Record<string, unknown>; findings: DlpFinding[] }
  try {
    redaction = redactContent(content, routing, (text) => interceptor.redactSent(text))
  } catch {
    // Too deep to write out is too deep to scan: the tool-call rule applies.
    log.warn({ action: 'harness_line_uninspectable', method: label }, 'A harness message could not be inspected')
    if (interceptor.failOpen) return false
    if (method === undefined) forward(withheldSent(id, { code: 'GOVERNANCE_UNAVAILABLE', ruleId: 'mcpProxyFailBehavior' }))
    return true
  }
  if (redaction.findings.length === 0) return false
  const found = redaction.findings.map((f) => f.description).join('; ')
  if (redaction.content) {
    interceptor.reportSent('tool_redacted', label, `Redacted before it reached the server: ${found}`)
    forward(JSON.stringify({ ...envelope, ...redaction.content }))
  } else {
    interceptor.reportSent('tool_blocked', label, `Not sent: a redaction left it unreadable. Found: ${found}`)
    if (method === undefined) forward(withheldSent(id, { code: 'DLP', ruleId: `dlp.${redaction.findings[0]?.pattern ?? 'input'}` }))
  }
  return true
}

/**
 * The injection patterns found in any string a value holds, keys included.
 * Each string is scanned as itself, not as JSON text: in JSON a newline is
 * `\n` and a string starts after a quote, so a pattern anchored to the start
 * of a line could never match.
 */
function scanContent(value: unknown): string[] {
  const found = new Set<string>()
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const pattern of scanText(v)) found.add(pattern)
    } else if (Array.isArray(v)) {
      v.forEach(visit)
    } else if (v !== null && typeof v === 'object') {
      for (const [key, inner] of Object.entries(v)) {
        visit(key)
        visit(inner)
      }
    }
  }
  visit(value)
  return [...found]
}

/**
 * Inspect a server line that answers nothing: a request from the server (a
 * sampling request's messages reach the model), a notification, or neither.
 * Its envelope is kept, so the client can still answer a request; what it
 * carries is redacted and scanned, and left off when the redaction does not
 * survive re-parsing or, in block mode, it carries an injection.
 */
function inspectMessage(raw: string, msg: Record<string, unknown>, injectionAction: 'warn' | 'block'): ServerLineOutcome {
  const { envelope, content } = splitLine(msg)
  if (Object.keys(content).length === 0) return { line: raw }
  const label = typeof msg['method'] === 'string' ? msg['method'] : '<server message>'
  const redaction = redactContent(content, ROUTING.get(label))
  const redactions = redaction.findings.length > 0 ? redaction.findings.map((f) => f.description) : undefined
  const patterns = redaction.content ? scanContent(redaction.content) : []
  const injectionBlocked = patterns.length > 0 && injectionAction === 'block' ? true : undefined
  let line = raw
  if (!redaction.content || injectionBlocked) line = JSON.stringify(envelope)
  else if (redactions) line = JSON.stringify({ ...envelope, ...redaction.content })
  return {
    line,
    redactedTool: redactions ? label : undefined,
    redactions,
    injectionFindings: patterns.length > 0 ? [{ source: 'tool_result', toolName: label, patterns }] : undefined,
    injectionBlocked,
    dlpEscalation: (redactions && dlpEscalation(redactions)) || undefined,
  }
}

/**
 * Inspect one line of real-server output before it reaches the harness.
 *
 * This is the seam the byte-for-byte pipe never had: the request direction has
 * been scanned since the interceptor existed, while the real server's stdout —
 * tool results, resource reads, every tools/list — streamed into the agent's
 * context untouched. A result carrying a credential put it straight into
 * model-visible context; a `redact` Decision variant and a `tool_redacted`
 * event existed as declared types with no producer. This function is the
 * producer.
 *
 * Redaction, not blocking, on results: the call already executed, so refusing
 * the response protects nothing — keeping the secret out of the agent's
 * context is the only thing still at stake. If the redacted result no longer
 * parses (a secret that spanned JSON syntax), the whole result is withheld
 * and replaced with an error naming why — forwarding either the original or
 * a broken body would be worse, the same fail-closed reparse rule the Rust
 * proxy applies to non-streaming bodies.
 *
 * tools/list curation (the Uber-gateway mechanism): when the workspace
 * declares an additive allowlist, tools outside it are removed from the
 * listing, as are tools the registry disables on this server — an agent that never sees a tool does not hallucinate calls to
 * it, and the call-time block in the interceptor stays as the enforcement
 * backstop. Operator description overrides apply to what remains, which is
 * also the counter to a poisoned upstream description — the pin detects the
 * change; the override controls what the agent actually reads.
 *
 * Which line is an answer: one carrying a `result` or an `error`, for a
 * request in `pending` (forwarded, not yet answered; see openRequest.ts). It
 * takes that request out of `pending` and is inspected as its answer, error
 * text included, whatever the method. A second such line for the same id, one
 * for an id never forwarded or with no id, and any batch are dropped
 * (`dropped`), not passed along: a well-behaved server sends none of them, and
 * passing them along is how a result used to arrive uninspected. Nothing here
 * depends on the line being well formed, because a client that rejects a
 * malformed answer keeps waiting for the next line with that id.
 *
 * Every other line — a request or a notification from the server — is
 * forwarded with what it carries redacted and scanned too: a sampling
 * request's messages reach the model just as a tool result does.
 */
export function processServerLine(
  raw: string,
  pending: Map<string | number, PendingRequest>,
  allowedTools: readonly string[],
  overrides: Readonly<Record<string, string>>,
  injectionAction: 'warn' | 'block' = 'warn',
  injectionPatterns: readonly string[] = [],
  disabledTools: readonly string[] = [],
  /** The workspace is OPAQUE: a withheld result does not say which pattern withheld it. */
  opaque = false,
): ServerLineOutcome {
  // Workspace-supplied injection patterns, on top of the floor.
  // Idempotent when the list has not changed, so this is cheap per line.
  setDynamicInjectionPatterns(injectionPatterns)
  const trimmed = raw.trim()
  if (!trimmed) return { line: raw }
  let msg: JsonRpcResponse & { result?: Record<string, unknown> }
  // A line that is not a JSON-RPC object is not passed along: a client in
  // another language may read what JSON.parse rejects (Python reads NaN), and
  // take as an answer a line this function never inspected.
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return { line: '', dropped: true, notJsonRpc: true }
  }
  if (msg === null || typeof msg !== 'object') return { line: '', dropped: true, notJsonRpc: true }
  // A batch is not unpacked here, so nothing in one is inspected, and a client
  // that reads batches would take all of it: a batch is dropped. MCP has had
  // no batches since 2025-06-18, and the SDK client rejects them.
  if (Array.isArray(msg)) return { line: '', dropped: true }
  if (!isEnvelope(msg)) return { line: '', dropped: true, notJsonRpc: true }
  // What goes out, when inspection changes nothing, is the line as JSON.parse
  // read it, which is the server's own line when it wrote the compact form the
  // SDKs write. What is delivered is then what was inspected: JSON.parse keeps
  // the last of two members with one name, and some parsers keep the first.
  // A line with neither member is not an answer, whatever id it carries: ids
  // are numbered per direction, so a request from the server may reuse one of
  // the harness's. It is forwarded with what it carries inspected, and the
  // harness's request stays open. One that cannot be inspected goes on as its
  // envelope, so the client can still answer a request.
  if (!isAnswer(msg)) {
    try {
      return inspectMessage(JSON.stringify(msg), msg as Record<string, unknown>, injectionAction)
    } catch {
      return { line: JSON.stringify(splitLine(msg).envelope), uninspectable: true }
    }
  }
  // A line with either one is delivered only as the answer to a request this
  // proxy forwarded and that is still unanswered. The server writes every byte
  // of the line, id included, so "no request of ours has this id" says nothing
  // about what the harness is waiting on: a call still being decided, one that
  // was blocked, or one whose first answer its client threw away as malformed.
  const open = answeredRequest(pending, msg)
  if (!open) return { line: '', dropped: true }
  pending.delete(open.key)
  try {
    return inspectAnswer(JSON.stringify(msg), msg, open.req, allowedTools, overrides, injectionAction, disabledTools, opaque)
  } catch {
    // The request is answered all the same, so the harness is not left waiting on it.
    return { line: withheldAnswer(msg.id, open.req.method, UNINSPECTABLE, 'it could not be inspected', opaque), uninspectable: true }
  }
}

/**
 * Inspect `msg`, the answer to `req` (see processServerLine). `raw` is the
 * line as it goes out when nothing in it changes.
 */
function inspectAnswer(
  raw: string,
  msg: JsonRpcResponse & { result?: Record<string, unknown> },
  req: PendingRequest,
  allowedTools: readonly string[],
  overrides: Readonly<Record<string, string>>,
  injectionAction: 'warn' | 'block',
  disabledTools: readonly string[],
  opaque: boolean,
): ServerLineOutcome {
  // A tools/list answer that lists tools is curated below. Every other answer,
  // to any method, is inspected whole: the result, the error (its message and
  // data reach the model too), and anything else the line carries.
  if (req.method !== 'tools/list' || !Array.isArray(msg.result?.['tools'])) {
    const { envelope, content } = splitLine(msg)
    const label = req.toolName ?? req.method

    // DLP redaction runs FIRST — a secret must never reach the injection
    // scanner (or anything downstream of it) unredacted. If a match spans
    // JSON syntax and the redacted text no longer parses, this withholds the
    // whole result exactly as before Phase 1 existed; the injection scanner
    // never sees a body that DLP already decided to withhold.
    const { content: redactedContent, findings } = redactContent(content, req.method.endsWith('/list') ? NEXT_CURSOR : undefined)
    let redactedTool: string | undefined
    let redactions: string[] | undefined
    if (findings.length > 0) {
      redactedTool = label
      redactions = findings.map((f) => f.description)
    }
    if (!redactedContent) {
      const withheld = withheldAnswer(
        msg.id,
        req.method,
        { code: 'RESULT_WITHHELD_DLP', ruleId: `dlp.${findings[0]?.pattern ?? 'output'}` },
        `it contained sensitive data whose redaction did not survive re-parsing (${findings.map((f) => f.description).join('; ')})`,
        opaque,
      )
      return { line: withheld, redactedTool, redactions }
    }

    // Injection scan — response direction. Runs on the (already
    // DLP-redacted, if applicable) answer: a tool result or resources/read
    // body is exactly the "one node's output becomes the next node's input"
    // untrusted-content case injection.rs's module doc describes, and so is
    // a prompt, a listing or the instructions an `initialize` answer carries.
    const injectionPatterns = scanContent(redactedContent)
    let injectionFindings: ServerLineOutcome['injectionFindings']
    if (injectionPatterns.length > 0) {
      injectionFindings = [{ source: 'tool_result', toolName: label, patterns: injectionPatterns }]
      if (injectionAction === 'block') {
        // An `initialize` answer opens the connection: when its instructions
        // are all that matched, they are left off, rather than the whole
        // answer withheld and the server left unusable.
        const result = redactedContent['result']
        if (req.method === 'initialize' && isRecord(result) && Object.hasOwn(result, 'instructions')) {
          const rest = { ...result }
          delete rest['instructions']
          const stripped = { ...redactedContent, result: rest }
          if (scanContent(stripped).length === 0) {
            return { line: JSON.stringify({ ...envelope, ...stripped }), redactedTool, redactions, injectionFindings, injectionBlocked: true }
          }
        }
        // Response-side block never claims the CALL was refused — it
        // already ran. Only the delivered output is withheld, worded the
        // same way the DLP reparse-withheld frame above is.
        const withheldInjection = withheldAnswer(
          msg.id,
          req.method,
          { code: 'RESULT_WITHHELD_INJECTION', ruleId: 'injection.tool_result' },
          `it triggered prompt-injection pattern(s) (${injectionPatterns.join(', ')})`,
          opaque,
        )
        return {
          line: withheldInjection,
          redactedTool,
          redactions,
          injectionFindings,
          injectionBlocked: true,
        }
      }
      // 'warn' (default): report only, fall through and deliver the result.
    }

    // Phase 2's dlp_escalation: ≥3 distinct DLP-redacted pattern types in
    // this one response is a credential sweep, not a single mistake — see
    // `dlpEscalation`'s own doc comment for why this only escalates the
    // event severity below and never gates a new block.
    const dlpEscalationFinding = redactions ? dlpEscalation(redactions) : null

    if (findings.length === 0 && injectionFindings === undefined && !dlpEscalationFinding) return { line: raw }

    return {
      // Rebuilt from the envelope and the redacted copy: whatever the redaction
      // did to the text, nothing unredacted is left in place.
      line: findings.length > 0 ? JSON.stringify({ ...envelope, ...redactedContent }) : raw,
      redactedTool,
      redactions,
      injectionFindings,
      dlpEscalation: dlpEscalationFinding ?? undefined,
    }
  }

  // What is left is a tools/list answer that lists tools: curated, then redacted.
  const result = msg.result as Record<string, unknown>
  const tools = result['tools'] as Array<Record<string, unknown>>
  let overridden = 0
  // Copied before the overrides below rewrite descriptions in place.
  const pinned: ToolDefinition[] = tools.map((t: Record<string, unknown>) => ({
    name: t?.['name'],
    description: t?.['description'],
    inputSchema: t?.['inputSchema'],
  }))
  const upstream = tools
    .map(normalizeToolDefinition)
    .filter((t): t is McpToolDefinition => t !== null)
  // An entry that is not an object is not a tool: hidden like one the workspace does not allow.
  let kept = (tools as unknown[]).filter(isRecord)
  let hidden = tools.length - kept.length
  if (allowedTools.length > 0 || disabledTools.length > 0) {
    kept = kept.filter((t) => {
      const name = t['name']
      const keep =
        typeof name === 'string' &&
        (allowedTools.length === 0 || allowedTools.includes(name)) &&
        !disabledTools.includes(name)
      if (!keep) hidden += 1
      return keep
    })
  }
  for (const t of kept) {
    const name = t['name']
    if (typeof name === 'string' && overrides[name] !== undefined) {
      t['description'] = overrides[name]
      overridden += 1
    }
  }

  // Injection scan — tool definitions, POST-curation (after allowlist
  // filtering and operator overrides above, so a description an operator
  // already replaced is scanned as what the agent will actually read, not
  // as the upstream server's original text). The whole definition: the
  // model reads a parameter's description in the input schema as well.
  // Report-only in v1: curation and TOFU already govern what the agent sees
  // in a tools/list response, so a match here never removes or blocks a
  // listing — it only produces an `injection_detected` event for the caller.
  let injectionFindings: ServerLineOutcome['injectionFindings']
  for (const t of kept) {
    const name = t['name']
    if (typeof name !== 'string') continue
    const patterns = scanContent(t)
    if (patterns.length === 0) continue
    injectionFindings ??= []
    injectionFindings.push({ source: 'tool_description', toolName: name, patterns })
  }
  // The rest of the listing, its cursor included, is scanned too, and reported the same way.
  const restPatterns = scanContent({ ...result, tools: undefined })
  if (restPatterns.length > 0) (injectionFindings ??= []).push({ source: 'tool_description', toolName: 'tools/list', patterns: restPatterns })

  // Phase 2's tool_poisoning — same post-curation tool set the injection
  // scan just ran over, a different pattern set (toolPoison.ts's 7
  // description-poisoning patterns, tuned for documentation-shaped
  // payloads rather than conversational jailbreak phrasing).
  const toolPoisoningFinding = toolPoisoning(
    kept
      .filter((t): t is Record<string, unknown> & { name: string } => typeof t['name'] === 'string')
      .map((t) => ({ name: t['name'], description: typeof t['description'] === 'string' ? t['description'] : undefined })),
  )

  const curated = hidden > 0 || overridden > 0
  if (curated) result['tools'] = kept

  // The listing reaches the model as well: a secret in it is redacted the way
  // one in a result is. The pin and the session cache keep the server's own
  // text; only what is forwarded changes.
  const { envelope, content } = splitLine(msg)
  const { content: redactedContent, findings } = redactContent(content, NEXT_CURSOR)
  const redactions = findings.length > 0 ? findings.map((f) => f.description) : undefined
  if (!redactedContent) {
    const withheld = withheldAnswer(
      msg.id,
      'tools/list',
      { code: 'RESULT_WITHHELD_DLP', ruleId: `dlp.${findings[0]?.pattern ?? 'output'}` },
      `the tool listing contained sensitive data whose redaction did not survive re-parsing (${(redactions ?? []).join('; ')})`,
      opaque,
    )
    return { line: withheld, redactedTool: 'tools/list', redactions }
  }

  // toolsListTools/toolsListMsgId are set on EVERY tools/list response,
  // curated or not — the session cache and TOFU pinning (tofu.ts, over
  // `toolsListPinned`) need them whether or not allowlist filtering or
  // description overrides touched the list this time.
  return {
    line: redactions ? JSON.stringify({ ...envelope, ...redactedContent }) : curated ? JSON.stringify(msg) : raw,
    curated: curated ? { hidden, overridden } : undefined,
    redactedTool: redactions ? 'tools/list' : undefined,
    redactions,
    toolsListTools: kept,
    toolsListUpstream: upstream,
    toolsListPinned: pinned,
    toolsListMsgId: msg.id,
    injectionFindings,
    toolPoisoning: toolPoisoningFinding ?? undefined,
  }
}

/**
 * Handle one harness→upstream line — shared, byte-for-byte, between stdio
 * proxy mode (`McpGovernanceProxy.runProxy`, below) and the remote HTTP/SSE
 * bridge (`remoteBridge.ts`'s `runRemoteProxy`): parse JSON-RPC, register
 * every forwarded request so its response gets inspected on the way back (see
 * `processServerLine`), run every `tools/call` through the SAME
 * `interceptor.decide()` call this proxy has always used, and take a batch
 * apart rather than forward calls no decision saw. `forward` is
 * the ONLY thing that differs by upstream transport — stdio mode writes to
 * the spawned child process's stdin, remote bridge mode calls the MCP SDK
 * transport's `send()` — so pulling it out as a parameter, rather than
 * forking this whole function, is what keeps governance identical across
 * both upstream transports instead of two copies that could quietly drift.
 *
 * A free function (like `processServerLine`), not a class method, precisely
 * so `remoteBridge.ts` can call it without needing a `McpGovernanceProxy`
 * instance shaped for the stdio child-process lifecycle it doesn't have.
 */
export function handleHarnessLine(
  line: string,
  pending: Map<string | number, PendingRequest>,
  interceptor: ToolCallInterceptor,
  forward: (line: string) => void,
  session?: SessionState,
  chaos?: ChaosHooks,
): void {
  const trimmed = line.trim()
  if (!trimmed) return

  let msg: JsonRpcRequest
  try {
    msg = JSON.parse(trimmed) as JsonRpcRequest
  } catch {
    // Its text is not logged: it may carry a secret.
    log.warn({ action: 'parse_error', length: trimmed.length }, 'Failed to parse JSON-RPC line')
    return
  }
  // Not an object (`null`, a number, a string): not a message, so not forwarded.
  if (msg === null || typeof msg !== 'object') {
    log.warn({ action: 'harness_line_not_json_rpc' }, 'Dropped a harness line that is not a JSON-RPC object')
    return
  }
  // A batch (MCP had them until 2025-06-18) is taken apart: each message in it
  // goes through here on its own line, so each call gets its own decision and
  // each answer to a request of the server's still reaches it. What is not a
  // message (a number, a nested batch, a value too deep to serialize) is skipped.
  if (Array.isArray(msg)) {
    let skipped = 0
    for (const element of msg as unknown[]) {
      let elementLine: string | undefined
      try {
        if (isRecord(element)) elementLine = JSON.stringify(element)
      } catch {
        // too deep to serialize: skipped below
      }
      if (elementLine === undefined) skipped += 1
      else handleHarnessLine(elementLine, pending, interceptor, forward, session, chaos)
    }
    log.warn({ action: 'batch_unpacked', size: msg.length, skipped }, 'Took apart a JSON-RPC batch from the harness')
    return
  }

  // An envelope JSON-RPC does not allow (an id that is an object, a method
  // that is not a string) is not a message, as from the server.
  if (!isEnvelope(msg)) {
    log.warn({ action: 'harness_line_not_json_rpc' }, 'Dropped a harness line that is not a JSON-RPC message')
    return
  }

  // What the line carries besides a call's arguments is checked here; the
  // arguments are, with the rest of a call's decision, below.
  if (inspectSent(msg as unknown as Record<string, unknown>, interceptor, forward)) return

  // A request is open from the moment it is forwarded until it is answered;
  // only an open request can be answered (see processServerLine), whatever its
  // method. A tools/call opens below, and only once it is allowed.
  if (msg.id !== null && msg.id !== undefined && typeof msg.method === 'string' && msg.method !== 'tools/call') {
    pending.set(msg.id, { method: msg.method })
  }

  // Intercept tools/call
  if (msg.method === 'tools/call') {
    const params = msg.params as McpToolsCallParams | undefined
    const toolName = params?.name ?? '<unknown>'
    const toolInput = params?.arguments ?? {}

    // Run governance check asynchronously
    interceptor.decide(toolName, toolInput).then((decision) => {
      if (decision.action === 'block') {
        log.warn(
          { action: 'tool_blocked', toolName, reason: decision.reason },
          'Tool call blocked by governance proxy'
        )
        // Recorded before the answer goes out, as on the allowed path: a
        // reader that acts on the answer must find the event already written.
        chaos?.injector.emit({ type: 'tool_call', tool: toolName, ok: false })
        writeFrame(buildBlockResponse(msg.id, decision.reason, blockData(decision), interceptor.opaque))
      } else if (decision.action === 'hold') {
        chaos?.injector.emit({ type: 'tool_call', tool: toolName, ok: false })
        writeFrame(buildHoldResponse(msg.id, decision.reason, decision.holdId, decision.ruleId, interceptor.opaque))
      } else {
        // Allow: the response now needs inspecting on the way back —
        // registered BEFORE forwarding, or a fast server could answer
        // into the gap.
        if (msg.id !== null && msg.id !== undefined) {
          pending.set(msg.id, { method: 'tools/call', toolName })
        }
        // Phase 2: record into the session's rolling tool-call sequence only
        // NOW that the call is actually allowed — a blocked call must not
        // count toward consecutive_repeat/ping_pong_cycle/landmark_cycle/
        // tool_diversity_collapse, or an agent could be penalized for calls
        // that never ran.
        session?.recordCall(toolName)
        // Chaos faults stand in for the upstream server, so they are
        // considered only here, after governance allowed the call, and
        // their results go back through the response path like a real one.
        if (chaos && decision.action === 'allow' && msg.id !== null && msg.id !== undefined) {
          const call = chaos.injector.onAllowedCall(toolName, toolInput, () =>
            writeFrame({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }),
          )
          pending.set(msg.id, { method: 'tools/call', toolName, chaos: call })
          const fault = call.fault
          if (fault?.kind === 'respond') {
            const answer = (): void => chaos.respond(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: fault.result }))
            // A timeout's hold. Not referenced: it must not keep the process
            // alive once the harness has gone.
            if (fault.holdMs > 0) setTimeout(answer, fault.holdMs).unref()
            else answer()
            return
          }
        }
        forward(line)
      }
    }).catch((err) => {
      // Governance check failed — fail-open: forward to real server
      log.error({ action: 'interceptor_error', err: (err as Error).message }, 'Interceptor error — failing open')
      // Failing open skips the decision, not the inspection of the result.
      if (msg.id !== null && msg.id !== undefined) pending.set(msg.id, { method: 'tools/call', toolName })
      forward(line)
    })
  } else {
    // Any other message, checked above, goes on at once.
    forward(line)
  }
}

export class McpGovernanceProxy {
  private readonly policy: PolicyClient
  private readonly emitter: GovernanceEmitter
  private readonly interceptor: ToolCallInterceptor
  /**
   * Phase 2's session state — the tool-call sequence and per-detector reask
   * counters. ONE instance per proxy process, shared with the interceptor
   * (for detection + reask counting), `handleHarnessLine` (for post-decision
   * recording), and this class's own `handleServerLine` (for caching the
   * post-curation tools/list the tool_poisoning detector reads). Since Wave
   * 5.3 it is also shared ACROSS the session's sibling proxy
   * processes through `sessionStore` when a Valkey URL is configured — see
   * session.ts's module doc.
   */
  private readonly session: SessionState
  /**
   * The process's one Valkey connection, when `config.valkeyUrl` is set and
   * this is not the standalone entry: the shared session window and the MCP
   * call budgets both use it.
   */
  private readonly valkey: GuardedValkey | undefined
  /** The Valkey-backed shared window, on {@link valkey}. */
  private readonly sessionStore: SharedSessionStore | undefined
  /**
   * Phase 3's WASM custom-rule runner — owns the one dedicated
   * `worker_threads` Worker, the `~/.intutic/wasm/` directory loader and the
   * workspace's control-plane rules. The directory is rescanned on the SAME
   * 60s policy-tick timer `PolicyClient.start` already runs, not a second one
   * (see `policy.ts`'s `start(onTick)`); the control-plane rules follow the
   * policy itself (the interceptor syncs them before each evaluation).
   */
  private readonly wasmRunner: WasmRunner
  /** Reports this proxy's server to the registry; absent for the standalone `intutic` entry, which fronts none. */
  private readonly registryObserver: RegistryObserver | undefined
  private realServer: node_child.ChildProcess | null = null
  /** Server lines the response gate dropped (`ServerLineOutcome.dropped`), for the reporting cadence. */
  private droppedLines = 0

  constructor(
    private readonly config: ProxyConfig,
    /** The loaded chaos plan's injector; null (no plan) leaves every path as it is. */
    private readonly chaos: ChaosInjector | null = null,
  ) {
    this.policy = new PolicyClient(
      config.controlPlaneUrl,
      config.apiKey,
      config.workspaceId,
      config.policyTtlMs,
      config.mcpProxyMode
    )

    const identity = callerIdentity(config.apiKey, config.serverName, config.sessionScope)
    this.emitter = new GovernanceEmitter(
      config.controlPlaneUrl,
      config.apiKey,
      config.eventsFilePath,
      config.workspaceId,
      config.mcpProxyMode,
      identity,
    )

    this.valkey = config.valkeyUrl ? new GuardedValkey(config.valkeyUrl) : undefined
    // The standalone `intutic` entry fronts no real server and records no
    // calls worth sharing; it reads Valkey only for the budget counters its
    // `intutic_mcp_budget_remaining` tool reports. Every wrapped server gets
    // the shared window.
    this.sessionStore = this.valkey && !config.standalone ? new ValkeySessionStore(this.valkey) : undefined
    this.session = new SessionState({ scope: config.sessionScope, store: this.sessionStore })
    log.info(
      { action: 'session_scope', scope: config.sessionScope ?? null, shared: Boolean(this.sessionStore && config.sessionScope) },
      this.sessionStore && config.sessionScope
        ? 'Anomaly session window shared with sibling proxies through Valkey'
        : 'Anomaly session window is per-process',
    )
    this.wasmRunner = new WasmRunner(
      config.mcpWasmDir,
      new CloudRuleSet(fetchRuleBinaryFrom(config.controlPlaneUrl, config.apiKey), (report) => {
        // The hook-event ingest caps `reason` at 512 characters; an unloadable
        // rule's compile error can run longer.
        const reason = report.description.slice(0, 512)
        this.emitter.emit('wasm_rule_refused', report.descriptor.ruleId, undefined, reason, undefined, undefined, { wasmRule: refusalDetail(report) })
      }),
    )
    this.registryObserver = config.standalone
      ? undefined
      : new RegistryObserver(config.controlPlaneUrl, config.apiKey, config.serverName, config.remoteTransport ?? 'stdio')

    this.interceptor = new ToolCallInterceptor(
      this.policy,
      this.emitter,
      config.failOpen,
      config.serverName,
      config.mcpInjectionAction,
      this.session,
      config.mcpAnomalyMode,
      config.mcpAnomalyOverrides,
      this.wasmRunner,
      config.workspaceId,
      new ApprovalHolds(config.controlPlaneUrl, config.apiKey, config.workspaceId, config.serverName, identity),
      new McpBudgetEnforcer(
        this.valkey ? new ValkeyBudgetStore(this.valkey) : undefined,
        config.workspaceId,
        config.serverName,
        fallbackBudgetCaller(identity),
      ),
    )
  }

  /**
   * The tools/call decision engine — exposed so `remoteBridge.ts` can drive
   * `handleHarnessLine` (the exported free function above) against the SAME
   * interceptor instance this class builds from `config` in its constructor,
   * rather than constructing a second one that could drift.
   */
  getInterceptor(): ToolCallInterceptor {
    return this.interceptor
  }

  /**
   * The shared session state — exposed for the same reason `getInterceptor`
   * is: `remoteBridge.ts` drives `handleHarnessLine` with this exact
   * instance so the sequence detectors read and the sequence
   * `handleHarnessLine` records into are never two different objects.
   */
  getSessionState(): SessionState {
    return this.session
  }

  /**
   * The chaos hooks for `handleHarnessLine`, bound to this proxy's response
   * path and `pending` map; undefined without a plan. Shared by stdio mode
   * and `remoteBridge.ts` for the same reason `getInterceptor` is.
   */
  chaosHooks(pending: Map<string | number, PendingRequest>): ChaosHooks | undefined {
    const injector = this.chaos
    if (!injector) return undefined
    return { injector, respond: (line) => this.receiveServerLine(line, pending) }
  }

  /**
   * `handleServerLine` for a caller that does not wait on it (each transport's
   * line handler). A line that throws past processServerLine's own guard (a
   * chaos fault rewriting it, say) is not delivered, and must not end the
   * proxy. Only the error's name is logged, because its message may quote the
   * line.
   */
  receiveServerLine(rawLine: string, pending: Map<string | number, PendingRequest>): void {
    this.handleServerLine(rawLine, pending).catch((err: unknown) => {
      log.error({ action: 'server_line_uninspectable', err: (err as Error | undefined)?.name }, 'Could not handle a server line: not delivered')
      let msg: unknown
      try {
        msg = JSON.parse(rawLine.trim())
      } catch {
        return
      }
      this.withholdAnswer(msg, pending)
    })
  }

  /**
   * If `msg` answers an open request, close it with a `dlp.uninspectable`
   * refusal, so its call is not left waiting on an answer the proxy will not
   * deliver: for a line that could not be handled, or a message the remote
   * transport could not write as a line. An answer already delivered has
   * left the open set, so it is never answered twice.
   */
  withholdAnswer(msg: unknown, pending: Map<string | number, PendingRequest>): void {
    const open = answeredRequest(pending, msg)
    if (!open) return
    pending.delete(open.key)
    const id = (msg as { id: string | number }).id
    process.stdout.write(withheldAnswer(id, open.req.method, UNINSPECTABLE, 'it could not be inspected', this.policy.isOpaque()) + '\n')
  }

  /**
   * Start the policy client's background refresh timer. Exposed alongside
   * `stopPolicy` so `remoteBridge.ts` can drive the same policy lifecycle
   * `runProxy` below drives for stdio mode, without reaching into `policy`
   * (private) directly. Also rides this same tick to rescan Phase 3's
   * `~/.intutic/wasm/` directory — see `policy.ts`'s `start(onTick)` doc.
   */
  startPolicy(): void {
    this.policy.start(() => {
      this.ensureWasmWatch()
      return this.wasmRunner.rescan()
    })
    void this.registryObserver?.observe()
  }

  private wasmWatch: WasmDirWatcher | null = null

  /**
   * Hot reload for `~/.intutic/wasm/`: a directory watcher, not a
   * second timer, so a dropped-in rule takes effect within a second instead
   * of at the next 60-second tick. Re-armed on every tick because the
   * directory may not exist when the proxy starts.
   */
  private ensureWasmWatch(): void {
    if (this.wasmWatch) return
    this.wasmWatch = watchWasmDir(this.wasmRunner.getDir(), () => this.wasmRunner.rescan())
  }

  /**
   * Stop the policy client's background refresh timer, and shut down the
   * WASM worker thread. See `startPolicy`.
   */
  stopPolicy(): void {
    this.policy.stop()
    this.wasmWatch?.close()
    this.wasmWatch = null
    void this.wasmRunner.shutdown()
    void this.valkey?.close()
  }

  /**
   * Start the proxy. Dispatches to standalone or proxy mode based on config.
   */
  async run(): Promise<void> {
    if (this.config.standalone) {
      return this.runStandalone()
    }
    return this.runProxy()
  }

  // ─── Standalone MCP Server Mode ──────────────────────────────────────────────

  /**
   * Run as a standalone MCP server (the `intutic` harness entry).
   * Exposes Intutic governance tools directly to the harness.
   * Gracefully degrades when the control plane is unreachable.
   */
  private async runStandalone(): Promise<void> {
    log.info(
      { action: 'standalone_start', workspaceId: this.config.workspaceId },
      'Starting Intutic MCP governance server (standalone mode)'
    )

    const server = new McpServer({
      name: 'intutic',
      version: PACKAGE_VERSION,
    })

    const cpUrl = this.config.controlPlaneUrl
    const apiKey = this.config.apiKey
    const workspaceId = this.config.workspaceId

    const callControlPlane = (path: string) => readControlPlane(cpUrl, apiKey, workspaceId, path)

    // Tool: intutic_governance_status
    server.tool(
      'intutic_governance_status',
      'Returns whether the Intutic control plane is reachable and accepts this API key, for this workspace.',
      {},
      async () => {
        const status = await governanceStatus(cpUrl, apiKey, workspaceId)

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }],
        }
      }
    )

    // Tool: intutic_list_sops
    server.tool(
      'intutic_list_sops',
      'Lists the Standard Operating Procedures (SOPs) in force in this workspace: the VALIDATED ones.',
      { limit: z.number().int().min(1).max(50).default(10).describe('Number of SOPs to return (1–50)') },
      async ({ limit }) => {
        const result = await callControlPlane(sopListPath(workspaceId, limit))
        const text = result.ok
          ? JSON.stringify(result.data, null, 2)
          : describeFailure(result, 'list SOPs')

        return {
          content: [{ type: 'text' as const, text }],
        }
      }
    )

    // Tool: intutic_list_incidents
    server.tool(
      'intutic_list_incidents',
      'Lists governance incidents (policy violations, blocked tool calls, refused custom rules, unreachable dependencies) in this workspace, most in need of review first, optionally of one type.',
      LIST_INCIDENTS_ARGS,
      async (args) => {
        const result = await callControlPlane(incidentListPath(workspaceId, args))
        const text = result.ok
          ? JSON.stringify(result.data, null, 2)
          : describeFailure(result, 'list incidents')

        return {
          content: [{ type: 'text' as const, text }],
        }
      }
    )

    // Tool: intutic_hold_status
    server.tool(
      'intutic_hold_status',
      'Reports whether a held tool call (a refusal with code HELD and a hold id) has been approved or rejected, ' +
        'and whether retrying the identical call will now pass. Pass the hold id the refusal gave (hold_…).',
      { holdId: z.string().min(1).max(128).describe('The hold id from the refusal, hold_…') },
      async ({ holdId }) => {
        const decision = await callControlPlane(`/api/v1/decisions/${encodeURIComponent(holdId)}`)
        let text: string
        if (!decision.ok) {
          text =
            decision.reason === 'not_found'
              ? `No hold ${holdId} was found in this workspace. Check the id the refusal gave; a hold that could not be recorded has none.`
              : describeFailure(decision, `report hold ${holdId}`)
        } else {
          // Only an approval needs the bypasses, to say whether a retry passes.
          const status = (decision.data as WireFields<DecisionDetailResponse>).status
          const bypasses = status === 'APPROVED' ? await callControlPlane('/api/v1/decisions/approved-bypasses') : null
          text = JSON.stringify(holdStatus(holdId, decision.data as WireFields<DecisionDetailResponse>, bypasses?.ok ? bypasses.data : null), null, 2)
        }
        return { content: [{ type: 'text' as const, text }] }
      }
    )

    // Tool: intutic_mcp_registry_status
    server.tool(
      'intutic_mcp_registry_status',
      "Reports what this workspace's MCP server registry says about each server: whether calls to it are allowed " +
        'or refused (blocked, held after a risky tool change, or not approved under a deny default), and which of its ' +
        'tools are switched off.',
      { server: z.string().min(1).max(256).optional().describe('One server name; every server when omitted') },
      async ({ server: name }) => {
        const result = await callControlPlane('/api/v1/mcp/servers')
        const text = result.ok
          ? JSON.stringify(registryStatus(result.data, name), null, 2)
          : describeFailure(result, 'read the MCP server registry')
        return { content: [{ type: 'text' as const, text }] }
      }
    )

    // Tool: intutic_mcp_budget_remaining
    server.tool(
      'intutic_mcp_budget_remaining',
      "Lists this workspace's MCP call budgets that count your calls, with how many calls each has left this " +
        'period and when it resets. Counts are read from the Valkey the MCP proxies on this machine count in.',
      {},
      async () => {
        await this.policy.ready()
        const identity = callerIdentity(apiKey, 'intutic', this.config.sessionScope)
        const store = this.valkey ? new ValkeyBudgetStore(this.valkey) : undefined
        const budgets = await budgetRemaining(
          this.policy.getMcpBudgets(),
          workspaceId,
          { memberId: this.policy.getPrincipal()?.memberId ?? null, fallback: fallbackBudgetCaller(identity) },
          async (keys) => store?.used(keys),
        )
        const unread = budgets.some((b) => b.used === null)
        const text = JSON.stringify(
          {
            budgets,
            ...(unread
              ? {
                  note:
                    'Used counts are null: this server has no Valkey to read them from (INTUTIC_VALKEY_URL), or it ' +
                    'did not answer. The limits still apply.',
                }
              : {}),
          },
          null,
          2,
        )
        return { content: [{ type: 'text' as const, text }] }
      }
    )

    const transport = new StdioServerTransport()
    await server.connect(transport)
    log.info({ action: 'standalone_ready' }, 'Intutic MCP server ready')

    // Keep alive until stdin closes (harness disconnects)
    await new Promise<void>((resolve) => {
      process.stdin.on('close', resolve)
      process.on('SIGINT', resolve)
      process.on('SIGTERM', resolve)
    })

    await server.close()
  }

  // ─── Proxy Mode ───────────────────────────────────────────────────────────────

  /**
   * Inspects one real-server → harness line (see `processServerLine`) and
   * writes the outcome to stdout. Async, unlike the byte pipe this replaced,
   * because a `tools/list` response also runs server-level TOFU pinning
   * (tofu.ts), which does file I/O — the ONLY case this awaits before
   * writing; every other line is forwarded exactly as fast as before.
   *
   * On a TOFU mismatch, honors `mcpProxyFailBehavior` via the interceptor's
   * `failOpen` — the SAME value its own fail-open/fail-closed branches read,
   * not a new mechanism: fail-open logs and forwards
   * the (possibly curated) tools/list response as normal; fail-closed
   * replaces it with a JSON-RPC error naming the server and the setting,
   * mirroring `buildBlockResponse`'s existing wording style.
   *
   * Public (not `private`) so `remoteBridge.ts` can hand it every message
   * `transport.onmessage` receives from a remote upstream, VERBATIM — DLP
   * redaction, TOFU pinning, and event emission on the response direction
   * must apply identically regardless of which upstream transport produced
   * the line, and this is the one place that logic lives.
   */
  async handleServerLine(
    rawLine: string,
    pending: Map<string | number, PendingRequest>,
  ): Promise<void> {
    // A chaos plan's response-side faults that put text in the result apply
    // first, so every check below inspects it. Truncation and corruption of
    // the server's own result apply after those checks, to what they let
    // through. An executed timeout keeps the line back before
    // anything reads the policy, as a server answering late would; the timer
    // is not referenced, so a hold never keeps the process alive once the
    // harness has gone.
    const faulted = this.chaos?.faultServerLine(rawLine, pending)
    if (faulted) {
      rawLine = faulted.line
      if (faulted.holdMs) await new Promise<void>((resolve) => { setTimeout(resolve, faulted.holdMs).unref() })
    }
    const injectionAction = this.policy.getInjectionAction() ?? this.config.mcpInjectionAction
    // Results are redacted with the workspace's PII detector actions too —
    // a resources/read answer can arrive before any tools/call set them.
    setWorkspacePii(this.policy.getPiiDetectors())
    const outcome = processServerLine(
      rawLine,
      pending,
      this.policy.getAllowedTools(),
      this.policy.getToolDescriptionOverrides(),
      injectionAction,
      this.policy.getInjectionPatterns(),
      this.policy.getRegistry()?.disabledTools[this.config.serverName] ?? [],
      this.policy.isOpaque(),
    )
    if (outcome.notJsonRpc) {
      log.warn({ action: 'server_line_not_json_rpc' }, 'Dropped a server line that is not a JSON-RPC object')
      return
    }
    if (outcome.uninspectable) {
      log.warn({ action: 'server_line_uninspectable' }, 'A server line could not be inspected: an answer was withheld, a message sent on without its content')
      process.stdout.write(outcome.line + '\n')
      return
    }
    if (outcome.dropped) {
      this.droppedLines += 1
      // Nothing of the line is logged or sent: it is the server's, and may be the very thing it was smuggling.
      log.warn(
        { action: 'response_dropped', count: this.droppedLines },
        'Dropped a server line: a response that answers no open request, or a batch',
      )
      // Reported at the 1st, 10th, 100th… drop: a server that floods them cannot flood the findings.
      if (/^10*$/.test(String(this.droppedLines))) {
        const n = this.droppedLines
        this.emitter.emit(
          'anomaly_detected',
          this.config.serverName,
          undefined,
          `MCP server "${this.config.serverName}" sent ${n === 1 ? 'a line' : `${n} lines`} carrying a result or an ` +
            `error that answered no open request (or a batch). ${n === 1 ? 'It was' : 'They were'} dropped, not delivered.`,
          { detectorId: 'response_gate', kind: 'prompt_injection', disposition: 'kill', severity: 'medium', confidence: 1 },
        )
      }
      return
    }
    if (outcome.injectionFindings) {
      for (const finding of outcome.injectionFindings) {
        const severity = injectionSeverity(finding.patterns, finding.source)
        const reason = `Prompt-injection pattern(s) detected in ${finding.source} ("${finding.toolName}"): ${finding.patterns.join(', ')}`
        log.warn(
          {
            action: 'injection_detected',
            toolName: finding.toolName,
            source: finding.source,
            patterns: finding.patterns,
            severity,
            withheld: outcome.injectionBlocked === true && finding.source === 'tool_result',
          },
          'Prompt-injection pattern matched in MCP response traffic',
        )
        const withheld = outcome.injectionBlocked === true && finding.source === 'tool_result'
        this.emitter.emit('injection_detected', finding.toolName, undefined, reason, {
          detectorId: `injection:${finding.source}`,
          kind: 'prompt_injection',
          disposition: withheld ? 'kill' : 'steer',
          severity,
          confidence: 1,
        })
        // tools/list description findings are report-only in v1 (never
        // blocked by injection alone — curation + TOFU already govern the
        // listing); only a `tool_result` finding can carry
        // `injectionBlocked`.
        if (outcome.injectionBlocked === true && finding.source === 'tool_result') {
          this.emitter.emit('tool_blocked', finding.toolName, undefined, reason)
        }
      }
    }
    if (faulted?.rewrite) outcome.line = faulted.rewrite(outcome.line)
    if (faulted?.toolCall) this.chaos?.recordToolCall(faulted.toolCall, outcome.line)
    if (outcome.redactedTool) {
      log.warn(
        {
          action: 'result_redacted',
          toolName: outcome.redactedTool,
          redactions: outcome.redactions,
        },
        'Sensitive data redacted from a tool result before it reached the agent',
      )
      this.emitter.emit(
        'tool_redacted',
        outcome.redactedTool,
        undefined,
        `Result redacted: ${(outcome.redactions ?? []).join('; ')}`,
        {
          detectorId: 'result_redaction',
          kind: 'data_exfiltration',
          disposition: 'steer',
          severity: outcome.dlpEscalation ? 'high' : 'medium',
          confidence: 1,
        },
      )
    }
    if (outcome.dlpEscalation) {
      // Phase 2's dlp_escalation: severity escalation only, never a new
      // block — see `ServerLineOutcome.dlpEscalation`'s doc comment. So the
      // finding records `steer`, what it did, not the detector's declared kill.
      log.warn(
        { action: 'anomaly_detected', detectorId: 'dlp_escalation', toolName: outcome.redactedTool },
        outcome.dlpEscalation.reason,
      )
      this.emitter.emit(
        'anomaly_detected',
        outcome.redactedTool ?? 'unknown',
        undefined,
        outcome.dlpEscalation.reason,
        detectionFinding(outcome.dlpEscalation, 'steer', 'high'),
      )
    }
    if (outcome.curated) {
      log.info(
        { action: 'tools_list_curated', ...outcome.curated },
        'tools/list curated: allowlist filtering and/or description overrides applied',
      )
    }
    if (outcome.toolPoisoning) {
      // Phase 2's tool_poisoning: report-only (Steer), same as Phase 1's
      // tools/list description injection scan — never blocks the listing.
      log.warn({ action: 'anomaly_detected', detectorId: 'tool_poisoning' }, outcome.toolPoisoning.reason)
      this.emitter.emit(
        'anomaly_detected',
        this.config.serverName,
        undefined,
        outcome.toolPoisoning.reason,
        detectionFinding(outcome.toolPoisoning, 'steer', 'low'),
      )
    }

    if (outcome.toolsListTools) {
      // The registry gets the server's own tool names, before curation:
      // per-tool toggles must be able to re-enable a tool curation hid.
      // Not awaited, so nothing else would catch what it throws.
      this.registryObserver?.observe(outcome.toolsListUpstream ?? []).catch(() => {})
      // Cache the post-curation tools/list for Phase 2's tool_poisoning
      // detector (already applied above, from this same outcome) and for
      // Phase 3's WASM rule context (`tools` field) once that lands.
      this.session.setToolsList(
        outcome.toolsListTools
          .filter((t): t is Record<string, unknown> & { name: string } => typeof t['name'] === 'string')
          .map((t) => ({
            name: t['name'],
            description: typeof t['description'] === 'string' ? t['description'] : undefined,
          })),
      )
      const serverName = this.config.serverName
      let tofu: Awaited<ReturnType<typeof checkTofu>>
      try {
        // Pinned over the server's own definitions; the curated list is read
        // only to migrate a pin taken over it by an earlier version.
        tofu = await checkTofu(
          this.config.workspaceId,
          serverName,
          outcome.toolsListPinned ?? outcome.toolsListTools,
          outcome.toolsListTools,
        )
      } catch (err) {
        // Pin storage I/O failed (disk full, permissions, ~/.intutic
        // unwritable). This is a governance-check failure like any other in
        // this package — fail-open forwards, fail-closed refuses — never a
        // silent skip either way.
        log.error({ action: 'tofu_check_error', err: (err as Error).message }, 'TOFU check failed')
        if (!this.interceptor.failOpen) {
          writeFrame(
            buildBlockResponse(
              outcome.toolsListMsgId ?? null,
              `TOFU pin check for MCP server "${serverName}" failed (could not read/write ` +
                `~/.intutic/mcp-pins/). Blocked by workspace policy (fail-closed mode). ` +
                `Contact your administrator or update mcpProxyFailBehavior to open.`,
              { code: 'TOFU_UNAVAILABLE', ruleId: 'mcpProxyFailBehavior' },
              this.interceptor.opaque,
            ),
          )
          return
        }
        process.stdout.write(outcome.line + '\n')
        return
      }

      // Phase 3's `tool_contract_changed` WASM context field mirrors this
      // check's OUTCOME, not its blocking decision — a rule may want to see
      // the mismatch even in fail-open mode, where `action.block` is false.
      // 'skipped' (no tools declared) deliberately leaves the session's
      // cached flag untouched; see SessionState.setToolContractChanged's doc.
      if (tofu.status === 'first_contact' || tofu.status === 'match' || tofu.status === 'repinned') {
        this.session.setToolContractChanged(false)
      } else if (tofu.status === 'mismatch') {
        this.session.setToolContractChanged(true)
      }

      if (tofu.status === 'first_contact') {
        log.info(
          { action: 'tofu_first_contact', serverName, fingerprint: tofu.fingerprint },
          'MCP server tool definitions pinned on first contact',
        )
      } else if (tofu.status === 'repinned') {
        const fields = {
          action: 'tofu_repinned',
          serverName,
          previousFingerprint: tofu.previousFingerprint,
          fingerprint: tofu.fingerprint,
          verified: tofu.verified,
        }
        if (tofu.verified) {
          log.info(fields, 'MCP server pin moved to the upstream definitions; the old pin still matched')
        } else {
          log.warn(
            fields,
            'MCP server pin moved to the upstream definitions; the old pin, taken over the curated list, no longer ' +
              'matched it, and cannot tell a curation change from a server change',
          )
        }
        // Visible, never blocking: a LOW finding with both fingerprints when
        // the old pin did not match; nothing when it did.
        const report = tofuReport(tofu, serverName, false)
        if (report) this.emitter.emit('mcp_server_definition_changed', serverName, undefined, report.reason, report.finding)
      } else if (tofu.status === 'mismatch') {
        const action = decideTofuAction(tofu, serverName, this.interceptor.failOpen)
        const reason = action.reason ?? 'MCP server tool definitions changed since first pinned.'
        log.warn(
          {
            action: 'mcp_server_definition_changed',
            serverName,
            previousFingerprint: tofu.previousFingerprint,
            fingerprint: tofu.fingerprint,
            blocked: action.block,
          },
          reason,
        )
        const report = tofuReport(tofu, serverName, action.block, reason)
        this.emitter.emit('mcp_server_definition_changed', serverName, undefined, reason, report?.finding)

        if (action.block) {
          writeFrame(
            buildBlockResponse(outcome.toolsListMsgId ?? null, reason, { code: 'TOOL_DEFINITIONS_CHANGED', ruleId: `tofu.${serverName}` }, this.interceptor.opaque),
          )
          return
        }
      }
    }

    process.stdout.write(outcome.line + '\n')
  }

  /**
   * Start the proxy. Spawns the real MCP server and begins proxying stdin/stdout.
   * Returns a promise that resolves when the real server exits.
   */
  private async runProxy(): Promise<void> {
    const [cmd, ...args] = this.config.realServerCommand

    log.info(
      { action: 'proxy_start', cmd, args, workspaceId: this.config.workspaceId },
      'Starting MCP governance proxy'
    )

    // Start background policy refresh (and, on the same tick, Phase 3's
    // WASM rescan — see startPolicy).
    this.startPolicy()

    // Spawn the real MCP server
    const realServer = node_child.spawn(cmd!, args, {
      stdio: ['pipe', 'pipe', 'inherit'], // inherit stderr so real server logs appear normally
    })

    this.realServer = realServer

    // Handle graceful shutdown
    const shutdown = (signal: string) => {
      log.info({ action: 'proxy_shutdown', signal }, 'Shutting down MCP governance proxy')
      this.stopPolicy()
      if (!realServer.killed) {
        realServer.kill()
      }
      process.exit(0)
    }
    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))

    // Requests forwarded to the server and not yet answered: the only ones a
    // server line can answer, and how an answer finds its inspection (see
    // processServerLine). Bounded by the number of in-flight requests; an
    // entry is removed when its answer arrives.
    const pending = new Map<string | number, PendingRequest>()

    // Real server stdout → response inspection → harness stdout. The pipe
    // this replaces forwarded bytes verbatim, which left the whole response
    // direction unscanned; see processServerLine. Line-framed like the input
    // direction (MCP stdio is newline-delimited JSON-RPC), so readline does
    // the chunk reassembly a byte pipe never had to think about.
    const serverRl = node_readline.createInterface({
      input: realServer.stdout!,
      terminal: false,
    })
    serverRl.on('line', (rawLine) => {
      this.receiveServerLine(rawLine, pending)
    })

    // Harness stdin → governance interceptor → real server stdin. Delegates
    // to the module-level `handleHarnessLine`, shared verbatim with
    // remoteBridge.ts's remote bridge mode — only `forward` differs: here it
    // writes to the spawned child process's stdin.
    const rl = node_readline.createInterface({ input: process.stdin, terminal: false })
    const chaosHooks = this.chaosHooks(pending)

    rl.on('line', (line) => {
      handleHarnessLine(line, pending, this.interceptor, (l) => {
        realServer.stdin!.write(l + '\n')
      }, this.session, chaosHooks)
    })

    rl.on('close', () => {
      log.info({ action: 'stdin_closed' }, 'Harness stdin closed — shutting down')
      this.stopPolicy()
      if (!realServer.killed) {
        realServer.kill()
      }
    })

    // Wait for the real server to exit
    return new Promise((resolve, reject) => {
      realServer.on('exit', (code, signal) => {
        log.info({ action: 'real_server_exit', code, signal }, 'Real MCP server exited')
        this.stopPolicy()
        resolve()
      })
      realServer.on('error', (err) => {
        log.error({ action: 'real_server_error', err: err.message }, 'Real MCP server process error')
        this.stopPolicy()
        reject(err)
      })
    })
  }
}
