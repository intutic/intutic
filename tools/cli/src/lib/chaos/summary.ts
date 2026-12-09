/**
 * A chaos report as the summary an upload carries.
 *
 * An allow-list: each field is copied by name, and the result is parsed with
 * the upload's own strict schema, so a field added to the report is not
 * uploaded until someone adds it here and there. The agent command, the
 * verify command, the description, the warnings' text and every path stay in
 * the report.
 *
 * @module
 */

import { ChaosRunCreateSchema, type ChaosEvidence, type ChaosRunCreate } from '@intutic/shared-types'
import type { ChaosReport } from './runner.js'

/** What an upload says that the report does not hold. */
export interface SummaryOptions {
  /** The label runs are grouped under. */
  project?: string
  source: ChaosRunCreate['source']
  /** Each fault with how often it was injected, from the events (`injectedCounts`). */
  faults: ChaosRunCreate['faults']
  /** On the second run of a trial: the suggestion applied and the rule ids it rendered to. */
  overlay?: ChaosRunCreate['overlay']
}

/** Throws when the report does not say what it ran on, or the summary is not one the schema takes. */
export function toRunSummary(report: ChaosReport, evidence: ChaosEvidence, options: SummaryOptions): ChaosRunCreate {
  const { experiment, context, verdict } = report
  if (!context) throw new Error('the report does not record the commit and experiment hash it ran on, so it cannot be uploaded')
  const gate = experiment.gate
  const parsed = ChaosRunCreateSchema.safeParse({
    experimentName: experiment.name,
    experimentHash: context.experimentHash,
    project: options.project,
    commit: context.commit,
    branch: context.branch,
    cliVersion: context.cliVersion,
    sandbox: report.sandbox,
    verdict: verdict.kind,
    // The code, never the sentence: it can quote a tool name the agent chose or an exception's path.
    verdictReason: verdict.kind === 'scored' ? undefined : verdict.code,
    score: verdict.kind === 'invalid' ? undefined : verdict.score,
    repeat: experiment.repeat,
    costUsd: report.repetitions.reduce((sum, r) => sum + r.costUsd, 0),
    probes: report.probes.map((p) => ({ id: p.id, weight: p.weight, passed: p.passes, evaluated: p.evaluated })),
    faults: options.faults,
    warnings: report.warnings.length,
    policyVersion: context.policyVersion,
    gate: gate && { minScore: gate.min_score, require: gate.require, maxDrop: gate.max_drop, referenceBranch: gate.reference_branch },
    evidence,
    overlay: options.overlay,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    source: options.source,
  })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`the summary is not one an upload takes: ${issue?.path.join('.') || '(top level)'}: ${issue?.message ?? 'invalid'}`)
  }
  return parsed.data
}
