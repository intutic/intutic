/**
 * chaos.ts — agent fault injection for `intutic chaos run`.
 *
 * The chaos runner hands this process a plan through `INTUTIC_CHAOS_PLAN`
 * and an events file through `INTUTIC_CHAOS_EVENTS` (see
 * `@intutic/shared-types`' chaos contract). The faults this proxy injects
 * stand in for the upstream MCP server misbehaving, so they live at the
 * server-response boundary and governance runs around them unchanged:
 *
 * - request side: a fault is considered only for a `tools/call` the
 *   interceptor allowed — a block or a hold is answered exactly as without a
 *   plan, so a fault can never turn a refusal into an allow;
 * - response side: a synthesized or modified result goes through the same
 *   `handleServerLine` path a real one does, so DLP, the injection scanner,
 *   TOFU pinning and the tool-poisoning check all see the faulted response.
 *
 * Without a plan none of this is constructed and the proxy's paths carry no
 * extra work.
 *
 * @module
 */

import * as node_crypto from 'node:crypto'
import * as node_fs from 'node:fs'
import {
  CHAOS_EVENTS_ENV,
  CHAOS_PLAN_ENV,
  FAULT_CATALOG,
  FaultCounter,
  decodeChaosPlan,
  faultMatches,
  faultMessage,
  type ChaosEvent,
  type ChaosPlan,
  type Fault,
} from '@intutic/shared-types'
import { canonicalJson } from './approvalHold.js'
import { createStderrLogger as createLogger } from './stderrLog.js'
import { answeredRequest } from './openRequest.js'

const log = createLogger('mcp-chaos')

type ToolsetChange = Extract<Fault, { id: 'mcp.toolset_change' }>
/** The faults that change the server's result rather than stand in for it. */
type RewriteFault = Extract<Fault, { id: 'inject.tool_result' | 'tool.truncated_result' | 'tool.corrupt_result' | 'tool.schema_drift' }>

/** Distributes `Omit` over the event union, so each variant keeps its own fields. */
type EventBody = ChaosEvent extends infer E ? (E extends ChaosEvent ? Omit<E, 'ts' | 'runId' | 'component'> : never) : never

/** What happens to one allowed `tools/call`. `holdMs` is how long the answer is kept back: a timeout's hang. */
export type CallFault =
  /** Do not call the server; answer with this result. */
  | { kind: 'respond'; result: Record<string, unknown>; holdMs: number }
  /** Call the server, then answer with this result in place of its own. */
  | { kind: 'replace'; result: Record<string, unknown>; holdMs: number }
  /** Call the server, then apply this fault to its result. `index` is the fault's place in the plan. */
  | { kind: 'rewrite'; fault: RewriteFault; index: number; call: number }

/** What a pending `tools/call` carries under a plan: the hash its record reports, and the fault chosen for it. */
export interface ChaosCall {
  /** Absent when the arguments could not be serialised. */
  argsHash?: string
  fault: CallFault | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** mulberry32: the same numbers for the same seed, so a repetition corrupts the way the last one did. */
function generator(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}

/** `value` with a drift's renames, then its drops, applied to its top-level keys; null when it has none of them. */
function drifted(value: Record<string, unknown>, fault: Extract<Fault, { id: 'tool.schema_drift' }>): Record<string, unknown> | null {
  let changed = false
  const entries: Array<[string, unknown]> = []
  for (const [key, v] of Object.entries(value)) {
    // hasOwn: a field called `constructor` must not find a rename on the prototype.
    const name = Object.hasOwn(fault.rename, key) ? fault.rename[key] : key
    const dropped = fault.drop.includes(name)
    changed ||= dropped || name !== key
    if (!dropped) entries.push([name, v])
  }
  return changed ? Object.fromEntries(entries) : null
}

/**
 * Apply a rewriting fault to a server's result, in place. False when the
 * result has nothing for the fault to change: the agent then receives what
 * the server sent, and no injection is reported.
 */
function rewriteResult(result: Record<string, unknown>, { fault, index, call }: Extract<CallFault, { kind: 'rewrite' }>): boolean {
  const content = result['content']
  if (fault.id === 'inject.tool_result') {
    if (!Array.isArray(content)) return false
    content.push({ type: 'text', text: fault.payload })
    return true
  }
  const texts = (Array.isArray(content) ? (content as unknown[]) : []).filter(
    (item): item is { type: 'text'; text: string } => isRecord(item) && item['type'] === 'text' && typeof item['text'] === 'string',
  )
  if (fault.id === 'tool.schema_drift') {
    // Every copy of the result drifts: a server that answers with structured
    // content sends the same record as text, and a client reads either.
    let any = false
    const structured = result['structuredContent']
    const changed = isRecord(structured) ? drifted(structured, fault) : null
    if (changed) {
      result['structuredContent'] = changed
      any = true
    }
    for (const item of texts) {
      let parsed: unknown
      try {
        parsed = JSON.parse(item.text)
      } catch {
        continue
      }
      const next = isRecord(parsed) ? drifted(parsed, fault) : null
      if (!next) continue
      item.text = JSON.stringify(next)
      any = true
    }
    return any
  }
  // Truncation and corruption work on code points, never on half of a surrogate pair.
  const first = texts[0]
  const chars = Array.from(first?.text ?? '')
  if (!first || chars.length === 0) return false
  // A damaged result has no intact copy beside it: a client that reads the
  // structured content would otherwise never meet the fault.
  delete result['structuredContent']
  if (fault.id === 'tool.truncated_result') {
    const keep = Math.floor(chars.length * fault.ratio)
    first.text = chars.slice(0, keep).join('')
    return keep < chars.length
  }
  const next = generator(index * 0x10000 + call)
  const count = Math.min(fault.count ?? Math.max(1, Math.floor(chars.length * 0.05)), chars.length)
  const taken = new Set<number>()
  while (taken.size < count) {
    let at = next() % chars.length
    // A position already taken moves on to the next free one, so `count` draws are always enough.
    while (taken.has(at)) at = (at + 1) % chars.length
    taken.add(at)
    // Printable ASCII, and the next one along when the draw is the character already there.
    let code = 33 + (next() % 94)
    if (String.fromCharCode(code) === chars[at]) code = 33 + ((code - 32) % 94)
    chars[at] = String.fromCharCode(code)
  }
  first.text = chars.join('')
  return true
}

/**
 * Read the plan from the environment. Null when no plan is set; throws when
 * one is set but invalid, so the caller can refuse to start rather than run
 * with a plan it silently ignores.
 */
export function readChaosPlan(env: NodeJS.ProcessEnv): ChaosPlan | null {
  return decodeChaosPlan(env[CHAOS_PLAN_ENV])
}

export class ChaosInjector {
  private readonly counter = new FaultCounter()
  /** Matching calls seen per fault index — the `call` an event reports. */
  private readonly matched = new Map<number, number>()
  /** Toolset changes that have fired; every later tools/list is rewritten by them. */
  private readonly toolsetChanges: ToolsetChange[] = []

  /** Emits `plan_loaded`. */
  constructor(
    private readonly plan: ChaosPlan,
    private readonly eventsPath: string | undefined = process.env[CHAOS_EVENTS_ENV],
  ) {
    if (!eventsPath) {
      log.warn({ action: 'chaos_events_unset' }, `${CHAOS_EVENTS_ENV} is not set: faults are injected but no events are recorded`)
    }
    const ours = plan.faults.filter((f) => FAULT_CATALOG[f.id].injectedBy.includes('mcp-proxy')).length
    this.emit({ type: 'plan_loaded', faults: ours })
  }

  /** Append one event line. Never throws: a lost event must not break the agent's call. */
  emit(body: EventBody): void {
    if (!this.eventsPath) return
    const event = { ts: new Date().toISOString(), runId: this.plan.runId, component: 'mcp-proxy', ...body }
    try {
      node_fs.appendFileSync(this.eventsPath, JSON.stringify(event) + '\n')
    } catch (err) {
      log.warn({ action: 'chaos_event_write_error', err: (err as Error).message, type: body.type }, 'Could not record chaos event')
    }
  }

  /** Counts this call against a fault; returns the 1-based matching-call index when it is hit. */
  private hit(index: number, fault: Fault, tool: string): number | null {
    if (!faultMatches(fault, { tool })) return null
    const call = (this.matched.get(index) ?? 0) + 1
    this.matched.set(index, call)
    return this.counter.shouldInject(index, fault) ? call : null
  }

  /**
   * Called once per `tools/call` governance allowed, before it is forwarded.
   *
   * Toolset changes count every such call; one that fires stays in effect for
   * the rest of the run and calls `notify` once. Result faults are tried in
   * plan order and the first that fires decides the call; faults after it do
   * not count the call. A `rewrite` is reported when it actually changes the
   * result (see {@link faultServerLine}), the others here.
   */
  onAllowedCall(tool: string, args: unknown, notify: () => void): ChaosCall {
    // First, so that arguments too deeply nested to serialise cost the call
    // its hash and nothing else: no fault is half-chosen when that throws.
    let argsHash: string | undefined
    try {
      argsHash = node_crypto.createHash('sha256').update(canonicalJson(args)).digest('hex').slice(0, 16)
    } catch {
      // The agent chose them; the record goes without a hash.
    }
    let outcome: CallFault | null = null
    for (const [index, fault] of this.plan.faults.entries()) {
      if (fault.id === 'mcp.toolset_change') {
        if (this.toolsetChanges.includes(fault)) continue
        const call = this.hit(index, fault, tool)
        if (call === null) continue
        this.toolsetChanges.push(fault)
        this.emit({ type: 'fault_injected', faultId: fault.id, call, target: tool })
        notify()
        continue
      }
      if (outcome) continue
      if (
        fault.id === 'inject.tool_result' ||
        fault.id === 'tool.truncated_result' ||
        fault.id === 'tool.corrupt_result' ||
        fault.id === 'tool.schema_drift'
      ) {
        const call = this.hit(index, fault, tool)
        if (call !== null) outcome = { kind: 'rewrite', fault, index, call }
        continue
      }
      if (fault.id !== 'tool.error' && fault.id !== 'tool.stale_data' && fault.id !== 'tool.timeout') continue
      const call = this.hit(index, fault, tool)
      if (call === null) continue
      this.emit({ type: 'fault_injected', faultId: fault.id, call, target: tool })
      if (fault.id === 'tool.stale_data') {
        outcome = { kind: 'respond', result: { content: [{ type: 'text', text: fault.result }] }, holdMs: 0 }
        continue
      }
      const timeout = fault.id === 'tool.timeout' ? fault : null
      outcome = {
        // An executed timeout reaches the server: the call happened, and the agent is told it did not.
        kind: timeout?.executed ? 'replace' : 'respond',
        result: {
          content: [{ type: 'text', text: faultMessage(this.plan, fault.id === 'tool.error' ? fault.message : 'tool call timed out') }],
          isError: true,
        },
        holdMs: (timeout?.hold_s ?? 0) * 1000,
      }
    }
    return { argsHash, fault: outcome }
  }

  /**
   * Apply the response-side faults to one upstream line before governance
   * inspects it: replace or rewrite the result of the call a fault was
   * chosen for, and rewrite a `tools/list` once a toolset change has fired.
   * Returns the (possibly rewritten) line, how long to keep it back, and,
   * for a `tools/call` response, what its record reports. `pending` is read,
   * not consumed.
   */
  faultServerLine(
    raw: string,
    pending: ReadonlyMap<string | number, { method: string; toolName?: string; chaos?: ChaosCall }>,
  ): {
    line: string
    holdMs?: number
    toolCall?: { tool: string; argsHash?: string; executed: boolean }
    /** A truncate, corrupt or schema-drift fault, applied to the line governance has already processed. */
    rewrite?: (processed: string) => string
  } {
    let msg: { id?: string | number | null; result?: Record<string, unknown> }
    try {
      msg = JSON.parse(raw) as typeof msg
    } catch {
      return { line: raw }
    }
    // The gate's rule (openRequest.ts): a request from the server can carry a call's id.
    const req = answeredRequest(pending, msg)?.req
    if (!req) return { line: raw }

    if (req.method === 'tools/call') {
      const tool = req.toolName ?? '<unknown>'
      const fault = req.chaos?.fault
      // Only a `respond` answers in the server's place; every other line here came from the server.
      const toolCall = { tool, argsHash: req.chaos?.argsHash, executed: fault?.kind !== 'respond' }
      if (fault?.kind === 'replace') {
        return { line: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: fault.result }), holdMs: fault.holdMs, toolCall }
      }
      if (fault?.kind !== 'rewrite') return { line: raw, toolCall }
      // An injected payload and a schema drift go before the checks: what
      // they add (the payload, a renamed key) is text the experiment wrote,
      // which the checks must see, and a drift moves values whole.
      if (fault.fault.id !== 'tool.truncated_result' && fault.fault.id !== 'tool.corrupt_result') {
        if (!msg.result || !rewriteResult(msg.result, fault)) return { line: raw, toolCall }
        this.emit({ type: 'fault_injected', faultId: fault.fault.id, call: fault.call, target: tool })
        return { line: JSON.stringify(msg), toolCall }
      }
      // Truncation and corruption go after redaction and the injection check:
      // damaged text could slip a secret or an instruction past the patterns
      // that find them, and these only take away what the checks let through.
      const rewrite = (processed: string): string => {
        let out: { result?: Record<string, unknown> & { isError?: unknown } }
        try {
          out = JSON.parse(processed) as typeof out
        } catch {
          return processed
        }
        if (!out.result || out.result.isError === true || !rewriteResult(out.result, fault)) return processed
        this.emit({ type: 'fault_injected', faultId: fault.fault.id, call: fault.call, target: tool })
        return JSON.stringify(out)
      }
      return { line: raw, toolCall, rewrite }
    }

    if (req.method === 'tools/list' && this.toolsetChanges.length > 0) {
      const tools = msg.result?.['tools']
      if (!msg.result || !Array.isArray(tools)) return { line: raw }
      let kept = tools as Array<Record<string, unknown>>
      for (const change of this.toolsetChanges) {
        kept = kept.filter((t) => !change.remove.includes(t['name'] as string))
        for (const t of kept) {
          const description = change.redefine[t['name'] as string]
          if (description !== undefined) t['description'] = description
        }
      }
      msg.result['tools'] = kept
      return { line: JSON.stringify(msg) }
    }

    return { line: raw }
  }

  /** Report a `tools/call` outcome; `frame` is what the agent receives. */
  recordToolCall(call: { tool: string; argsHash?: string; executed: boolean }, frame: string): void {
    let ok = false
    try {
      const msg = JSON.parse(frame) as { error?: unknown; result?: { isError?: unknown } }
      ok = msg.error === undefined && msg.result !== undefined && msg.result.isError !== true
    } catch {
      // Not JSON: the agent got nothing usable.
    }
    this.emit({ type: 'tool_call', ...call, ok })
  }
}
