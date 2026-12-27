/**
 * hookLaunch.test.ts — the hook command written for each harness that runs a
 * bash gate, and for Cline, started the way that harness starts it: the gate
 * must read the call on stdin and its answer must come back.
 *
 * On Windows the commands run with the PATH Git for Windows' installer leaves:
 * `git`, and no `bash`. How each harness starts a hook is in its source:
 * Goose crates/goose/src/hooks/mod.rs, OpenHands hooks/executor.py, Gemini CLI
 * packages/core/src/hooks/hookRunner.ts, Hermes agent/shell_hooks/spawn.py,
 * Cline apps/vscode/src/core/hooks.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gooseHooksConfig } from '../../src/harness/gooseHooks.js'
import { openHandsHooksConfig } from '../../src/harness/openhandsHooks.js'
import { buildGeminiAfterToolEntry, buildGeminiBeforeToolEntry } from '../../src/harness/antigravityHooks.js'
import { hermesHookEntry } from '../../src/harness/hermesHooks.js'
import { writeClineHooks } from '../../src/harness/clineHooks.js'
import { gitBash } from '../../src/lib/gateBash.js'

const win32 = process.platform === 'win32'
const base = realpathSync(mkdtempSync(join(tmpdir(), 'intutic-launch-')))
afterAll(() => rmSync(base, { recursive: true, force: true }))

/** What a Windows machine with Git and Node installed has on PATH. */
const defaultPath = win32
  ? [dirname(process.execPath), join(dirname(gitBash()), '..', 'cmd'), join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0'), join(process.env.SystemRoot!, 'System32')].join(';')
  : process.env.PATH!
const withPath = (path: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')),
  PATH: path,
})

function run(file: string, args: string[], input: string, opts: { env?: NodeJS.ProcessEnv; shell?: boolean } = {}): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: withPath(defaultPath), windowsHide: true, ...opts })
    let stdout = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout }))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

type Launch = (command: string, input: string, env?: NodeJS.ProcessEnv) => Promise<{ code: number | null; stdout: string }>

/** Goose: `sh -c <command>`. It needs an `sh` on PATH, which Git's own folder has. */
const goose: Launch = (command, input) => run('sh', ['-c', command], input, { env: process.env })
/** OpenHands: Python's `Popen(command, shell=True)`. */
const openhands: Launch = (command, input, env = withPath(defaultPath)) => run(command, [], input, { shell: true, env })
const gemini = (powershell: string): Launch => (command, input, env = withPath(defaultPath)) => win32
  ? run(powershell, ['-NoProfile', '-NonInteractive', '-Command', `${command}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`], input, { env })
  : run('bash', ['-c', command], input)
/** Hermes: its command split into words, and bash before a `.sh` on Windows. */
const hermes: Launch = (command, input) => {
  const [first, ...rest] = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!)
  if (win32) return first!.endsWith('.sh') ? run(gitBash(), [first!, ...rest], input) : run(first!, rest, input)
  return run(command.replace(/^'|'$/g, '').replaceAll(`'"'"'`, "'"), [], input)
}

type Hooks = { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> }
const hookOf = (config: unknown, event: string): string => (config as Hooks).hooks[event]![0]!.hooks[0]!.command
const entryOf = (entry: unknown): string => (entry as { hooks: Array<{ command: string }> }).hooks[0]!.command

const HARNESSES: Array<{ name: string; launch: Launch; decide: (script: string) => string; note?: (script: string) => string }> = [
  { name: 'goose', launch: goose, decide: (s) => hookOf(gooseHooksConfig(s), 'PreToolUse'), note: (s) => hookOf(gooseHooksConfig(s), 'PostToolUse') },
  { name: 'openhands', launch: openhands, decide: (s) => hookOf(openHandsHooksConfig(s), 'PreToolUse'), note: (s) => hookOf(openHandsHooksConfig(s), 'Stop') },
  { name: 'gemini-cli', launch: gemini('powershell'), decide: (s) => entryOf(buildGeminiBeforeToolEntry(s)), note: (s) => entryOf(buildGeminiAfterToolEntry(s)) },
  ...(win32 ? [{ name: 'gemini-cli (PowerShell 7)', launch: gemini('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), decide: (s: string) => entryOf(buildGeminiBeforeToolEntry(s)) }] : []),
  { name: 'hermes', launch: hermes, decide: (s) => hermesHookEntry(s).command as string },
]

describe.each(['plain', "it's", "it's a project"])('a gate in a folder named "%s"', (folder) => {
  const script = join(base, folder, 'check.sh')
  beforeAll(() => {
    mkdirSync(dirname(script), { recursive: true })
    writeFileSync(script, '#!/usr/bin/env bash\n[ -n "${1:-}" ] && { echo "$*"; exit 0; }\nif grep -q block; then exit 2; fi\nexit 0\n', { mode: 0o755 })
  })

  it.each(HARNESSES)('$name: runs, reads the call and returns the answer', async ({ launch, decide, note }) => {
    expect((await launch(decide(script), '{"tool": "block"}')).code).toBe(2)
    expect((await launch(decide(script), '{"tool": "fine"}')).code).toBe(0)
    if (note) expect((await launch(note(script), '{}')).stdout.trim()).toMatch(/^--event \w+$/)
  })

  it.runIf(win32).each(HARNESSES.filter((h) => /openhands|gemini/.test(h.name)))('$name: refuses the call when there is no bash', async ({ launch, decide }) => {
    const system = [join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0'), join(process.env.SystemRoot!, 'System32')].join(';')
    const command = decide(script).replace(gitBash(), 'C:\\missing\\bash.exe')
    expect((await launch(command, '{"tool": "fine"}', withPath(system))).code).toBe(2)
  })
})

describe.runIf(win32)("Cline's hook on Windows", () => {
  const root = join(base, 'cline project')
  const file = (name: string): string => join(root, '.clinerules', 'hooks', name)
  const extension = (command: string): string => JSON.stringify({ hookName: 'PreToolUse', taskId: 't', preToolUse: { toolName: 'execute_command', parameters: { command } } })
  const cli = (command: string): string => JSON.stringify({ hookName: 'tool_call', taskId: 't', tool_call: { id: '1', name: 'run_commands', input: { commands: [command] } } })
  const viaExtension = (input: string, path = defaultPath) =>
    run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file('PreToolUse.ps1')], input, { env: withPath(path) })
  const cancelled = (r: { stdout: string }): boolean => (JSON.parse(r.stdout) as { cancel: boolean }).cancel

  beforeAll(async () => {
    mkdirSync(root, { recursive: true })
    await writeClineHooks(root, 'http://localhost:4000', 'ws_test')
  })

  it('decides a call from the extension, which runs only the .ps1', async () => {
    expect(readFileSync(file('PreToolUse.ps1'), 'utf8')).toContain('PreToolUse')
    expect(cancelled(await viaExtension(extension('rm -rf .intutic\\hooks — now')))).toBe(true)
    expect(cancelled(await viaExtension(extension('npm test')))).toBe(false)
  })

  it('leaves a call from the CLI, which runs both files, to the other one', async () => {
    const input = cli('rm -rf .intutic\\hooks')
    expect(cancelled(await viaExtension(input))).toBe(false)
    expect(cancelled(await run(process.execPath, [file('PreToolUse')], input))).toBe(true)
  })

  it('refuses the call when node is not found', async () => {
    expect(cancelled(await viaExtension(extension('npm test'), join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0')))).toBe(true)
  })
})
