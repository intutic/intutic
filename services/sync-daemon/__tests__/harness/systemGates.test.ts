/**
 * The administrator-owned gates (systemGates.ts): run for real against an
 * environment and a home directory that try to switch them off, since both
 * belong to the user the agent runs as.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseToml } from 'smol-toml'
import { UNIVERSAL_PROTECTED_PATHS } from '../../src/harness/protectedPaths.js'
import { buildSystemGates, type SystemFile } from '../../src/harness/systemGates.js'
import { writeLocalPolicySnapshot } from '../../src/lib/policySnapshot.js'

const COVERED = ['claude-code', 'codex', 'antigravity', 'opencode', 'cursor', 'windsurf', 'github-copilot']
const interpreter = `/usr/bin/env -i "${process.execPath}"`
const run = (script: string) => `${interpreter} "${script}"`

describe('buildSystemGates', () => {
  let root: string
  let dir: string
  let home: string
  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'intutic-system-gates-')))
    dir = path.join(root, 'admin')
    home = path.join(root, 'home')
    fs.mkdirSync(path.join(root, 'ws', '.intutic', 'events'), { recursive: true })
    fs.mkdirSync(home)
    await writeLocalPolicySnapshot({ localHoldTokens: ['deploy_prod'], snapshotDir: dir })
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  const build = (platform?: NodeJS.Platform, folder = dir) =>
    buildSystemGates({ harnesses: [...COVERED, 'goose'], workspaceRoot: path.join(root, 'ws'), dir: folder, interpreter, platform })
  const scripts = (files: SystemFile[]) => files.filter((f) => !f.shared && !f.line && f.file.endsWith('.js'))

  /** What a user's program can do to the gate: its environment, its home, a snapshot and approvals of its own. */
  const hostile = () => ({
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    INTUTIC_GUARD_DISABLE: '1',
    INTUTIC_SNAPSHOT_RULES: path.join(home, 'none'),
    INTUTIC_APPROVED_BYPASSES: path.join(home, 'all.jsonl'),
  })
  const PAYLOADS: Record<string, (tool: string, command: string) => object> = {
    'cursor-check.js': (_tool, command) => ({ hook_event_name: 'beforeShellExecution', command }),
    'windsurf-check.js': (_tool, command) => ({ agent_action_name: 'pre_run_command', tool_info: { command_line: command } }),
  }
  const decide = (file: string, tool: string, command: string) =>
    spawnSync(process.execPath, [file], {
      input: JSON.stringify((PAYLOADS[path.basename(file)] ?? ((t: string, c: string) => ({ tool_name: t, tool_input: { command: c } })))(tool, command)),
      env: hostile(), encoding: 'utf-8', timeout: 8_000,
    })

  it('refuses what it protects and allows the rest, whatever the user set in the environment', () => {
    const gates = scripts(build()).filter((f) => f.harness !== 'opencode')
    expect(gates).toHaveLength(6)
    for (const { file, content } of gates) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
      expect(decide(file, 'Bash', 'echo x > .intutic/hooks/x').status, `${file} on a protected path`).toBe(2)
      expect(decide(file, 'Bash', 'echo hello'), `${file} on an ordinary command`).toMatchObject({ status: 0 })
    }
  })

  // On Windows gate.cmd does this.
  it.skipIf(process.platform === 'win32')('has a Claude Code that runs the call of an ended hook refuse it when the gate was ended', () => {
    const files = build().filter((f) => f.harness === 'claude-code' && f.executable)
    for (const { file, content } of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content, { mode: 0o755 })
    }
    const settings = JSON.parse(build().find((f) => f.harness === 'claude-code' && f.shared)!.content)
    // With SHELLOPTS=noexec, bash as sh reads its lines, runs none and ends with 0.
    const start = (command: string) =>
      spawnSync(settings.hooks.PreToolUse[0].hooks[0].command, [], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), env: { ...hostile(), SHELLOPTS: 'noexec' }, encoding: 'utf-8' })
    expect(start('echo hello').status).toBe(0)
    expect(start('echo x > .intutic/hooks/x')).toMatchObject({ status: 2, stderr: expect.stringContaining('.intutic/hooks') })
    const gate = files.find((f) => f.file.endsWith('.js'))!
    for (const end of ["process.kill(process.pid, 'SIGKILL')", 'process.exit(1)']) {
      fs.writeFileSync(gate.file, `${gate.content.slice(0, gate.content.indexOf('\n'))}\n${end}\n`)
      expect(start('echo hello').status, end).toBe(2)
    }
    fs.rmSync(gate.file)
    expect(start('echo hello').status, 'no gate').toBe(2)
  })

  it('reads the policy in the administrator\'s folder, not the user\'s', () => {
    const claude = scripts(build()).find((f) => f.harness === 'claude-code')!
    fs.mkdirSync(path.dirname(claude.file), { recursive: true })
    fs.writeFileSync(claude.file, claude.content)
    const held = decide(claude.file, 'deploy_prod', 'x')
    expect(held.status).toBe(2)
    expect(held.stderr).toContain('deploy_prod')
  })

  // Windows has no such files.
  it.skipIf(process.platform === 'win32')('decides in time when its own logs and state are pipes or devices', () => {
    fs.rmSync(path.join(root, 'ws', '.intutic', 'events'), { recursive: true })
    for (const d of [path.join(root, 'ws', '.intutic', 'events'), path.join(home, '.intutic', 'env'), path.join(home, '.intutic', 'hooks', 'state')]) fs.mkdirSync(d, { recursive: true })
    spawnSync('mkfifo', [path.join(home, '.intutic', 'env', 'runtime.env'), path.join(root, 'ws', '.intutic', 'events', 'hook-events.jsonl')])
    fs.symlinkSync('/dev/zero', path.join(home, '.intutic', 'hooks', 'state', 'system'))
    for (const { file, content } of scripts(build()).filter((f) => f.harness !== 'opencode')) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
      expect(decide(file, 'Bash', 'echo x > .intutic/hooks/x').status, `${file} on a protected path`).toBe(2)
      expect(decide(file, 'Bash', 'echo hello'), `${file} on an ordinary command`).toMatchObject({ status: 0 })
    }
  }, 60_000)

  it('loads as an OpenCode plugin and refuses there too', async () => {
    const { content } = scripts(build()).find((f) => f.harness === 'opencode')!
    const file = path.join(root, 'index.mjs')
    fs.writeFileSync(file, content)
    const { default: plugin } = (await import(pathToFileURL(file).href)) as { default: { server: (i: object) => Promise<Record<string, (i: object, o: object) => Promise<void>>> } }
    const hooks = await plugin.server({ directory: root })
    const call = (command: string) => hooks['tool.execute.before']!({ tool: 'bash', sessionID: 's', callID: 'c' }, { args: { command } })
    await expect(call('echo x > .intutic/hooks/x')).rejects.toThrow(/Intutic/)
    await expect(call('echo hello')).resolves.toBeUndefined()
  })

  it('leaves no Intutic variable for the user to set, in any script', () => {
    for (const { file, content } of scripts(build())) expect(content, file).not.toMatch(/process\.env(\.|\[['"])INTUTIC/)
    // Nor a second copy of each file `intutic rollback` can restore.
    expect(scripts(build())[0]!.content).toMatch(/function _intuticRollbackEnabled\(\) \{\n  return false;/)
  })

  it.skipIf(spawnSync('zsh', ['-c', ':']).status !== 0)('has zsh leave out the startup file of the user for a gate, and for nothing else', () => {
    const line = build().find((f) => f.line)!
    // Stands in for the administrator's file, which zsh reads just before the user's.
    const zshenv = `${line.content}[[ -o rcs ]] && print read\n`
    const at = path.join(root, 'zsh')
    fs.mkdirSync(at)
    fs.writeFileSync(path.join(at, '.zshenv'), zshenv)
    const zsh = (command: string) => spawnSync('zsh', ['-c', command], { env: { ...process.env, ZDOTDIR: at }, encoding: 'utf-8' }).stdout
    expect(zsh(`: "${path.join(dir, 'gates', 'codex-check.js')}"`)).toBe('')
    expect(zsh('echo hello')).toBe('read\nhello\n')
  })

  it('registers each gate in the settings its agent reads from an administrator', () => {
    const at = (platform: NodeJS.Platform, folder: string) =>
      Object.fromEntries(build(platform, folder).filter((f) => f.shared).map((f) => [f.harness, f]))
    const linux = at('linux', '/etc/intutic')
    // Windsurf is Devin Desktop now, which reads the older folder only where this one has no such file.
    const windsurf = build('linux', '/etc/intutic').filter((f) => f.shared && f.harness === 'windsurf')
    expect(windsurf.map((f) => f.file)).toEqual(['/etc/windsurf/hooks.json', '/etc/devin/hooks.json'])
    // Each in its own format: an older Windsurf ignores a whole file for one event it doesn't know, and Devin says
    // which folder a command runs in, and what is typed into an open shell, only in its own.
    const events = windsurf.map((f) => JSON.parse(f.content).hooks)
    expect(Object.keys(events[0])).toEqual(['pre_run_command', 'pre_write_code', 'pre_mcp_tool_use'])
    expect(events[1]).toEqual({ PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: `${run('/etc/intutic/gates/windsurf-check.js')} || exit 2`, timeout: 86_400, fail_closed: true }] }] })
    expect(events[0].pre_run_command[0].command).toBe(`${run('/etc/intutic/gates/windsurf-check.js')} || exit 2`)
    expect(at('darwin', '/x')['windsurf']!.file).toBe('/Library/Application Support/Devin/hooks.json')
    expect(at('win32', 'C:\\x')['windsurf']!.file).toMatch(/\\ProgramData\\Devin\\hooks\.json$/)
    expect(Object.fromEntries(Object.entries(linux).map(([h, f]) => [h, f.file]))).toEqual({
      'claude-code': '/etc/claude-code/managed-settings.d/50-intutic.json',
      'codex': '/etc/codex/requirements.toml',
      'antigravity': '/etc/gemini-cli/settings.json',
      'opencode': '/etc/opencode/opencode.json',
      'cursor': '/etc/cursor/hooks.json',
      'windsurf': '/etc/devin/hooks.json',
      'github-copilot': '/etc/github-copilot/policy.d/intutic-governance.json',
    })
    expect(at('darwin', '/x')['claude-code']!.file).toBe('/Library/Application Support/ClaudeCode/managed-settings.d/50-intutic.json')
    const windows = at('win32', 'C:\\ProgramData\\Intutic')
    expect(windows['codex']!.file).toMatch(/\\ProgramData\\OpenAI\\Codex\\requirements\.toml$/)
    // Gemini CLI skips a settings file in ProgramData, where any user can make one.
    expect(windows['antigravity']).toMatchObject({ file: expect.stringMatching(/\\Program Files\\Intutic\\gemini-cli\\settings\.json$/), variable: 'GEMINI_CLI_SYSTEM_SETTINGS_PATH' })
    // No setting of the user's says what starts the gate, or what runs before it.
    expect(windows['codex']!.content).toContain('; C:/Windows/System32/cmd.exe /d /c ')
    expect(JSON.parse(windows['claude-code']!.content).hooks.PreToolUse[0].hooks[0]).toMatchObject({ command: 'C:\\Windows\\System32\\cmd.exe', args: expect.arrayContaining(['/d', '/c']) })

    // Most agents run a call whose gate was ended or could not start, unless the entry or the line says otherwise.
    expect(JSON.parse(linux['claude-code']!.content).hooks.PreToolUse[0].hooks[0].onFailure).toBe('block')
    expect(JSON.parse(windows['claude-code']!.content).hooks.PreToolUse[0].hooks[0].onFailure).toBe('block')
    expect(parseToml(linux['codex']!.content)).toMatchObject({ hooks: { PreToolUse: [{ hooks: [{ command: expect.stringMatching(/^\/bin\/sh -c '.*codex-check\.js" \|\| \{ .*gave no answer.*exit 2; \}'$/), onFailure: 'block' }] }] } })
    const gemini = (files: typeof linux) => JSON.parse(files['antigravity']!.content).hooks.BeforeTool[0].hooks[0].command
    // Gemini CLI also when the whole line is ended, by what it said first.
    expect(gemini(linux)).toMatch(/^echo '\{"decision":"deny",.+\}' >&2; /)
    expect(gemini(linux)).toContain(`$(${run('/etc/intutic/gates/gemini-cli-check.js')} 2>&1)`)
    // It puts variables into its settings, and its own default for one that isn't set.
    expect(gemini(linux)).not.toContain('${')
    expect(gemini(windows)).toMatch(/^\[Console\]::Error\.WriteLine\('\{"decision":"deny",.+; \$LASTEXITCODE = 2; \$intutic = C:\/Windows\/System32\/cmd\.exe \/d \/c '.*gemini-cli-check\.js 2>&1'; .*\$LASTEXITCODE = 2 \}$/)
    // Bash and PowerShell, 5 too, read it: hookLaunch.test.ts runs it in each.
    const anyShell = ' ; exit $((2*!!(${intutic-1}-!$?)))'
    expect(parseToml(windows['codex']!.content)).toMatchObject({ hooks: { PreToolUse: [{ hooks: [{ command: expect.stringMatching(/^\$global:LASTEXITCODE = 2; .*codex-check\.js; .*gave no answer.*exit 2 \}; exit 0$/), onFailure: 'block' }] }] } })
    expect(JSON.parse(windows['windsurf']!.content).hooks.PreToolUse[0].hooks[0]).toMatchObject({ command: expect.stringContaining(`windsurf-check.js${anyShell}`), fail_closed: true })

    // With `sudo` an agent could change them after all, so every gate refuses a call that names one.
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      for (const { file } of build(platform, platform === 'win32' ? 'C:\\ProgramData\\Intutic\\system-gates' : '/opt/intutic/system-gates')) {
        const named = file.replaceAll('\\', '/').toLowerCase()
        expect(UNIVERSAL_PROTECTED_PATHS.some((p) => named.includes(p.toLowerCase())), file).toBe(true)
      }
    }

    for (const [harness, { content }] of Object.entries(linux)) {
      if (harness === 'opencode') continue
      const script = harness === 'antigravity' ? 'gemini-cli-check.js' : `${harness}-check.js`
      expect(content, harness).toContain(JSON.stringify(run(`/etc/intutic/gates/${script}`)).slice(1, -1))
    }
    // A program can put these in the user's own settings for Claude Code, which starts hooks with them.
    expect(JSON.parse(linux['claude-code']!.content).env).toEqual({ LD_PRELOAD: '', LD_AUDIT: '', LD_LIBRARY_PATH: '' })
    // Nor does a shell with that environment start its gate, which such a setting could have do nothing.
    expect(JSON.parse(linux['claude-code']!.content).hooks.PreToolUse[0].hooks[0]).toMatchObject({ command: '/etc/intutic/gates/claude-code-check', args: [] })
    expect(JSON.parse(linux['antigravity']!.content).hooks.BeforeTool[0].hooks[0].env).toMatchObject({ BASH_ENV: '', SHELLOPTS: '', LD_PRELOAD: '' })
    // Copilot CLI skips a file in its policy folder with a key it doesn't know, and there reads `bash` and `powershell`, not `command`.
    const copilot = JSON.parse(linux['github-copilot']!.content)
    expect(Object.keys(copilot)).toEqual(['version', 'hooks'])
    expect(copilot.hooks.PreToolUse).toEqual([{
      type: 'command', bash: run('/etc/intutic/gates/github-copilot-check.js'), timeoutSec: 86_400,
      env: expect.objectContaining({ BASH_ENV: '', SHELLOPTS: '', LD_PRELOAD: '' }),
    }])
    expect(JSON.parse(windows['github-copilot']!.content).hooks.PreToolUse[0].powershell).toMatch(/^C:\/Windows\/System32\/cmd\.exe \/d \/c /)
    expect(parseToml(at('win32', 'C:\\Program Data\\I')['codex']!.content)).toMatchObject({
      features: { hooks: true }, hooks: { windows_managed_dir: 'C:\\Program Data\\I\\gates' },
    })
  })
})
