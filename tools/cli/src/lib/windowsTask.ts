/**
 * windowsTask.ts — a service of Intutic's on Windows: a scheduled task that
 * starts when its user signs in, or the system's own when the computer does,
 * and again within a minute when it has ended.
 *
 * Imports nothing of Intutic's: see systemGates.ts.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** The account of Windows itself. */
export const SYSTEM_SID = 'S-1-5-18'

/** A program of Windows's own, whatever PATH has under its name. */
export const system32 = (...name: string[]) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...name)

/** The number Windows knows the user of this process by. */
export function ownSid(): string {
  const said = execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf-8', windowsHide: true })
  const sid = /"(S-1-[\d-]+)"/.exec(said)?.[1]
  if (!sid) throw new Error('Windows did not say which user this is')
  return sid
}

/** Whether this process has an administrator's rights now. */
export function elevated(): boolean {
  try {
    execFileSync(system32('net.exe'), ['session'], { stdio: 'ignore', windowsHide: true })
    return true
  } catch {
    return false
  }
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** One word of a Windows command line. */
const word = (text: string) => (/[\s"]/.test(text) || text === '' ? `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"` : text)

export interface WindowsTask {
  name: string
  description: string
  /** The user it runs as. */
  sid: string
  argv: string[]
}

export function taskXml(t: WindowsTask): string {
  const system = t.sid === SYSTEM_SID
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xml(t.description)}</Description></RegistrationInfo>
  <Triggers>
    ${system ? '<BootTrigger />' : `<LogonTrigger><UserId>${t.sid}</UserId></LogonTrigger>`}
    <TimeTrigger><StartBoundary>2020-01-01T00:00:00</StartBoundary><Repetition><Interval>PT1M</Interval></Repetition></TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="it"><UserId>${t.sid}</UserId>${system ? '' : '<LogonType>InteractiveToken</LogonType>'}<RunLevel>${system ? 'HighestAvailable' : 'LeastPrivilege'}</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="it">
    <Exec><Command>${xml(t.argv[0]!)}</Command><Arguments>${xml(t.argv.slice(1).map(word).join(' '))}</Arguments></Exec>
  </Actions>
</Task>
`
}

/** What `script` prints. It loads no profile, and no module but Windows's own: PSModulePath is the user's to set. */
export function powershell(script: string, vars: Record<string, string> = {}): string {
  const env = { SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(), PSModulePath: system32('WindowsPowerShell', 'v1.0', 'Modules'), ...vars }
  const args = ['-NoProfile', '-NonInteractive', '-Command', script]
  return execFileSync(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), args, { env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
}

/** Runs a program with an administrator's rights, after Windows has asked for them, and returns its exit code. */
export function runElevated(argv: readonly string[]): number {
  const start = '$p = Start-Process -FilePath $env:PROGRAM -ArgumentList $env:ARGUMENTS -Verb RunAs -WindowStyle Hidden -Wait -PassThru; $p.ExitCode'
  return Number(powershell(`$ErrorActionPreference = 'Stop'; ${start}`, { PROGRAM: argv[0]!, ARGUMENTS: argv.slice(1).map(word).join(' ') }))
}

const schtasks = (...args: string[]) => execFileSync(system32('schtasks.exe'), args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })

/** Whether the task is there, for this user to see. */
export function hasTask(name: string): boolean {
  try {
    schtasks('/query', '/tn', name)
    return true
  } catch {
    return false
  }
}

/**
 * Puts the task in the place of the one with its name, and starts it. Its file
 * is made in `parent`: for a task of the system's, a folder only an
 * administrator can change, or a program could swap the file before it is read.
 */
export function addTask(t: WindowsTask, parent = os.tmpdir()): void {
  const dir = fs.mkdtempSync(path.join(parent, 'intutic-task-'))
  try {
    fs.writeFileSync(path.join(dir, 'task.xml'), '\uFEFF' + taskXml(t), 'utf16le')
    schtasks('/create', '/tn', t.name, '/xml', path.join(dir, 'task.xml'), '/f')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  schtasks('/run', '/tn', t.name)
}

export function startTask(name: string): void {
  schtasks('/change', '/tn', name, '/enable')
  schtasks('/run', '/tn', name)
}

/** Ends the task's own program, which stays ended until {@link startTask}. */
export function endTask(name: string): void {
  schtasks('/change', '/tn', name, '/disable')
  schtasks('/end', '/tn', name)
}

/** {@link endTask}, and what the program started: `script` is in the command line of those. */
export function stopTask(name: string, script: string): void {
  endTask(name)
  const find = `Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*${script.replace(/'/g, "''").replace(/[[\]*?`]/g, '`$&')}*' }`
  const end = `ForEach-Object { & '${system32('taskkill.exe')}' /PID $_.ProcessId /T /F }`
  powershell(`${find} | ${end}`)
}

export const removeTask = (name: string) => schtasks('/delete', '/tn', name, '/f')
