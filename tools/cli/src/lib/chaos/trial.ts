/**
 * `intutic chaos trial`: the steps of a trial, as the CLI drives them
 * (Amendment B, B5).
 *
 *   1. the run and its suggestions; a run made under a trial rule, and a
 *      suggestion with no rule or guidance, are refused;
 *   2. the local experiment must hash to the run's, and the suggestion must
 *      render against the rules each repetition will read;
 *   3. the "before" run: that run when it is this checkout's, scored and made
 *      without an overlay; else such a run the workspace lists; else one run
 *      and uploaded here;
 *   4. the run with the suggestion in force: one the workspace lists for this
 *      checkout with this suggestion's overlay, else one run and uploaded here;
 *   5. the workspace's verdict, printed with its counts.
 *
 * Under `--workspace-policy` no stored run is reused: the policy a stored run
 * was made under is not known, so both runs are made under the same one.
 *
 * The verdict is the workspace's: nothing here weighs the two runs. A step
 * that cannot complete, or any error, says so in one line, naming a run
 * already uploaded, and the trial stops with exit 1, before it spends more and
 * without a verdict. Every side effect comes in through {@link TrialDeps}.
 *
 * @module
 */

import type { ChaosRunSummary, ChaosSuggestion, Experiment, RunVerdict } from '@intutic/shared-types'
import type { getRun, getSuggestions, listRuns, recordTrial } from './client.js'
import { experimentHash } from './experiment.js'
import { clean, formatTrial } from './print.js'

export interface TrialDeps {
  getRun: typeof getRun
  getSuggestions: typeof getSuggestions
  listRuns: typeof listRuns
  recordTrial: typeof recordTrial
  /** This checkout's commit. */
  head(): Promise<string>
  cliVersion: string
  /** Render the suggestion against the rules each repetition will read, and give its rule ids; throws, saying why, when it cannot be used. */
  checkOverlay(suggestion: ChaosSuggestion): Promise<{ ruleIds: string[] }>
  /** Print the pre-flight lines and ask to go ahead; false when the answer is no. */
  confirm(lines: string[]): Promise<boolean>
  /** Run the experiment, with `overlay` in force when given, and upload it. */
  runAndUpload(overlay?: ChaosSuggestion): Promise<{ ok: true; chaosRunId: string; verdict: RunVerdict } | { ok: false; message: string }>
  log: { info(message: string): void; error(message: string): void; line(message: string): void }
}

type TrialInput = { chaosRunId: string; suggestionId: string; experiment: Experiment; workspacePolicy?: boolean }

/**
 * Exit codes: 0 when the workspace verified the suggestion, 3 when it gave
 * another verdict, 1 when the trial could not get as far as a verdict.
 */
export async function runTrial(input: TrialInput, deps: TrialDeps): Promise<number> {
  const uploaded: string[] = []
  const stop = (message: string): number => {
    const unnamed = uploaded.filter((id) => !message.includes(id))
    deps.log.error(unnamed.length ? `${message} Uploaded before it stopped: ${unnamed.join(', ')}.` : message)
    return 1
  }
  try {
    return await steps(input, deps, uploaded, stop)
  } catch (err) {
    return stop(`The trial stopped: ${clean(err instanceof Error ? err.message : String(err))}`)
  }
}

async function steps(input: TrialInput, deps: TrialDeps, uploaded: string[], stop: (message: string) => number): Promise<number> {
  const { chaosRunId, suggestionId, experiment } = input
  const run = await deps.getRun(chaosRunId)
  if (!run.ok) return stop(run.message)
  if (run.data.run.overlay) {
    return stop(`run ${chaosRunId} was made with trial rule ${clean(run.data.run.overlay.id)} in force, so it cannot be a "before" run; trial a run made without one`)
  }
  const listed = await deps.getSuggestions(chaosRunId)
  if (!listed.ok) return stop(listed.message)
  const suggestion = listed.data.suggestions.find((s) => s.id === suggestionId)
  if (!suggestion) return stop(`run ${chaosRunId} has no suggestion ${suggestionId}; \`intutic chaos suggest ${chaosRunId}\` lists them`)
  if (suggestion.kind === 'agent_change') return stop(`suggestion ${suggestionId} is a note for a person and has no rule to trial`)

  const hash = experimentHash(experiment)
  if (hash !== run.data.run.experimentHash) {
    return stop(`this experiment file is not the experiment run ${chaosRunId} was made from (its hash differs); a trial runs the same experiment`)
  }
  // Before anything is paid for: a suggestion the repetitions could not carry stops here.
  const { ruleIds } = await deps.checkOverlay(suggestion)

  const head = (await deps.head()).trim()
  const fresh = Boolean(input.workspacePolicy)
  const same = (r: ChaosRunSummary) => r.experimentHash === hash && r.commit === head && r.cliVersion === deps.cliVersion
  const fitsBefore = (r: ChaosRunSummary) => same(r) && r.verdict === 'scored' && r.overlay === null
  // Scored only: an aborted or invalid "after" run can only be judged inconclusive, on every rerun.
  const fitsAfter = (r: ChaosRunSummary) =>
    same(r) && r.verdict === 'scored' && r.overlay?.id === suggestionId && r.overlay.ruleIds.join('\n') === ruleIds.join('\n')
  let before: string | undefined
  let after: string | undefined
  if (!fresh) {
    const runs = await deps.listRuns({ experimentHash: hash, commit: head })
    if (!runs.ok) return stop(runs.message)
    before = fitsBefore(run.data.run) ? chaosRunId : runs.data.runs.find(fitsBefore)?.chaosRunId
    after = runs.data.runs.find(fitsAfter)?.chaosRunId
  }

  const ceiling = experiment.abort.flatMap((a) => (typeof a === 'object' && 'cost_usd_above' in a ? [a.cost_usd_above] : []))[0] ?? 0
  const perRun = ceiling * experiment.repeat * 2
  const toRun = (before ? 0 : 1) + (after ? 0 : 1)
  const goAhead = await deps.confirm([
    before
      ? `"Before" run: ${clean(before)}, already in the workspace for this commit and CLI version.`
      : fresh
        ? '"Before" run: one is run without the rule first, under the same workspace policy (with --workspace-policy no stored run is reused).'
        : '"Before" run: none in the workspace for this commit and CLI version, so one is run without the rule first.',
    ...(after ? [`"After" run: ${clean(after)}, already in the workspace with this suggestion in force.`] : []),
    toRun === 0
      ? 'Nothing needs to run: the workspace is asked for its verdict on these two runs.'
      : toRun === 1
        ? `Worst-case spend for this trial: about $${perRun.toFixed(2)}: one run, ${before ? 'with the rule' : 'without the rule'}, up to $${perRun.toFixed(2)}.`
        : `Worst-case spend for this trial: about $${(2 * perRun).toFixed(2)}: two runs, one without the rule and one with it, each up to $${perRun.toFixed(2)}.`,
  ])
  if (!goAhead) return stop('Nothing was run.')

  if (!before) {
    deps.log.info('The "before" run, without the rule:')
    const made = await deps.runAndUpload()
    if (!made.ok) return stop(`The trial stopped: ${made.message}`)
    uploaded.push(made.chaosRunId)
    if (made.verdict.kind !== 'scored') {
      return stop(`The "before" run ${made.chaosRunId} was ${made.verdict.kind} (${made.verdict.code}); a trial needs a scored run to compare with, so the run with the rule was not made.`)
    }
    before = made.chaosRunId
  }

  if (!after) {
    deps.log.info(`The run with suggestion ${suggestionId} in force:`)
    const made = await deps.runAndUpload(suggestion)
    if (!made.ok) return stop(`The trial stopped: ${made.message}`)
    uploaded.push(made.chaosRunId)
    after = made.chaosRunId
  }

  const answer = await deps.recordTrial(before, after, suggestionId)
  if (!answer.ok) {
    return stop(
      `The workspace gave no verdict on "before" run ${clean(before)} and "after" run ${clean(after)}: ${answer.message}.` +
        (fresh ? '' : ' Running the same trial again reuses both runs.'),
    )
  }
  for (const line of formatTrial(answer.data)) deps.log.line(line)
  return answer.data.verdict === 'verified' ? 0 : 3
}
