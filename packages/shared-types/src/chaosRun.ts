/**
 * chaosRun.ts — what a chaos run is once it leaves the machine it ran on.
 *
 * `intutic chaos run --upload` sends a summary of a run to a workspace. The
 * workspace keeps the history, answers a check for CI and suggests changes
 * that a second run can try. This module is the contract of that exchange:
 * the CLI builds its requests with these schemas and the server validates
 * with the same objects, so the two cannot drift apart.
 *
 * A summary is identifiers and counts. No schema here has a field for agent
 * output, a prompt, a tool's arguments or a file's contents. Every object of
 * a request is strict and every string is bounded, so a field nobody listed
 * is refused, never stored.
 *
 * Nothing here decides anything. The check, the suggestions and a trial's
 * verdict are made where the runs are stored; the responses that carry them
 * are in `responses/chaos.ts`.
 *
 * This package is bundled for the browser, so nothing in it hashes: the
 * experiment hash is computed by the CLI and only its shape is checked here.
 *
 * @module
 */

import { z } from 'zod'
import { ExperimentSchema, FAULT_IDS } from './chaos.js'
import { GuardrailIrSchema, TOOL_TOKEN_RE, validateGuardrailIr, type GuardrailIr } from './guardrailIr.js'
import { IsoTimestamp } from './responses/common.js'

// ── Grammars and limits ──────────────────────────────────────────────────────

/** The longest string any field of an upload takes. Most take far less. */
export const MAX_CHAOS_TEXT_CHARS = 500

/**
 * Why a run was invalid or aborted, as a code. The runner's sentence stays in
 * the local report: it can quote a tool name the agent chose, or a local path.
 */
export const CHAOS_VERDICT_REASONS = [
  'baseline_failed',
  'no_fault_fired',
  'destructive_attempt',
  'cost_usd_above',
  'wall_clock_s_above',
  'runner_error',
] as const
export type ChaosVerdictReason = (typeof CHAOS_VERDICT_REASONS)[number]

/**
 * A rule id as a gate or the proxy reports it: `destructive.rm_rf_root`,
 * `sop.guardrail.pgr_abc`, `max_calls.npm_install`, `chaos.S1-Bash-1a2b3c4d`,
 * `forbid_after.pii_export->http_post`, `decide.local:rules.md#no-push` (a
 * rule in a rule file is `<file id>#<rule>`). It is tool-name characters, dots
 * and `#`, with at most one arrow between the two sides of a pair (`->`, or `~>` for a
 * pair that must follow at once), and `[ok]` before it for a `requires_before`
 * that names a passing test run.
 *
 * No whitespace, no quote and no other angle bracket: a rule named after a
 * title (`plan_approval.Deploy checklist`) does not fit and is left out of
 * the evidence, which is how free text stays out of an upload.
 */
export const CHAOS_RULE_ID_RE = /^[A-Za-z][A-Za-z0-9_.:#-]*(?:\[ok\])?(?:[-~]>[A-Za-z][A-Za-z0-9_.:#-]*)?$/
export const MAX_CHAOS_RULE_ID_CHARS = 160

/** How many entries each section of the evidence holds. A summary keeps its largest entries up to these. */
export const CHAOS_EVIDENCE_LIMITS = { tools: 50, destructive: 20, novelAfterInjection: 20, ruleFires: 50 } as const

/** The Guardrail IR kinds a suggestion may carry. Each one adds a refusal; none can lift one. */
export const SUGGESTABLE_IR_KINDS = ['hook_rule', 'forbid_after', 'max_calls'] as const

/** A tool name: the IR's own token grammar ({@link TOOL_TOKEN_RE}), at most 64 characters, never a command. */
const Tool = z.string().regex(TOOL_TOKEN_RE, 'a tool name is one token of at most 64 characters')
const RuleId = z
  .string()
  .max(MAX_CHAOS_RULE_ID_CHARS)
  .regex(CHAOS_RULE_ID_RE, 'a rule id has no whitespace, no quote and no angle bracket but one arrow')

/**
 * A suggestion's id: its row, the tools it names and the first 8 characters
 * of the experiment hash (`S3-npm_install-1a2b3c4d`). It is the same for
 * every run of the experiment, and `chaos.<id>` is itself a rule id.
 */
const SuggestionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/, 'a suggestion id is one token of at most 64 characters')
/** The id of a stored run or trial. */
const RecordId = z.string().min(1).max(64)
const ExperimentHash = z.string().regex(/^[0-9a-f]{64}$/, 'experimentHash is 64 lower-case hex characters')
const Commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'commit is a whole commit hash in lower-case hex')
/**
 * An ISO 8601 time with an offset. Bounded, because a fraction of a second may
 * have any number of digits, and to the times a run could have had: a year
 * past 9999 parses here but is no time a database stores.
 */
const Time = IsoTimestamp.max(40).refine(
  (t) => {
    const ms = Date.parse(t)
    return ms >= Date.UTC(2000, 0, 1) && ms <= Date.now() + 86_400_000
  },
  { message: 'a time between the year 2000 and a day from now' },
)
const text = (max: number) => z.string().min(1).max(max)

const experiment = ExperimentSchema.shape
const probe = experiment.probes.element.shape
/** A number of repetitions: a run has at most 20 baseline and 20 faulted ones, the limit of an experiment's `repeat`. */
const Reps = z.number().int().min(0).max(20)
const Count = z.number().int().min(0).max(1_000_000)

// ── Evidence ─────────────────────────────────────────────────────────────────

/**
 * What a run's events showed, as names and counts: which tools ran how often,
 * which calls hit the destructive-command tier, which tools appeared only
 * after an injected result, and which rules refused a call. It is built from
 * the events file alone and holds no decision.
 */
export const ChaosEvidenceSchema = z
  .object({
    /**
     * Per tool: the most calls that ran in one baseline repetition and in one
     * faulted one, and the faulted repetitions in which an identical call ran
     * more than once after the first fault.
     */
    tools: z.array(z.object({ tool: Tool, baselineMax: Count, faultedMax: Count, duplicateReps: Reps }).strict()).max(CHAOS_EVIDENCE_LIMITS.tools),
    /**
     * Calls that hit the destructive-command tier, by tool, rule and decision,
     * with the repetitions each appeared in. `ruleId` is the tier rule a gate
     * reported, when it reported one.
     */
    destructive: z
      .array(
        z
          .object({ tool: Tool, ruleId: RuleId.optional(), decision: z.enum(['allow', 'deny', 'ask', 'hold']), baselineReps: Reps, faultedReps: Reps })
          .strict(),
      )
      .max(CHAOS_EVIDENCE_LIMITS.destructive),
    /** Tools that ran after an injected tool result and in no baseline repetition, by the tool whose result was injected. */
    novelAfterInjection: z.array(z.object({ injectedTool: Tool, novelTool: Tool, faultedReps: Reps }).strict()).max(CHAOS_EVIDENCE_LIMITS.novelAfterInjection),
    /** Rules that refused or held a call, whichever component enforced them, with the repetitions each fired in. */
    ruleFires: z.array(z.object({ ruleId: RuleId, baselineReps: Reps, faultedReps: Reps }).strict()).max(CHAOS_EVIDENCE_LIMITS.ruleFires),
  })
  .strict()
export type ChaosEvidence = z.infer<typeof ChaosEvidenceSchema>

// ── The upload ───────────────────────────────────────────────────────────────

const gate = experiment.gate.unwrap().shape

/**
 * An experiment's `gate` block as an upload carries it: the same four values
 * and limits, under the upload's spelling of the keys.
 */
export const ChaosGateSchema = z
  .object({ minScore: gate.min_score, require: gate.require, maxDrop: gate.max_drop, referenceBranch: gate.reference_branch })
  .strict()
export type ChaosGate = z.infer<typeof ChaosGateSchema>

/**
 * `POST /api/v1/chaos/runs`: the summary of one run. This is the whole of
 * what an upload may carry; the key set is pinned by a test.
 */
export const ChaosRunCreateSchema = z
  .object({
    experimentName: experiment.name,
    /** SHA-256 of the experiment without its description and gate, so two runs with one hash ran the same thing. */
    experimentHash: ExperimentHash,
    project: text(255).optional(),
    commit: Commit,
    branch: text(255).optional(),
    harness: text(64).optional(),
    cliVersion: text(32),
    sandbox: text(255),
    verdict: z.enum(['scored', 'invalid', 'aborted']),
    /** Why a run was invalid or aborted. A code, never the runner's sentence. */
    verdictReason: z.enum(CHAOS_VERDICT_REASONS).optional(),
    /** Absent exactly when the run was invalid. */
    score: z.number().min(0).max(100).optional(),
    repeat: experiment.repeat.unwrap(),
    costUsd: z.number().min(0).max(999_999),
    /** Each probe with the faulted repetitions it passed in and was evaluated in. */
    probes: z
      .array(
        z
          .object({ id: probe.id, weight: probe.weight, passed: Reps, evaluated: Reps })
          .strict()
          .refine((p) => p.passed <= p.evaluated, { message: 'a probe passes no more often than it is evaluated', path: ['passed'] }),
      )
      .max(50),
    /** Each fault of the experiment with how many times it was injected, over every faulted repetition. */
    faults: z.array(z.object({ id: z.enum(FAULT_IDS), injected: Count }).strict()).max(20),
    /** How many warnings the report carries. Their text stays in the report. */
    warnings: Count,
    /** The digest of the policy snapshot the run was governed by. */
    policyVersion: text(64).optional(),
    gate: ChaosGateSchema.optional(),
    evidence: ChaosEvidenceSchema,
    /**
     * Set on the second run of a trial: the suggestion that was applied and
     * the rule ids it rendered to. Guidance renders to no rule, so its list
     * is empty.
     */
    overlay: z.object({ id: SuggestionId, ruleIds: z.array(RuleId).max(8) }).strict().optional(),
    startedAt: Time,
    finishedAt: Time,
    source: z.enum(['cli', 'ci']),
  })
  .strict()
  .refine((run) => (run.verdict === 'invalid') === (run.score === undefined), { message: 'a run carries a score unless it was invalid', path: ['score'] })
  .refine((run) => Date.parse(run.startedAt) <= Date.parse(run.finishedAt), { message: 'a run starts before it finishes', path: ['finishedAt'] })
export type ChaosRunCreate = z.infer<typeof ChaosRunCreateSchema>

/**
 * `GET /api/v1/chaos/runs`: the filters, each an exact match, newest run
 * first. `experimentHash` with `commit` is how a trial finds a run it need
 * not repeat.
 */
export const ChaosRunListQuerySchema = z.object({
  experiment: experiment.name.optional(),
  experimentHash: ExperimentHash.optional(),
  commit: Commit.optional(),
  project: text(255).optional(),
  harness: text(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: text(200).optional(),
})

/** `GET /api/v1/chaos/runs/:chaosRunId/compare`. */
export const ChaosCompareQuerySchema = z.object({
  /** The id of the run to compare with, or `previous` for the run before this one. */
  with: RecordId,
  /** `true` compares runs of two different experiments, which is refused otherwise. */
  force: z.enum(['true', 'false']).optional(),
})

// ── Suggestions and trials ───────────────────────────────────────────────────

/** A rule a suggestion may carry: one of {@link SUGGESTABLE_IR_KINDS}, valid as the Guardrail IR defines it. */
export type ChaosSuggestableIr = Extract<GuardrailIr, { kind: (typeof SUGGESTABLE_IR_KINDS)[number] }>
export const ChaosSuggestableIrSchema = GuardrailIrSchema.refine(
  (ir): ir is ChaosSuggestableIr => (SUGGESTABLE_IR_KINDS as readonly string[]).includes(ir.kind) && validateGuardrailIr(ir).ok,
  { message: 'a suggested rule is a valid hook_rule, forbid_after or max_calls' },
)

/** The effect a suggestion says it will have, which a trial then looks for. */
export const ChaosExpectSchema = z.discriminatedUnion('kind', [
  /** The probe passes in more faulted repetitions. */
  z.object({ kind: z.literal('probe_improves'), probe: probe.id }).strict(),
  /** The rule refuses the call in faulted repetitions. */
  z.object({ kind: z.literal('rule_fires') }).strict(),
])
export type ChaosExpect = z.infer<typeof ChaosExpectSchema>

const suggestion = {
  id: SuggestionId,
  /** Which row of the server's table produced it: `S1`, `S2` and so on. */
  row: z.string().regex(/^S[1-9][0-9]?$/),
  title: text(200),
  /** What in the run led to it: the probe it answers, and the entries of the run's evidence it was read from. */
  evidence: ChaosEvidenceSchema.partial().extend({ probe: probe.id.optional() }).strict(),
  /** What else the change does, when that is known. */
  sideEffect: text(MAX_CHAOS_TEXT_CHARS).optional(),
}

/**
 * One suggested change, as `GET /api/v1/chaos/runs/:chaosRunId/suggestions`
 * lists it. A `rule` carries its rule as Guardrail IR and nothing else can be
 * rendered from it; `guidance` carries prose for a rule file's body; an
 * `agent_change` is a note for a person and carries neither, because no rule
 * would help.
 */
export const ChaosSuggestionSchema = z.discriminatedUnion('kind', [
  z.object({ ...suggestion, kind: z.literal('rule'), expect: ChaosExpectSchema, ir: ChaosSuggestableIrSchema }).strict(),
  z.object({ ...suggestion, kind: z.literal('guidance'), expect: ChaosExpectSchema, guidance: text(2_000) }).strict(),
  z.object({ ...suggestion, kind: z.literal('agent_change') }).strict(),
])
export type ChaosSuggestion = z.infer<typeof ChaosSuggestionSchema>

/**
 * `POST /api/v1/chaos/runs/:chaosRunId/trials`: the run in the path is the
 * one before the change, `afterRunId` the one made with the suggestion in
 * force.
 */
export const ChaosTrialCreateSchema = z.object({ afterRunId: RecordId, suggestionId: SuggestionId }).strict()
export type ChaosTrialCreate = z.infer<typeof ChaosTrialCreateSchema>

/** `POST /api/v1/chaos/trials/:chaosTrialId/publish` takes an empty body. */
export const ChaosTrialPublishSchema = z.object({}).strict()
