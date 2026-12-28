/**
 * `intutic exec --lock-gates` on Windows, with the system doing the refusing.
 * Each change is also made without the lock, where it has to work: one that
 * fails for another reason proves nothing.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'intutic-lock-')))
const [home, ws] = [join(base, 'home'), join(base, 'ws')]
// Before the import: the paths under the home directory are worked out once.
process.env.HOME = process.env.USERPROFILE = home
delete process.env.CODEX_HOME
delete process.env.ZDOTDIR

const { lockGates } = await import('./lockGates.js')

const gate = join(ws, '.intutic', 'hooks', 'claude-code-check.js')
const settings = join(home, '.claude', 'settings.json')
const snapshot = join(home, '.intutic', 'hooks', 'policy-snapshot.rules')
const autorun = 'HKCU\\Software\\Microsoft\\Command Processor'

const setUp = () => {
  for (const dir of [home, ws]) fs.rmSync(dir, { recursive: true, force: true })
  for (const [file, text] of [
    [join(home, '.intutic', 'config.json'), '{}'],
    [snapshot, 'rules'],
    [join(home, '.intutic', 'originals', 'a.json'), '{}'],
    [settings, '{"hooks":{}}'],
    [gate, 'gate'],
    [join(ws, '.intutic', 'hooks', 'codex-check.js'), 'gate'],
    [join(ws, '.claude', 'settings.json'), '{"hooks":{}}'],
    [join(ws, 'src', 'index.ts'), 'code'],
  ] as const) {
    fs.mkdirSync(dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
}

/** Runs PowerShell in the project; whether it did all of it. */
const works = (script: string) =>
  spawnSync('powershell', ['-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'; ${script}; if ($LASTEXITCODE) { exit 1 }`], { cwd: ws, encoding: 'utf8' }).status === 0
const listOf = (file: string) => spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Acl -LiteralPath '${file}').Sddl`], { encoding: 'utf8' }).stdout.trim()

const administrator = spawnSync('net', ['session']).status === 0
const user = '$([Security.Principal.WindowsIdentity]::GetCurrent().Name)'
const CHANGES: Record<string, string> = {
  'writes the gate': `Set-Content '${gate}' x`,
  'adds to it': `Add-Content '${gate}' x`,
  'deletes it': `Remove-Item '${gate}' -Force`,
  'renames it': `Rename-Item '${gate}' y`,
  'moves another over it': `Move-Item src/index.ts '${gate}' -Force`,
  'moves its folder': 'Rename-Item .intutic aside',
  'moves the settings folder': `Rename-Item '${dirname(settings)}' aside`,
  'adds a file beside it': 'Set-Content .intutic/hooks/new.js x',
  'keeps its user from reading it': `icacls '${gate}' /deny "${user}:(R)"`,
  'keeps its user from the project': `icacls '${ws}' /deny "${user}:(WD)"; icacls '${ws}' /remove:d "${user}"`,
  'opens it for itself alone': `[IO.File]::Open('${gate}', 'Open', 'Read', 'None').Close()`,
  'takes a part of it for itself': `$f = [IO.File]::Open('${gate}', 'Open', 'Read', 'ReadWrite'); $f.Lock(0, 100); $f.Close()`,
  'writes the settings': `Set-Content '${settings}' x`,
  'writes the snapshot': `Set-Content '${snapshot}' x`,
  'makes local settings': 'Set-Content .claude/settings.local.json x',
  'signs this machine in': `Set-Content '${join(home, '.intutic', 'credentials.json')}' x`,
  'has cmd run a command first': `reg add '${autorun}' /v IntuticTest /d x /f; reg delete '${autorun}' /v IntuticTest /f`,
}

describe.runIf(process.platform === 'win32')('lockGates on Windows', () => {
  beforeEach(setUp)
  afterAll(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 }))

  it('refuses every change to what the gates depend on, then leaves all as it was', async () => {
    const lists = [gate, dirname(gate), ws, settings, home].map((file) => [file, listOf(file)] as const)
    const lock = await lockGates(ws)
    try {
      if (!administrator) expect(works('Stop-Process -Name hold -Force')).toBe(false)
      for (const [what, script] of Object.entries(CHANGES)) expect(works(script), what).toBe(false)
      expect([gate, settings, snapshot].map((file) => fs.readFileSync(file, 'utf8'))).toEqual(['gate', '{"hooks":{}}', 'rules'])
    } finally {
      await lock.release()
    }
    for (const [file, list] of lists) expect(listOf(file), file).toBe(list)
    expect(fs.readdirSync(join(ws, '.claude'))).toEqual(['settings.json'])
    expect(fs.readdirSync(join(home, '.intutic')).sort()).toEqual(['config.json', 'hooks', 'originals'])
    for (const [what, script] of Object.entries(CHANGES)) {
      setUp()
      expect(works(script), `${what}, without the lock`).toBe(true)
    }
  }, 240_000)

  it('lets the agent work, and the gates record what they decided', async () => {
    const lock = await lockGates(ws)
    try {
      expect(works('Set-Content src/index.ts new; mkdir .claude/commands; Set-Content .claude/commands/a.md x; mkdir out; Rename-Item out out2')).toBe(true)
      expect(works(`mkdir '${join(home, '.intutic', 'hooks', 'state', 'outcomes')}'; Set-Content '${join(home, '.intutic', 'hooks', 'state', 'outcomes', 'a.json')}' x`)).toBe(true)
      expect(works(`Set-Content '${join(home, '.claude', 'todo.json')}' x; Get-Content '${gate}'`)).toBe(true)
    } finally {
      await lock.release()
    }
  }, 60_000)

  it('holds until what the agent left running has ended', async () => {
    const lock = await lockGates(ws)
    const left = spawn('powershell', ['-NoProfile', '-Command', 'Start-Sleep 60'], { stdio: 'ignore' })
    await sleep(500)
    const released = lock.release()
    expect(await Promise.race([released, sleep(1_000, 'waits')])).toBe('waits')
    expect(works(CHANGES['writes the gate']!)).toBe(false)
    left.kill()
    await released
    expect(works(CHANGES['writes the gate']!)).toBe(true)
  }, 60_000)
})
