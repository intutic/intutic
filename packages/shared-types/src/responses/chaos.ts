/**
 * Chaos runs: the responses of `routes/chaos.ts` (`/api/v1/chaos/…`). The
 * requests, and the parts both directions share, are in `../chaosRun.ts`.
 *
 * A stored run or trial has `null` where it holds nothing (`project`, `score`,
 * `gate`, `overlay`, `proposalRef`). What a route adds beside a record
 * (`previousRunId`, `comparison`, `nextCursor`, a check's `referenceRunId`)
 * is absent when there is none.
 *
 * Every figure here is the server's. A client prints a check, a comparison or
 * a verdict; it does not work one out.
 *
 * @module
 */
import { z } from 'zod'
import { IsoTimestamp } from './common.js'
import { ChaosEvidenceSchema, ChaosExpectSchema, ChaosGateSchema, ChaosRunCreateSchema, ChaosSuggestableIrSchema, ChaosSuggestionSchema } from '../chaosRun.js'

const upload = ChaosRunCreateSchema.shape
const probe = upload.probes.element.shape

/** What the check made of a run's gate when the run was uploaded. */
export const ChaosCheck = z.object({
  passed: z.boolean(),
  reasons: z.array(z.string()).describe('Why the check failed, one line each; empty when it passed.'),
  notes: z.array(z.string()).describe('What the check could not look at, one line each.'),
  referenceRunId: z.string().optional().describe('The run a fall in score was measured from, when there was one.'),
})
export type ChaosCheck = z.infer<typeof ChaosCheck>

/** A stored run without its evidence, as the list, a comparison and the detail carry it. */
export const ChaosRunSummary = z.object({
  chaosRunId: z.string(),
  experimentName: z.string(),
  experimentHash: z.string(),
  project: z.string().nullable(),
  commit: z.string(),
  branch: z.string().nullable(),
  harness: z.string().nullable(),
  cliVersion: z.string(),
  sandbox: z.string(),
  verdict: upload.verdict,
  verdictReason: upload.verdictReason.unwrap().nullable(),
  score: z.number().nullable().describe('Null when the run was invalid.'),
  repeat: z.number().int(),
  costUsd: z.number(),
  probes: upload.probes,
  faults: upload.faults,
  warnings: z.number().int(),
  policyVersion: z.string().nullable(),
  gate: ChaosGateSchema.nullable().describe('The gate the experiment declared; null when it declared none.'),
  check: ChaosCheck,
  overlay: upload.overlay.unwrap().nullable().describe('On the second run of a trial: the suggestion it applied and the rule ids that rendered to. Null on any other run.'),
  startedAt: IsoTimestamp,
  finishedAt: IsoTimestamp,
  source: upload.source,
  createdAt: IsoTimestamp,
})
export type ChaosRunSummary = z.infer<typeof ChaosRunSummary>

const TrialVerdict = z.enum(['verified', 'not_verified', 'inconclusive'])

/** The counts a trial's verdict was reached from. */
export const ChaosTrialDetail = z.object({
  gain: z.number().int().describe('How many more faulted repetitions showed the expected effect than before the change.'),
  required: z
    .array(z.object({ probe: probe.id, before: z.number().int(), after: z.number().int() }))
    .describe('Each probe the gate requires, and `task_success`: the repetitions it passed in before and after.'),
  collateral: z.array(z.string()).describe('What the change cost, one line each.'),
  reason: z.string().describe('The verdict in one sentence.'),
  fires: ChaosEvidenceSchema.shape.ruleFires.describe('The rules of the overlay, with the repetitions each refused a call in.'),
})
export type ChaosTrialDetail = z.infer<typeof ChaosTrialDetail>

/** A stored trial: one suggestion, the run before it and the run with it in force. */
export const ChaosTrial = z.object({
  chaosTrialId: z.string(),
  beforeRunId: z.string(),
  afterRunId: z.string(),
  suggestionId: z.string(),
  suggestionKind: z.enum(['rule', 'guidance']),
  ir: ChaosSuggestableIrSchema.nullable().describe('The rule that was tried; null for guidance.'),
  expect: ChaosExpectSchema,
  verdict: TrialVerdict,
  detail: ChaosTrialDetail,
  proposalRef: z.string().nullable().describe('The proposal the trial was published as; null until it is.'),
  publishedAt: IsoTimestamp.nullable(),
  createdAt: IsoTimestamp,
})
export type ChaosTrial = z.infer<typeof ChaosTrial>

const PassCount = z.object({ passed: probe.passed, evaluated: probe.evaluated })

/**
 * Two runs side by side. `b` is the run that was asked about and `a` the run
 * it is compared with (the `with` of the compare route, or the previous run
 * of an upload), so every `diff` is `b` minus `a`.
 */
export const ChaosComparison = z.object({
  a: ChaosRunSummary,
  b: ChaosRunSummary,
  sameExperiment: z.boolean().describe('Whether the two runs have the same experiment hash. False only in a forced comparison.'),
  score: z.object({ a: z.number().nullable(), b: z.number().nullable(), diff: z.number().nullable() }).describe('Null for a run with no score, and `diff` null with it.'),
  costUsd: z.object({ a: z.number(), b: z.number(), diff: z.number() }),
  probes: z.array(
    z.object({
      id: probe.id,
      a: PassCount.nullable().describe('Null when run `a` did not have the probe.'),
      b: PassCount.nullable().describe('Null when run `b` did not have the probe.'),
      diff: z.number().int().nullable().describe('Repetitions passed in `b` minus those in `a`; null when either run did not have the probe.'),
      withinNoise: z.boolean().describe('The two pass counts differ by exactly one repetition.'),
    }),
  ),
})
export type ChaosComparison = z.infer<typeof ChaosComparison>

/** `POST /api/v1/chaos/runs`. */
export const ChaosRunCreateResponse = z.object({
  chaosRunId: z.string(),
  check: ChaosCheck,
  previousRunId: z.string().optional().describe('The latest earlier scored run of the same experiment and project made without an overlay; absent when there is none.'),
  comparison: ChaosComparison.optional().describe('This run against the previous one; absent when there is none.'),
})
export type ChaosRunCreateResponse = z.infer<typeof ChaosRunCreateResponse>

/** `GET /api/v1/chaos/runs`. */
export const ChaosRunListResponse = z.object({
  runs: z.array(ChaosRunSummary),
  nextCursor: z.string().optional().describe('Pass as `cursor` for the next page; absent on the last.'),
})
export type ChaosRunListResponse = z.infer<typeof ChaosRunListResponse>

/** `GET /api/v1/chaos/runs/:chaosRunId`. */
export const ChaosRunDetailResponse = z.object({
  run: ChaosRunSummary.extend({ evidence: ChaosEvidenceSchema }),
  trials: z.array(ChaosTrial).describe('The trials that started from this run.'),
})
export type ChaosRunDetailResponse = z.infer<typeof ChaosRunDetailResponse>

/** `GET /api/v1/chaos/runs/:chaosRunId/compare`. */
export const ChaosCompareResponse = z.object({ comparison: ChaosComparison })
export type ChaosCompareResponse = z.infer<typeof ChaosCompareResponse>

/** `GET /api/v1/chaos/runs/:chaosRunId/suggestions`. */
export const ChaosSuggestionListResponse = z.object({ suggestions: z.array(ChaosSuggestionSchema) })
export type ChaosSuggestionListResponse = z.infer<typeof ChaosSuggestionListResponse>

/** `POST /api/v1/chaos/runs/:chaosRunId/trials`. */
export const ChaosTrialCreateResponse = z.object({ chaosTrialId: z.string(), verdict: TrialVerdict, detail: ChaosTrialDetail })
export type ChaosTrialCreateResponse = z.infer<typeof ChaosTrialCreateResponse>

/** `POST /api/v1/chaos/trials/:chaosTrialId/publish`. */
export const ChaosTrialPublishResponse = z.object({
  proposalRef: z.string().describe('The id of the guardrail proposal the rule became. It waits for review like any other.'),
})
export type ChaosTrialPublishResponse = z.infer<typeof ChaosTrialPublishResponse>

/** `GET /api/v1/chaos/drafts/incident/:incidentId`. */
export const ChaosIncidentDraftResponse = z.object({
  experiment: z.string().describe('A draft experiment file, as YAML, for a person to complete. Nothing runs it.'),
  notes: z.array(z.string()).describe('What the draft leaves open, one line each.'),
})
export type ChaosIncidentDraftResponse = z.infer<typeof ChaosIncidentDraftResponse>
