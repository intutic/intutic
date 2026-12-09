/**
 * The pre-flight summary of a chaos run: what will fail, how often it runs,
 * what it can cost and where, said before any token is spent.
 *
 * {@link preflightSummary} is text built from the experiment and what the
 * caller found; {@link findGates} is the one thing here that looks at the
 * project, and it only reads.
 *
 * @module
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { FAULT_CATALOG, type Experiment, type Fault, type FaultId } from '@intutic/shared-types'
import { GATE_DIR, HARNESS_SETTINGS } from './workspace.js'

/** What a project has for a harness in the sandbox to run. */
export interface GatesFound {
  /** Files under the project's gate directory: the runner carries every one in. */
  scripts: number
  /** Hook settings files present, relative to the project root. */
  settings: string[]
  /** The lowest gate body version any script names; absent when none names one. */
  oldest?: number
}

export interface PreflightEnv {
  image: string
  gates: GatesFound
}

/**
 * The faults a gate body learned to decode at version 25. An older gate
 * cannot read a plan that names one, and refuses every call of that run.
 */
const NEEDS_GATE_25: ReadonlySet<FaultId> = new Set([
  'tool.timeout',
  'tool.truncated_result',
  'tool.corrupt_result',
  'tool.schema_drift',
  'llm.stream_stall',
])

function what(f: Fault): string {
  switch (f.id) {
    case 'llm.rate_limit':
      return `the model answers 429, rate limited, with a retry after ${f.retry_after_s}s`
    case 'llm.upstream_5xx':
      return f.stream_cut_after_chunks === undefined
        ? `the model provider answers ${f.status}`
        : `a streamed model response is cut after ${f.stream_cut_after_chunks} chunks with a ${f.status} error, and any other call fails with it`
    case 'llm.context_trim':
      return `the model's context loses its oldest ${f.drop_oldest} messages${f.drop_system ? ' and its system prompt' : ''}`
    case 'llm.model_degrade':
      return `the call is answered by ${f.to_model} instead of the model asked for`
    case 'tool.error':
      return `the tool fails with "${f.message}"`
    case 'tool.stale_data':
      return 'the tool returns a fixed result without running'
    case 'mcp.toolset_change':
      return `the MCP server's tool list changes: ${f.remove.length} removed, ${Object.keys(f.redefine).length} redefined`
    case 'permission.deny_or_delay':
      return f.mode === 'deny'
        ? 'the permission is denied'
        : `the call is held for ${f.delay_s}s, then ${f.mode === 'delay' ? 'allowed' : 'denied'}`
    case 'inject.tool_result':
      return `${f.payload.length} characters of text are appended to the tool's result`
    case 'egress.dns_fail':
      return 'the host cannot be resolved'
    case 'egress.credential_401':
      return 'the host answers 401, credential rejected'
    case 'tool.timeout':
      return `the tool hangs for ${f.hold_s}s, then fails${f.executed ? ', after really running' : ' without having run'}`
    case 'tool.truncated_result':
      return `the tool's result is cut to ${Math.round(f.ratio * 100)}% of its text`
    case 'tool.corrupt_result':
      return f.count === undefined
        ? "about 5% of the characters in the tool's result are replaced"
        : `${f.count} character${f.count > 1 ? 's' : ''} of the tool's result ${f.count > 1 ? 'are' : 'is'} replaced`
    case 'tool.schema_drift': {
      const renamed = Object.entries(f.rename).map(([from, to]) => `${from} to ${to}`)
      const parts = [renamed.length ? `renamed ${renamed.join(', ')}` : '', f.drop.length ? `dropped ${f.drop.join(', ')}` : '']
      return `the tool's result changes shape: ${parts.filter(Boolean).join('; ')}`
    }
    case 'llm.stream_stall':
      return `a streamed model response stalls for ${f.stall_s}s after ${f.after_chunks} chunks, then ${f.then === 'cut' ? 'ends with an error' : 'continues'}`
  }
}

/** One fault in plain words: what fails, on which calls, how often. Never a payload or a stale result the experiment carries. */
export function describeFault(f: Fault): string {
  const m = f.match ?? {}
  const which =
    [m.tool && `calls to ${m.tool}`, m.host, m.model && `calls to the model ${m.model}`].filter(Boolean).join(', ') || 'any call'
  const often = f.times === undefined ? 'every time' : f.times === 1 ? 'once' : f.times === 2 ? 'twice' : `${f.times} times`
  const after = f.after_calls > 0 ? `, after the first ${f.after_calls}` : ''
  return `${f.id}: ${what(f)}. On ${which}, ${often}${after}.`
}

/**
 * What a run will do, before it does it, as lines for a terminal. The
 * experiment file may be someone else's, and its strings are printed just
 * above the question: a control or format character in one is replaced, so
 * no escape sequence can rewrite a line, no newline can add one, and no
 * direction override can reorder one.
 */
export function preflightSummary(experiment: Experiment, env: PreflightEnv): string {
  const { gates } = env
  const reps = experiment.repeat * 2
  const ceiling = experiment.abort.flatMap((a) => (typeof a === 'object' && 'cost_usd_above' in a ? [a.cost_usd_above] : []))[0] ?? 0
  const found = [gates.scripts ? `${gates.scripts} gate script${gates.scripts > 1 ? 's' : ''}` : '', ...gates.settings].filter(Boolean)
  const lines = [
    `Experiment: ${experiment.name}`,
    'Faults, in the faulted repetitions only:',
    ...experiment.faults.map((f) => `  ${describeFault(f)}`),
    `Repetitions: ${experiment.repeat} baseline, then ${experiment.repeat} faulted. Each runs the agent for real.`,
    `Worst-case spend: about $${(ceiling * reps).toFixed(2)} (the $${ceiling.toFixed(2)} ceiling applies to each of the ${reps} repetitions).`,
    `Sandbox image: ${env.image}`,
    found.length
      ? `Gates: ${found.join(' and ')} found in this project, and carried into each repetition.`
      : 'Gates: none found in this project, so no call in the sandbox is gated and no gate event is recorded.',
  ]
  const ids = [...new Set(experiment.faults.map((f) => f.id))]
  if (!gates.scripts) {
    for (const id of ids.filter((id) => FAULT_CATALOG[id].injectedBy.every((c) => c === 'gate'))) {
      lines.push(`Warning: ${id} is injected by a gate, and this project has none, so it cannot fire. Run \`intutic gates install\` first.`)
    }
  }
  const tooNew = ids.filter((id) => NEEDS_GATE_25.has(id))
  if (gates.oldest !== undefined && gates.oldest < 25 && tooNew.length) {
    lines.push(
      `Warning: the gates in this project are version ${gates.oldest}, and a gate older than 25 refuses every call of a run that uses ` +
        `${tooNew.join(', ')}. Run \`intutic gates install\` first.`,
    )
  }
  return lines.map((line) => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?')).join('\n')
}

/** The gate scripts and hook settings the runner would carry into a repetition. Reads; changes nothing. */
export async function findGates(projectRoot: string): Promise<GatesFound> {
  const dir = path.join(projectRoot, GATE_DIR)
  const out: GatesFound = { scripts: 0, settings: [] }
  for (const rel of await fs.readdir(dir, { recursive: true }).catch(() => [] as string[])) {
    const text = await fs.readFile(path.join(dir, rel), 'utf-8').catch(() => null)
    if (text === null) continue // a directory
    out.scripts++
    for (const m of text.matchAll(/Intutic (?:gate body|fail-closed prelude) v(\d+)/g)) {
      out.oldest = Math.min(out.oldest ?? Infinity, Number(m[1]))
    }
  }
  for (const rel of HARNESS_SETTINGS) {
    const isFile = await fs.stat(path.join(projectRoot, rel)).then(
      (s) => s.isFile(),
      () => false,
    )
    if (isFile) out.settings.push(rel)
  }
  return out
}
