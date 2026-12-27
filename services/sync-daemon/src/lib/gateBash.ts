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
 * is WSL's, which reads no Windows path. Without Git it is plain `bash`, which
 * does not start: each command below then refuses the call.
 */
export function gitBash(pathVar = process.env.PATH ?? ''): string {
  for (const dir of pathVar.split(';').filter(Boolean)) {
    const bash = join(dir, '..', 'bin', 'bash.exe')
    if (existsSync(join(dir, 'git.exe')) && existsSync(bash)) return bash
  }
  return 'bash'
}

/**
 * The gate as a command line for Git's `sh` or `bash -c` on Windows. Those drop
 * the quotes in an argument they get without a space in it, and then the
 * backslashes, so this one has a space and no backslash.
 */
export function execGate(script: string, args = ''): string {
  return `exec ${shellQuote(script.replaceAll('\\', '/'))}${args}`
}

/** The gate as a command for Windows' `cmd`. Without `args` it decides a call, so it exits 2 when the gate cannot start. */
export function cmdGate(script: string, args = ''): string {
  return `"${gitBash()}" "${script}"${args || ' || exit 2'}`
}

/** Any failure of the gate as a refusal: Gemini CLI runs a call whose hook ends with a code other than 0 and 2, as a bash that crashes does. */
export const POWERSHELL_REFUSE = '; if ($LASTEXITCODE) { $LASTEXITCODE = 2 }'

/**
 * The gate as a command for PowerShell. `$LASTEXITCODE` keeps the 2 when the
 * gate cannot start, and Gemini CLI, which reads it, refuses the call.
 */
export function powershellGate(script: string, args = ''): string {
  const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`
  return `${args === '' ? '$LASTEXITCODE = 2; ' : ''}& ${quote(gitBash())} -c ${quote(execGate(script, args))}${args === '' ? POWERSHELL_REFUSE : ''}`
}
