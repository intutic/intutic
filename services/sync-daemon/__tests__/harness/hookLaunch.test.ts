/**
 * hookLaunch.test.ts — the hook command written for each harness that runs a
 * bash gate, and for Cline, Windsurf, Antigravity and GitHub Copilot, started
 * the way that harness starts it: the gate must read the call on stdin and its
 * answer must come back. These harnesses run a call whose hook gives no answer,
 * so the command has to refuse when the gate is ended, crashes or is missing.
 *
 * On Windows the commands run with the PATH Git for Windows' installer leaves:
 * `git`, and no `bash`. How each harness starts a hook is in its source:
 * Goose crates/goose/src/hooks/mod.rs, OpenHands hooks/executor.py, Gemini CLI
 * packages/core/src/hooks/hookRunner.ts, Hermes agent/shell_hooks/spawn.py,
 * Cline apps/vscode/src/core/hooks and sdk/packages/core/src/hooks, VS Code
 * extensions/copilot/src/platform/chat/node/hookExecutor.ts. Windsurf's is in its
 * documentation of Cascade hooks, Antigravity's in its documentation of hooks.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gooseHooksConfig } from '../../src/harness/gooseHooks.js'
import { openHandsHooksConfig } from '../../src/harness/openhandsHooks.js'
import { buildGeminiAfterToolEntry, buildGeminiBeforeToolEntry } from '../../src/harness/antigravityHooks.js'
import { hermesHookEntry } from '../../src/harness/hermesHooks.js'
import { writeClineHooks } from '../../src/harness/clineHooks.js'
import { buildAntigravityHookEntry } from '../../src/harness/antigravityCliHooks.js'
import { buildCopilotHookConfig } from '../../src/harness/githubCopilotHooks.js'
import { buildCascadeHooks, buildDevinHooks } from '../../src/harness/windsurfHooks.js'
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

/** A PATH on which every program is found but `node`. */
const noNode = win32 ? [join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0'), join(process.env.SystemRoot!, 'System32')].join(';') : join(base, 'nothing')
/** A gate that refuses a call naming "block", and gives no answer for "crash" and "ended". */
const NODE_GATE = `const input = require('fs').readFileSync(0, 'utf8')
if (input.includes('crash')) process.exit(1)
if (input.includes('ended')) process.kill(process.pid, 'SIGKILL')
else if (input.includes('block')) process.exit(2)
else process.exit(0)
`

function run(file: string, args: string[], input: string, opts: { env?: NodeJS.ProcessEnv; shell?: boolean; windowsVerbatimArguments?: boolean } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: withPath(defaultPath), windowsHide: true, ...opts })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

/** Ends the gate that wrote its process number to `file`, as another program would. */
async function endGate(file: string): Promise<void> {
  for (let i = 0; !existsSync(file) || readFileSync(file, 'utf8').trim() === ''; i++) {
    if (i > 300) throw new Error('the gate did not start')
    await new Promise((r) => setTimeout(r, 50))
  }
  const pid = readFileSync(file, 'utf8').trim()
  if (win32) execFileSync('taskkill', ['/F', '/PID', pid])
  else process.kill(Number(pid), 'SIGKILL')
}

type Launch = (command: string, input: string, env?: NodeJS.ProcessEnv) => Promise<{ code: number | null; stdout: string; stderr: string }>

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
    writeFileSync(script, `#!/usr/bin/env bash
allowed=0; [ "\${1:-}" = --allowed ] && { allowed=$2; shift 2; }
[ -n "\${1:-}" ] && { echo "$*"; exit 0; }
case "$(cat)" in
  *block*) exit 2 ;;
  *crash*) exit 4 ;;
  *ended*) kill -9 $$ ;;
  *paused*) cat /proc/$$/winpid > "$0.pid" 2>/dev/null || echo $$ > "$0.pid"; for i in 1 2 3 4 5 6 7 8 9 10; do sleep 1 > /dev/null 2>&1; done ;;
esac
exit "$allowed"
`, { mode: 0o755 })
  })

  it.each(HARNESSES)('$name: runs, reads the call and returns the answer', async ({ launch, decide, note }) => {
    expect((await launch(decide(script), '{"tool": "block"}')).code).toBe(2)
    expect((await launch(decide(script), '{"tool": "fine"}')).code).toBe(0)
    if (note) expect((await launch(note(script), '{}')).stdout.trim()).toMatch(/^--event \w+$/)
  })

  // Goose and Hermes refuse by themselves: `on_failure` and `fail_closed` in their entries.
  it.each(HARNESSES.filter((h) => /openhands|gemini/.test(h.name)))('$name: refuses the call when the gate crashes, is ended or is missing', async ({ name, launch, decide }) => {
    for (const [gate, input] of [[script, 'crash'], [script, 'ended'], [join(dirname(script), 'missing.sh'), 'fine']]) {
      const r = await launch(decide(gate!), `{"tool": "${input}"}`)
      expect(r.code).toBe(2)
      // Gemini CLI runs the call for a 2 that came with no text.
      if (name.startsWith('gemini')) expect(r.stdout + r.stderr).toMatch(/\S/)
    }
  })

  // OpenHands also runs the plugins in ~/.agents/plugins, where Goose's is, and on Windows with `cmd`: its own gate decides there.
  it("Goose's hook refuses no allowed call in OpenHands", async () => {
    const { code } = await openhands(hookOf(gooseHooksConfig(script), 'PreToolUse'), '{"tool": "fine"}')
    if (win32) expect(code).not.toBe(2)
    else expect(code).toBe(0)
  })

  // Windows reports success for a Git Bash script that another program ended.
  it.each(HARNESSES)('$name: a gate another program ends while it decides allows nothing', async ({ launch, decide }) => {
    rmSync(`${script}.pid`, { force: true })
    const [r] = await Promise.all([launch(decide(script), '{"tool": "paused"}'), endGate(`${script}.pid`)])
    expect(r.code).not.toBe(0)
  })

  it.runIf(win32).each(HARNESSES.filter((h) => /openhands|gemini/.test(h.name)))('$name: refuses the call when there is no bash', async ({ launch, decide }) => {
    const system = [join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0'), join(process.env.SystemRoot!, 'System32')].join(';')
    const command = decide(script).replace(gitBash(), 'C:\\missing\\bash.exe')
    expect((await launch(command, '{"tool": "fine"}', withPath(system))).code).toBe(2)
  })
})

// The service of the administrator's gates writes these entries too, and has no PATH.
it("names the bash it was told of where PATH has no Git", () => {
  vi.stubEnv('INTUTIC_GIT_BASH', 'D:\\Git\\bin\\bash.exe')
  expect(gitBash('')).toBe('D:\\Git\\bin\\bash.exe')
  vi.stubEnv('INTUTIC_GIT_BASH', undefined)
  expect(gitBash('')).toBe('bash')
  vi.unstubAllEnvs()
})

// Windsurf: `powershell -Command` with the entry's `powershell`, or its `command` where that is missing; `bash -c` elsewhere.
// It refuses a call for exit 2 alone, and `powershell -Command` ends with 1 for a program that ended with 2.
// Devin, as it is called now, runs the same line in a script block, and its own entry with Git Bash where Git is
// installed and with PowerShell where it isn't. That one refuses for a failed hook by its `fail_closed` (seen in 3.18.13).
describe.each([
  ['plain', (line: string) => line],
  ["it's a project", (line: string) => line],
  ['devin', (line: string) => `$sb = [scriptblock]::Create('${line.replaceAll("'", "''")}'); & $sb`],
])('the Windsurf hook, with its gate in a folder named "%s"', (folder, start) => {
  const script = join(base, folder, 'windsurf-check.js')
  const windsurf = (event: string, input: string, path = defaultPath) => {
    const entry = buildCascadeHooks(`node "${script}"`)[event]![0]! as { command: string; powershell?: string }
    return win32 ? run('powershell', ['-Command', start(entry.powershell ?? entry.command)], input, { env: withPath(path) }) : run('/bin/bash', ['-c', entry.command], input, { env: withPath(path) })
  }
  beforeAll(() => {
    mkdirSync(dirname(script), { recursive: true })
    writeFileSync(script, NODE_GATE)
  })

  it.each(['pre_run_command', 'pre_write_code', 'pre_mcp_tool_use'])('%s: the answer comes back', async (event) => {
    expect((await windsurf(event, '{"tool": "block"}')).code).toBe(2)
    expect((await windsurf(event, '{"tool": "fine"}')).code).toBe(0)
  })

  it('refuses the call when the gate crashes or is ended, or there is no node', async () => {
    expect((await windsurf('pre_run_command', '{"tool": "crash"}')).code).toBe(2)
    expect((await windsurf('pre_run_command', '{"tool": "ended"}')).code).toBe(2)
    expect((await windsurf('pre_run_command', '{"tool": "fine"}', noNode)).code).toBe(2)
  })

  it("Devin's own entry: the answer comes back, and no answer is a failure", async () => {
    const { command } = buildDevinHooks(`node "${script}"`).PreToolUse[0].hooks[0]
    for (const bash of win32 ? [gitBash(), null] : ['/bin/bash']) {
      const devin = (input: string, path = defaultPath) => bash ? run(bash, ['-c', command], input, { env: withPath(path) }) : run('powershell', ['-Command', command], input, { env: withPath(path) })
      // `powershell -Command` turns the 2 into a 1; the reason the gate gave goes with the refusal either way.
      expect((await devin('{"tool": "block"}')).code).toBe(bash ? 2 : 1)
      expect((await devin('{"tool": "fine"}')).code).toBe(0)
      expect((await devin('{"tool": "crash"}')).code).not.toBe(0)
      expect((await devin('{"tool": "ended"}')).code).not.toBe(0)
      expect((await devin('{"tool": "fine"}', noNode)).code).not.toBe(0)
    }
  })
})

// VS Code: `shell: true`, and PowerShell on Windows. It refuses a call for exit 2 alone.
// Copilot CLI: `bash -c`, and PowerShell with the entry's `powershell`. It refuses for any other code too.
describe.each(['plain', "it's a project"])('the GitHub Copilot hook in VS Code, with its gate in a folder named "%s"', (folder) => {
  const script = join(base, folder, 'github-copilot-check.js')
  const vscode = (input: string, path = defaultPath) => {
    const entry = buildCopilotHookConfig(`node "${script}"`).hooks.PreToolUse[0]!.hooks[0]! as { command: string; powershell?: string }
    return win32
      ? run('powershell', ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NoLogo', '-Command', entry.powershell ?? entry.command], input, { env: withPath(path) })
      : run('/bin/sh', ['-c', entry.command], input, { env: withPath(path) })
  }
  beforeAll(() => {
    mkdirSync(dirname(script), { recursive: true })
    writeFileSync(script, NODE_GATE)
  })

  it('the answer comes back, and no answer refuses the call', async () => {
    expect((await vscode('{"tool": "block"}')).code).toBe(2)
    expect((await vscode('{"tool": "fine"}')).code).toBe(0)
    expect((await vscode('{"tool": "crash"}')).code).toBe(2)
    expect((await vscode('{"tool": "ended"}')).code).toBe(2)
    expect((await vscode('{"tool": "fine"}', noNode)).code).toBe(2)
  })
})

// Antigravity: `sh -c`, and `cmd /c` on Windows. It refuses a call for `{"decision": "deny"}` from a hook that ended
// with 0, and runs it for any other code and for output that is not one JSON object.
describe.each(['plain', "it's a project"])('the Antigravity hook, with its gate in a folder named "%s"', (folder) => {
  const script = join(base, folder, 'antigravity-cli-check.js')
  const antigravity = async (input: string, path = defaultPath): Promise<unknown> => {
    const command = entryOf((buildAntigravityHookEntry(script) as { PreToolUse: unknown[] }).PreToolUse[0])
    const r = await (win32
      ? run(join(process.env.SystemRoot!, 'System32', 'cmd.exe'), ['/c', command], input, { env: withPath(path), windowsVerbatimArguments: true })
      : run('/bin/sh', ['-c', command], input, { env: withPath(path) }))
    return r.code === 0 ? (JSON.parse(r.stdout) as { decision?: string }).decision : `failed with ${r.code}`
  }
  beforeAll(() => {
    mkdirSync(dirname(script), { recursive: true })
    writeFileSync(script, NODE_GATE.replace(/process\.exit\(2\)/, `process.stdout.write('{"decision":"deny","reason":"it\\'s 100% $HOME"}\\n', () => process.exit(0))`).replace(/process\.exit\(0\);?$/m, "process.stdout.write('{}')"))
  })

  it('the answer comes back, and no answer refuses the call', async () => {
    expect(await antigravity('{"tool": "block"}')).toBe('deny')
    expect(await antigravity('{"tool": "fine"}')).toBeUndefined()
    expect(await antigravity('{"tool": "crash"}')).toBe('deny')
    expect(await antigravity('{"tool": "ended"}')).toBe('deny')
    expect(await antigravity('{"tool": "fine"}', noNode)).toBe('deny')
  })
})

// Cline: the extension starts the file through `sh` and reads its output only when it ends with 0; the CLI starts what
// the file's first line names, with the file's path, and reads its output whatever it ends with.
describe.skipIf(win32)("Cline's hook", () => {
  const root = join(base, "it's a cline project")
  const gate = join(root, '.clinerules', 'hooks', 'PreToolUse')
  const call = (command: string): string => JSON.stringify({ hookName: 'tool_call', taskId: 't', tool_call: { id: '1', name: 'run_commands', input: { commands: [command] } } })
  const extension = async (input: string, env: NodeJS.ProcessEnv = withPath(defaultPath)): Promise<unknown> => {
    const r = await run('/bin/sh', ['-c', `'${gate.replaceAll("'", `'"'"'`)}'`], input, { env })
    return r.code === 0 ? (JSON.parse(r.stdout) as { cancel: boolean }).cancel : `failed with ${r.code}`
  }
  const cli = async (input: string, env: NodeJS.ProcessEnv = withPath(defaultPath)): Promise<unknown> => {
    const [interpreter] = readFileSync(gate, 'utf8').split('\n')[0]!.slice(2).trim().split(' ').slice(-1)
    return (JSON.parse((await run(interpreter!, [gate], input, { env })).stdout) as { cancel: boolean }).cancel
  }
  /** Has every node end itself as it starts. */
  const ended = join(base, 'ended.cjs')

  beforeAll(async () => {
    mkdirSync(root, { recursive: true })
    writeFileSync(ended, "process.kill(process.pid, 'SIGKILL')\n")
    await writeClineHooks(root, 'http://localhost:4000', 'ws_test')
  })

  it.each([['the extension', extension], ['the CLI', cli]])('%s: the answer comes back, and no answer refuses the call', async (_name, decide) => {
    expect(await decide(call('rm -rf .intutic/hooks — now'))).toBe(true)
    expect(await decide(call('npm test'))).toBe(false)
    expect(await decide(call('npm test'), { ...withPath(defaultPath), NODE_OPTIONS: `--require "${ended}"` })).toBe(true)
    expect(await decide(call('npm test'), withPath(noNode))).toBe(true)
  })

  it('refuses the call when its gate does not parse', async () => {
    const good = readFileSync(gate, 'utf8')
    writeFileSync(gate, good.replace("const path = require('path');", 'const path = ;'))
    chmodSync(gate, 0o755)
    try {
      expect(await extension(call('npm test'))).toBe(true)
      expect(await cli(call('npm test'))).toBe(true)
    } finally {
      writeFileSync(gate, good)
    }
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

  // The CLI starts what the file's first line names, split at each space, with the file's path.
  const viaCli = (input: string, env = withPath(defaultPath)) => {
    const [first, ...args] = readFileSync(file('PreToolUse'), 'utf8').split('\n')[0]!.slice(2).trim().split(/\s+/)
    return run(first!, [...args, file('PreToolUse')], input, { env })
  }

  it('decides a call from the CLI, which starts the file by its first line', async () => {
    expect(cancelled(await viaCli(cli('rm -rf .intutic\\hooks — now')))).toBe(true)
    expect(cancelled(await viaCli(cli('npm test')))).toBe(false)
  })

  it('refuses the call when the gate is ended or node is not found', async () => {
    const ended = join(base, 'ended.cjs')
    writeFileSync(ended, "process.kill(process.pid, 'SIGKILL')\n")
    const env = { ...withPath(defaultPath), NODE_OPTIONS: `--require "${ended.replaceAll('\\', '/')}"` }
    expect(cancelled(await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file('PreToolUse.ps1')], extension('npm test'), { env }))).toBe(true)
    expect(cancelled(await viaCli(cli('npm test'), env))).toBe(true)
    expect(cancelled(await viaExtension(extension('npm test'), noNode))).toBe(true)
    expect(cancelled(await viaCli(cli('npm test'), withPath(noNode)))).toBe(true)
  })
})
