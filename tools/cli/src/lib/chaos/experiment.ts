/**
 * Reading a chaos experiment file: YAML, checked against `ExperimentSchema`.
 *
 * @module
 */

import * as fs from 'node:fs/promises'
import { parse as parseYaml } from 'yaml'
import { decideCanonicalJson, ExperimentSchema, type Experiment } from '@intutic/shared-types'
import { hashString } from '../hash.js'

export type ExperimentResult = { ok: true; experiment: Experiment } | { ok: false; errors: string[] }

/** Validate an experiment's text. Errors carry the path of the offending field. */
export function parseExperiment(text: string): ExperimentResult {
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch (err) {
    return { ok: false, errors: [`not valid YAML: ${err instanceof Error ? err.message : String(err)}`] }
  }
  const parsed = ExperimentSchema.safeParse(raw)
  if (parsed.success) return { ok: true, experiment: parsed.data }
  return {
    ok: false,
    errors: parsed.error.issues.map((issue) => {
      const where = issue.path.length ? issue.path.map(String).join('.') : '(top level)'
      return `${where}: ${issue.message}`
    }),
  }
}

/**
 * What two runs must share to be compared: the lowercase hex SHA-256 of the
 * parsed experiment as JSON with its keys sorted at every depth. The
 * description and the gate are left out, because neither changes what a run
 * does. Defaults are applied before hashing, so a default written out hashes
 * as one left out.
 */
export function experimentHash(experiment: Experiment): string {
  const { description: _description, gate: _gate, ...ran } = experiment
  return hashString(decideCanonicalJson(ran))
}

/** Read and validate an experiment file. */
export async function loadExperiment(file: string): Promise<ExperimentResult> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf-8')
  } catch (err) {
    return { ok: false, errors: [`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`] }
  }
  return parseExperiment(text)
}
