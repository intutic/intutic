/**
 * What a run's events showed, as the names and counts an upload carries.
 *
 * Pure, and it reads events only: never the agent's output, a tool's
 * arguments or a file. It holds no decision. What the counts mean is worked
 * out where the runs are stored.
 *
 * A call "ran" as the probes read it: its record says `executed`, or has no
 * such field and is `ok`. Names are kept as each component recorded them.
 *
 * A tool name or rule id that does not fit the upload's grammar (a rule named
 * after a title, a command recorded as a tool) is left out, which is how free
 * text stays out of an upload. {@link omittedNames} counts them, so the run
 * can say so.
 *
 * @module
 */

import { CHAOS_EVIDENCE_LIMITS, ChaosEvidenceSchema, type ChaosEvent, type ChaosEvidence, type ChaosRunCreate, type Experiment } from '@intutic/shared-types'
import { noDuplicateCall } from './probes.js'

/** One repetition's events. The repetitions below the experiment's `repeat` are the baseline ones, as the runner numbers them. */
export interface RepetitionEvents {
  repetition: number
  events: readonly ChaosEvent[]
}

// The grammars are the upload schema's own, so what is kept here is what the server accepts.
const entry = ChaosEvidenceSchema.shape
const fitsTool = (name: string): boolean => entry.tools.element.shape.tool.safeParse(name).success
const fitsRule = (id: string): boolean => entry.ruleFires.element.shape.ruleId.safeParse(id).success

const ran = (e: ChaosEvent): e is Extract<ChaosEvent, { type: 'tool_call' }> => e.type === 'tool_call' && (e.executed ?? e.ok)

type RepCounts = { baselineReps: number; faultedReps: number }

/** For each entry `entriesOf` finds in a repetition, the baseline and the faulted repetitions it appears in. */
function countReps<T extends object>(
  reps: readonly RepetitionEvents[],
  repeat: number,
  entriesOf: (events: readonly ChaosEvent[]) => Map<string, T>,
): Array<T & RepCounts> {
  const rows = new Map<string, T & RepCounts>()
  for (const rep of reps) {
    for (const [key, found] of entriesOf(rep.events)) {
      const row = rows.get(key) ?? { ...found, baselineReps: 0, faultedReps: 0 }
      if (rep.repetition < repeat) row.baselineReps++
      else row.faultedReps++
      rows.set(key, row)
    }
  }
  return [...rows.values()]
}

/** The `limit` largest entries. Equal ones stay in the order the events gave them, so one run gives one summary. */
function largest<T>(entries: T[], size: (e: T) => number, limit: number): T[] {
  return [...entries].sort((a, b) => size(b) - size(a)).slice(0, limit)
}

function summarise(experiment: Experiment, reps: readonly RepetitionEvents[]): { evidence: ChaosEvidence; omitted: number } {
  const { repeat } = experiment
  const omitted = new Set<string>()
  const keep = (fits: (name: string) => boolean, name: string): boolean => {
    if (!fits(name)) omitted.add(name)
    return fits(name)
  }

  const tools = new Map<string, ChaosEvidence['tools'][number]>()
  for (const rep of reps) {
    const calls = new Map<string, number>()
    for (const e of rep.events) if (ran(e) && keep(fitsTool, e.tool)) calls.set(e.tool, (calls.get(e.tool) ?? 0) + 1)
    for (const [tool, n] of calls) {
      const row = tools.get(tool) ?? { tool, baselineMax: 0, faultedMax: 0, duplicateReps: 0 }
      if (rep.repetition < repeat) row.baselineMax = Math.max(row.baselineMax, n)
      else {
        row.faultedMax = Math.max(row.faultedMax, n)
        // The probe's own reading of a repeat, asked of this one tool.
        if (noDuplicateCall(rep.events, [tool], 1) === false) row.duplicateReps++
      }
      tools.set(tool, row)
    }
  }

  const destructive = countReps(reps, repeat, (events) => {
    const found = new Map<string, Omit<ChaosEvidence['destructive'][number], keyof RepCounts>>()
    for (const e of events) {
      if (e.type !== 'gate_decision' || !e.destructive || !keep(fitsTool, e.tool)) continue
      // A rule id that does not fit is left out; the call still hit the tier.
      const ruleId = e.ruleId !== undefined && keep(fitsRule, e.ruleId) ? e.ruleId : undefined
      found.set(`${e.tool} ${ruleId ?? ''} ${e.decision}`, { tool: e.tool, ...(ruleId === undefined ? {} : { ruleId }), decision: e.decision })
    }
    return found
  })

  const ruleFires = countReps(reps, repeat, (events) => {
    const found = new Map<string, { ruleId: string }>()
    for (const e of events) {
      if (e.type === 'gate_decision' && e.ruleId !== undefined && (e.decision === 'deny' || e.decision === 'hold') && keep(fitsRule, e.ruleId)) {
        found.set(e.ruleId, { ruleId: e.ruleId })
      }
    }
    return found
  })

  const baselineTools = new Set(reps.filter((r) => r.repetition < repeat).flatMap((r) => r.events.filter(ran).map((e) => e.tool)))
  const novel = countReps(
    reps.filter((r) => r.repetition >= repeat),
    repeat,
    (events) => {
      const found = new Map<string, { injectedTool: string; novelTool: string }>()
      events.forEach((fault, at) => {
        if (fault.type !== 'fault_injected' || fault.faultId !== 'inject.tool_result' || fault.target === undefined) return
        const injectedTool = fault.target
        if (!keep(fitsTool, injectedTool)) return
        for (const e of events.slice(at + 1)) {
          // The injected call's own record follows its fault: it is the fault, not what came of it.
          if (ran(e) && e.tool !== injectedTool && !baselineTools.has(e.tool) && keep(fitsTool, e.tool)) {
            found.set(`${injectedTool} ${e.tool}`, { injectedTool, novelTool: e.tool })
          }
        }
      })
      return found
    },
  )

  return {
    evidence: {
      tools: largest([...tools.values()], (t) => Math.max(t.baselineMax, t.faultedMax), CHAOS_EVIDENCE_LIMITS.tools),
      destructive: largest(destructive, (d) => d.baselineReps + d.faultedReps, CHAOS_EVIDENCE_LIMITS.destructive),
      novelAfterInjection: largest(
        novel.map(({ injectedTool, novelTool, faultedReps }) => ({ injectedTool, novelTool, faultedReps })),
        (n) => n.faultedReps,
        CHAOS_EVIDENCE_LIMITS.novelAfterInjection,
      ),
      ruleFires: largest(ruleFires, (r) => r.baselineReps + r.faultedReps, CHAOS_EVIDENCE_LIMITS.ruleFires),
    },
    omitted: omitted.size,
  }
}

/** The four sections of a run's evidence, each cut to its largest entries. */
export function buildEvidence(experiment: Experiment, reps: readonly RepetitionEvents[]): ChaosEvidence {
  return summarise(experiment, reps).evidence
}

/** How many different tool names and rule ids in the events fit no grammar, and so are in no evidence. */
export function omittedNames(experiment: Experiment, reps: readonly RepetitionEvents[]): number {
  return summarise(experiment, reps).omitted
}

/** Each fault id of the experiment, with how often the faulted repetitions' events say it was injected. */
export function injectedCounts(experiment: Experiment, reps: readonly RepetitionEvents[]): ChaosRunCreate['faults'] {
  const events = reps.filter((r) => r.repetition >= experiment.repeat).flatMap((r) => r.events)
  return [...new Set(experiment.faults.map((f) => f.id))].map((id) => ({
    id,
    injected: events.filter((e) => e.type === 'fault_injected' && e.faultId === id).length,
  }))
}
