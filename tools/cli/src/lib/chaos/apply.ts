/**
 * `intutic chaos apply`: a suggestion the workspace returned, written into
 * the project as one rule file for a person to review and commit.
 *
 * The file is the overlay a trial puts in force ({@link renderOverlay}), so it
 * passes the same checks: only the contract's suggestions, only the three rule
 * kinds, and a `max_calls` only when tighter than the project's own. It is
 * named after the suggestion, and the comment after its front matter names
 * where it came from: a file is replaced only when that comment names the
 * same suggestion, and the file it replaces is still among the rules the new
 * one must tighten. It is written only where the proxy reads the project's
 * rules. Nothing is run, committed or enforced for anyone else.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { splitFrontMatter, type ChaosSuggestion } from '@intutic/shared-types'
import { renderOverlay } from './overlay.js'
import { readLocalRules } from './workspace.js'

/** How every file this command writes marks itself. */
export const APPLY_MARK = '<!-- intutic chaos apply:'

/** The grammar of an experiment's name (`ExperimentSchema`): it becomes part of a file name. */
const EXPERIMENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
/** A stored run's id as it may sit in an HTML comment. */
const RUN_ID = /^[A-Za-z0-9_.:-]{1,64}$/
/** The front matter that opens a rule file; the comment is the line after it. */
const FRONT = /^---\n[\s\S]*?\n---\n/

/**
 * Write `s` to `<projectRoot>/.intutic/sops/chaos-<experiment>-<suggestion>.md`
 * and return the path. Throws, saying why, for an agent change, a suggestion
 * the overlay would refuse, rules in force from another folder than that one
 * (`sopsDirEnv` is the operator's `INTUTIC_SOPS_DIR`), or a file in that place
 * this command did not write for the same suggestion.
 */
export async function applySuggestion(
  s: ChaosSuggestion,
  ctx: { projectRoot: string; runId: string; experiment: string; sopsDirEnv?: string },
): Promise<string> {
  if (s.kind === 'agent_change') throw new Error(`suggestion ${s.id} is a note for a person, not a rule: change the agent as it says`)
  if (!EXPERIMENT_NAME.test(ctx.experiment)) throw new Error('the run\'s experiment name is not one a file can be named after')
  if (!RUN_ID.test(ctx.runId)) throw new Error('the run id has characters a rule file cannot hold')

  const dir = path.resolve(ctx.projectRoot, '.intutic', 'sops')
  // The proxy reads one folder: a file anywhere else is never enforced, and a new folder here would hide one above it.
  const named = ctx.sopsDirEnv?.trim()
  if (named && path.resolve(named) !== dir) {
    throw new Error(`the proxy reads its rules from INTUTIC_SOPS_DIR (${named}), not ${dir}, so a file written there would not be enforced`)
  }
  const local = await readLocalRules(ctx.projectRoot, named)
  if (local.source && path.resolve(local.source) !== dir) {
    throw new Error(`the rules in force come from ${local.source}; a rule folder at ${dir} would hide them from the proxy. Add the rule there by hand, or create ${dir} first`)
  }

  // The project's other rule files are what the new one is added to.
  const name = `chaos-${ctx.experiment}-${s.id}.md`
  const others = local.files.filter((f) => f.rel !== name).map((f) => Buffer.from(f.data).toString('utf-8'))
  const overlay = renderOverlay(s, others, 'apply')
  const target = path.join(dir, name)
  if (path.dirname(target) !== dir) throw new Error(`${name} would be written outside ${dir}`)
  const probe = s.evidence.probe ?? (s.expect.kind === 'probe_improves' ? s.expect.probe : 'none')
  const comment = `${APPLY_MARK} experiment ${ctx.experiment}, run ${ctx.runId}, suggestion ${overlay.id}, probe ${probe}. This command replaces this file only while this line is here. -->`
  // After the front matter, which must open the file for the proxy to read it.
  const text = overlay.text.replace(FRONT, (front) => `${front}${comment}\n`)

  const existing = await fs.lstat(target).catch(() => null)
  if (existing && !existing.isFile()) throw new Error(`${target} is not a regular file; nothing was written`)
  if (existing) {
    const old = await fs.readFile(target, 'utf-8')
    const front = FRONT.exec(old)?.[0]
    const mark = front === undefined ? undefined : old.slice(front.length).split('\n')[0]
    if (!mark?.startsWith(APPLY_MARK)) throw new Error(`${target} was not written by \`intutic chaos apply\`; move it or remove it first`)
    if (!mark.includes(`suggestion ${overlay.id},`)) throw new Error(`${target} was written by \`intutic chaos apply\` for another suggestion; move it or remove it first`)
    // The rule it replaces stays in force for the check: a later, looser limit is refused.
    if (splitFrontMatter(old).front !== splitFrontMatter(text).front) renderOverlay(s, [...others, old], 'apply')
  }

  await fs.mkdir(dir, { recursive: true })
  // Written beside and moved into place: a write cut short never leaves half a rule file.
  const temp = path.join(dir, `.${name}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await fs.writeFile(temp, text, { flag: 'wx' })
    // A new file is linked, which fails if one appeared since the check; only a file of ours is replaced.
    if (existing) await fs.rename(temp, target)
    else await fs.link(temp, target)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST') throw new Error(`${target} appeared while this ran; nothing was written`, { cause: err })
    throw new Error(`${target} could not be created (${code ?? (err instanceof Error ? err.message : String(err))})`, { cause: err })
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
  return target
}
