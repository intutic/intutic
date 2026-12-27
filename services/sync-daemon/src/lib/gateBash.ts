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
 * After a gate's command, for `sh` and `bash`: no answer refuses the
 * call. The harnesses it is for run a call whose hook was ended, crashed or
 * could not start, and only the shell around the gate is left to say no then.
 */
export const OR_REFUSE = ' || exit 2'

/** Said for a gate that gave no answer. No character `sh`, `cmd` or PowerShell reads in quotes. */
export const NO_ANSWER = '[Intutic Governance] The gate gave no answer: it was ended or could not start.'

/**
 * What a hook says before its gate starts. Gemini CLI and OpenHands refuse the
 * call for it even when the whole hook is then ended, so each line below takes
 * it back only once the gate has answered.
 */
export const NO_FIRST = JSON.stringify({ decision: 'deny', reason: NO_ANSWER })

/** {@link OR_REFUSE} for Codex: before 0.173.0 it runs the call for a 2 that came with no text. */
export const OR_REFUSE_SAYING = ` || { [ $? -eq 2 ] || echo "${NO_ANSWER}" >&2; exit 2; }`

/**
 * `command` with {@link OR_REFUSE}, or on Windows with what each shell there reads: Git's bash for Claude Code and
 * Devin, PowerShell where Git is missing, and PowerShell 5 for Copilot, which runs Claude Code's line too.
 * PowerShell 5 knows no `||`, and both end with 1 for a gate that ended with 2. In bash `${intutic-1}` is 1 and
 * `$?` a number, in PowerShell they are nothing and true or false: either way the line ends with 0 or 2.
 */
export const orRefuse = (command: string, windows = process.platform === 'win32'): string =>
  command + (windows ? ' ; exit $((2*!!(${intutic-1}-!$?)))' : OR_REFUSE)

/**
 * A gate for Gemini CLI, as a command for bash. It reads stdout, and stderr
 * only where that is empty: {@link NO_FIRST} goes to stderr, and what the gate
 * says, or `{}` for an allowed call, to stdout. No `${…}`: Gemini CLI puts
 * variables into its settings itself.
 */
export function geminiGate(command: string): string {
  return `echo '${NO_FIRST}' >&2; if intutic=$(${command} 2>&1); then [ "$intutic" ] || intutic='{}'; printf '%s\\n' "$intutic"; else [ $? -eq 2 ] && printf '%s\\n' "$intutic"; exit 2; fi`
}

/** A gate for OpenHands, as a command for `sh` or `cmd`. It reads stdout, and the exit code where that is not JSON. */
export function openHandsGate(script: string, windows = process.platform === 'win32'): string {
  return windows
    ? `echo ${NO_FIRST}& "${gitBash()}" "${script}" && (echo .& exit 0) || (if errorlevel 2 if not errorlevel 3 echo .) & exit 2`
    : `echo '${NO_FIRST}'; ${shellQuote(script)}; case $? in 0) echo .;; 2) echo .; exit 2;; *) exit 2;; esac`
}

/** The gate as a command for Windows' `cmd` that decides no call. */
export function cmdGate(script: string, args: string): string {
  return `"${gitBash()}" "${script}"${args}`
}

/**
 * {@link OR_REFUSE} for a command that Windows' `powershell -Command` runs. That ends with 1 for a
 * program that ended with 2, and only 2 refuses the call, so the line ends itself. It says why, as
 * {@link OR_REFUSE_SAYING} does. Devin runs Windsurf's in a script block, where a variable that is
 * not global would stay at 2.
 */
export function powershellRefusing(command: string): string {
  return `$global:LASTEXITCODE = 2; ${command}; if ($LASTEXITCODE -notin 0, 2) { [Console]::Error.WriteLine('${NO_ANSWER}') }; if ($LASTEXITCODE) { exit 2 }; exit 0`
}

/** Whether `line` starts `command`: as it is, which it was up to 3.3.4, or refusing without an answer. */
export const startsGate = (line: unknown, command: string): boolean =>
  [command, orRefuse(command), powershellRefusing(command)].includes(line as string)

/**
 * {@link geminiGate} for PowerShell, whose `$LASTEXITCODE` Gemini CLI ends with. It keeps the 2 when
 * the gate cannot start. `command` sends what it says to stdout by itself: PowerShell 5 rewrites it.
 */
export function geminiGatePowershell(command: string, allowed = 0): string {
  return `[Console]::Error.WriteLine('${NO_FIRST}'); $LASTEXITCODE = 2; $intutic = ${command}; if ($LASTEXITCODE -eq ${allowed}) { if ($intutic) { $intutic } else { '{}' }; $LASTEXITCODE = 0 } else { if ($LASTEXITCODE -eq 2) { $intutic }; $LASTEXITCODE = 2 }`
}

/** A bash gate as a command for PowerShell. */
export function powershellGate(script: string, args = ''): string {
  return args ? powershellGate334(script, args) : geminiGatePowershell(powershellGate334(script, ` --allowed ${ALLOWED} 2>&1`), ALLOWED)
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
