/**
 * gateBash.ts — how a harness starts a bash gate.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { shellQuote } from '../harness/gateBody.js'

/**
 * Git's bash on Windows, by its full path, found beside the `git` on PATH.
 * Its installer does not put `bash` on PATH, and where WSL is installed `bash`
 * is WSL's, which reads no Windows path. The service of the administrator's
 * gates has no PATH and is told where it is. Without Git it is plain `bash`,
 * which does not start: each command below then refuses the call.
 */
export function gitBash(pathVar = process.env.PATH ?? ''): string {
  for (const dir of pathVar.split(';').filter(Boolean)) {
    const bash = join(dir, '..', 'bin', 'bash.exe')
    if (existsSync(join(dir, 'git.exe')) && existsSync(bash)) return bash
  }
  return process.env.INTUTIC_GIT_BASH || 'bash'
}

/**
 * The gate as a command line for Git's `sh` or `bash -c` on Windows. Those drop
 * the quotes in an argument they get without a space in it, and then the
 * backslashes, so this one has a space and no backslash.
 */
export function execGate(script: string, args = ''): string {
  return `exec ${shellQuote(script.replaceAll('\\', '/'))}${args}`
}

/**
 * What a bash gate ends with, in place of 0, when it allows a call. Windows gives 0 for a Git Bash
 * script that another program ended, where it was started by `bash -c`: only this allows a call then.
 */
const ALLOWED = 77

/**
 * {@link execGate} that decides a call, for a harness that refuses one for exit 2 and runs it for 0.
 * `cmd` cannot run it, and must not end with 2 for it: OpenHands runs Goose's too, beside its own.
 */
export function decidingGate(script: string): string {
  return `${shellQuote(script.replaceAll('\\', '/'))} --allowed ${ALLOWED}; [ $? -eq ${ALLOWED} ] && exit 0; exit 2`
}

/**
 * After a gate's command, for `sh`, `bash` and `cmd`: no answer refuses the
 * call. The harnesses it is for run a call whose hook was ended, crashed or
 * could not start, and only the shell around the gate is left to say no then.
 */
export const OR_REFUSE = ' || exit 2'

/** Said for a gate that gave no answer. No character `sh`, `cmd` or PowerShell reads in quotes. */
export const NO_ANSWER = '[Intutic Governance] The gate gave no answer: it was ended or could not start.'

/** {@link OR_REFUSE} for Gemini CLI, which runs the call for a 2 that came with no text. */
export const OR_REFUSE_SAYING = ` || { [ $? -eq 2 ] || echo '${NO_ANSWER}' >&2; exit 2; }`

/** The gate as a command for Windows' `cmd`. Without `args` it decides a call, so it exits 2 when the gate gives no answer. */
export function cmdGate(script: string, args = ''): string {
  return `"${gitBash()}" "${script}"${args || OR_REFUSE}`
}

/**
 * {@link OR_REFUSE} for a command that Windows' `powershell -Command` runs. That ends with 1 for a
 * program that ended with 2, and only 2 refuses the call, so the line ends itself. Devin runs
 * Windsurf's in a script block, where a variable that is not global would stay at 2.
 */
export function powershellRefusing(command: string): string {
  return `$global:LASTEXITCODE = 2; ${command}; if ($LASTEXITCODE) { exit 2 }; exit 0`
}

/** Whether `line` starts `command`: as it is, which it was up to 3.3.4, or refusing without an answer. */
export const startsGate = (line: unknown, command: string): boolean =>
  line === command || line === command + OR_REFUSE || line === powershellRefusing(command)

/** {@link OR_REFUSE_SAYING} for PowerShell, whose `$LASTEXITCODE` Gemini CLI ends with. */
export const POWERSHELL_REFUSE = `; if ($LASTEXITCODE -notin 0, 2) { '${NO_ANSWER}'; $LASTEXITCODE = 2 }`

/**
 * The gate as a command for PowerShell. `$LASTEXITCODE` keeps the 2 when the
 * gate cannot start, and Gemini CLI, which reads it, refuses the call.
 */
export function powershellGate(script: string, args = ''): string {
  if (args) return powershellGate334(script, args)
  return `$LASTEXITCODE = 2; ${powershellGate334(script, ` --allowed ${ALLOWED}`)}; if ($LASTEXITCODE -eq ${ALLOWED}) { $LASTEXITCODE = 0 } elseif ($LASTEXITCODE -ne 2) { '${NO_ANSWER}'; $LASTEXITCODE = 2 }`
}

/** Whether `line` is {@link powershellGate}'s for this gate, now or up to 3.3.4, whichever bash it names. */
export function isPowershellGate(line: string, script: string, args = ''): boolean {
  const afterBash = (c: string): string => c.slice(c.indexOf(' -c '))
  return [powershellGate(script, args), powershellGate334(script, args)].some((c) => afterBash(c) === afterBash(line))
}

const powershellGate334 = (script: string, args: string): string => {
  const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`
  return `& ${quote(gitBash())} -c ${quote(execGate(script, args))}`
}
