/**
 * A trial's rule as a rule file: the suggestion rendered by the guardrail
 * renderers into one `chaos-trial-<id>.md`, which the runner puts
 * in each repetition's rules directory beside copies of the files the proxy
 * would have read anyway. The file only adds to what is in force: a kind
 * outside the three is refused, a `forbid_after` keeps the built-in pairs it
 * would otherwise replace, and a `max_calls` must be tighter than the limit
 * already in force. The suggestion itself is the server's; nothing here
 * decides one.
 *
 * @module
 */

import {
  ChaosSuggestionSchema,
  parseFrontMatterEnforcing,
  proxyHookRule,
  renderFrontMatterLines,
  renderGuardrailSopFile,
  renderHookRuleFrontMatterLine,
  splitFrontMatter,
  SUGGESTABLE_IR_KINDS,
  type ChaosSuggestion,
  type ParsedFrontMatter,
} from '@intutic/shared-types'
import { markedNotEnforced } from '@intutic/sync-daemon'

/**
 * The proxy's own `forbid_after` pairs (`FORBIDDEN_SUCCESSIONS` in
 * `packages/proxy/src/plugins/anomaly/detectors.rs`), in force only while no
 * loaded rule file declares a pair: declaring any replaces them.
 */
export const BUILT_IN_FORBID_AFTER: ReadonlyArray<readonly [string, string]> = [
  ['action:pii_export', 'action:http_post'],
  ['action:secret_read', 'action:http_post'],
]

export interface Overlay {
  /** The suggestion's id. */
  id: string
  /** The ids the proxy reports when the rule refuses (Amendment B, B5); empty for guidance. */
  ruleIds: string[]
  fileName: string
  text: string
}

/**
 * Render a suggestion as an overlay rule file. `inForce` is the text of each
 * rule file the repetition's proxy loads beside it. Throws, saying why, for a
 * suggestion that carries no rule or guidance, a rule kind outside
 * `SUGGESTABLE_IR_KINDS`, or a `max_calls` that would not tighten a limit
 * already in force. `use` says, in the file's body, whether the rule is on
 * trial or applied for good by `intutic chaos apply`.
 */
export function renderOverlay(suggestion: ChaosSuggestion, inForce: readonly string[], use: 'trial' | 'apply' = 'trial'): Overlay {
  if (suggestion.kind === 'agent_change') throw new Error(`suggestion ${suggestion.id} is a note for a person and carries no rule to trial`)
  if (suggestion.kind === 'rule' && !(SUGGESTABLE_IR_KINDS as readonly string[]).includes(suggestion.ir.kind)) {
    throw new Error(`a trial adds a ${SUGGESTABLE_IR_KINDS.join(', ')} rule only, not ${suggestion.ir.kind}`)
  }
  // The server's words become a file the proxy parses: only what the contract allows.
  const parsed = ChaosSuggestionSchema.safeParse(suggestion)
  if (!parsed.success) throw new Error(`suggestion ${String(suggestion.id).slice(0, 64)} is not a valid suggestion`)
  const s = parsed.data
  const fileName = `chaos-trial-${s.id}.md`
  if (s.kind === 'guidance') {
    return { id: s.id, ruleIds: [], fileName, text: renderGuardrailSopFile({ lines: '', title: s.title, body: s.guidance, shadow: false }) }
  }
  if (s.kind !== 'rule') throw new Error(`suggestion ${s.id} carries no rule to trial`)

  const enforced = inForce.filter((text) => !markedNotEnforced(text)).map((text) => parseFrontMatterEnforcing(splitFrontMatter(text).front)).filter(forEveryone)
  const ir = s.ir
  let lines: string
  let ruleId: string
  switch (ir.kind) {
    case 'hook_rule':
      ruleId = `chaos.${s.id}`
      lines = renderHookRuleFrontMatterLine(proxyHookRule(ruleId, ir, s.title))
      break
    case 'forbid_after': {
      ruleId = `forbid_after.${ir.first}->${ir.then}`
      const declared = enforced.some((fm) => fm.forbidAfter.length > 0)
      const builtIns = declared ? [] : BUILT_IN_FORBID_AFTER.map(([first, then]) => ({ kind: 'forbid_after' as const, first, then }))
      lines = renderFrontMatterLines([ir, ...builtIns])
      break
    }
    case 'max_calls': {
      ruleId = `max_calls.${ir.token}`
      const limits = enforced.flatMap((fm) => fm.maxCalls).filter(([token]) => token.toLowerCase() === ir.token.toLowerCase())
      const lowest = Math.min(...limits.map(([, n]) => n))
      if (ir.limit >= lowest) {
        throw new Error(`a rule file in force already limits ${ir.token} to ${lowest} calls; a trial may only set a lower limit, not ${ir.limit}`)
      }
      lines = renderFrontMatterLines([ir])
      break
    }
  }
  return {
    id: s.id,
    ruleIds: [ruleId],
    fileName,
    text: renderGuardrailSopFile({
      lines,
      title: s.title,
      body: use === 'apply' ? `Applied from chaos suggestion ${s.id}.` : `A rule on trial from chaos suggestion ${s.id}.`,
      shadow: false,
    }),
  }
}

/** Whether the proxy applies a file's rules to every caller: enforcing, not scoped to roles. */
function forEveryone(fm: ParsedFrontMatter): boolean {
  return fm.mode === 'enforce' && fm.roles.length === 0
}
