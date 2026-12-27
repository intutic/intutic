/**
 * dlpPii.ts — the PII detectors, and this proxy's own setting for them.
 *
 * The detectors live in `@intutic/shared-types` (`piiDetect.ts`), which the
 * control plane's AgentCore Gateway check runs too; they are re-exported
 * here for `dlp.ts` and the conformance vectors (`__tests__/dlpPii.test.ts`).
 *
 * @module
 */

import { PII_DETECTOR_IDS } from '@intutic/shared-types'
import type { PiiDetectorId, PiiDetectorSettings } from '@intutic/shared-types'

export { PII_DETECTORS, detectPii, findPii, type PiiDetector } from '@intutic/shared-types'

/**
 * The detectors an `INTUTIC_MCP_DLP_DETECTORS` value names — a JSON object of
 * detector id → `off` | `redact` | `block` — with their actions. Detectors it
 * leaves out are not listed: they keep their defaults, or the workspace's
 * action (`effectivePiiActions` in `@intutic/shared-types`). Never throws,
 * like the other `INTUTIC_MCP_*` JSON settings: an unparseable value, an
 * unknown id or an unknown action is reported in `problems` and that entry is
 * left out, so it keeps its default, which for card, IBAN and SSN is on.
 */
export function parseLocalPiiActions(raw: string | undefined): {
  configured: PiiDetectorSettings
  problems: string[]
} {
  const configured: PiiDetectorSettings = {}
  if (!raw) return { configured, problems: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { configured, problems: ['INTUTIC_MCP_DLP_DETECTORS is not valid JSON; using the defaults'] }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { configured, problems: ['INTUTIC_MCP_DLP_DETECTORS is not a JSON object; using the defaults'] }
  }
  const problems: string[] = []
  for (const [id, action] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(PII_DETECTOR_IDS as readonly string[]).includes(id)) {
      problems.push(`INTUTIC_MCP_DLP_DETECTORS names unknown detector ${id}; known: ${PII_DETECTOR_IDS.join(', ')}`)
    } else if (action !== 'off' && action !== 'redact' && action !== 'block') {
      problems.push(`INTUTIC_MCP_DLP_DETECTORS sets ${id} to ${String(action)}; only off, redact and block exist`)
    } else {
      configured[id as PiiDetectorId] = action
    }
  }
  return { configured, problems }
}
