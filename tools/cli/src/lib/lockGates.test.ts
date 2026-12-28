/**
 * `intutic exec --lock-gates`, with the system's own programs doing the
 * refusing: sandbox-exec on macOS, bubblewrap on Linux where it can run. For
 * Windows see lockWindows.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'intutic-lock-')))
const home = () => join(base, 'home')
const ws = () => join(base, 'ws')
// Before the import: the paths under the home directory are worked out once.
process.env.HOME = process.env.USERPROFILE = home()
delete process.env.CODEX_HOME

const { lockGates } = await import('./lockGates.js')
const { writeFileAtomic } = await import('@intutic/sync-daemon/lib/atomicWrite')

const put = async (file: string, text: string) => {
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

beforeEach(async () => {
  await put(join(home(), '.intutic', 'config.json'), '{}')
  await put(join(home(), '.intutic', 'hooks', 'policy-snapshot.rules'), 'rules')
  await put(join(home(), '.intutic', 'originals', 'a.json'), '{}')
  await put(join(home(), '.claude', 'settings.json'), '{"hooks":{}}')
  await put(join(ws(), '.intutic', 'hooks', 'claude-code-check.js'), 'gate')
  await put(join(ws(), '.intutic', 'hooks', 'codex-check.js'), 'gate')
  await put(join(ws(), '.claude', 'settings.json'), '{"hooks":{}}')
  await put(join(ws(), '.cursor', 'hooks.json'), '{}')
  await put(join(ws(), 'src', 'index.ts'), 'code')
})
afterEach(async () => {
  for (const name of await fs.readdir(base)) await fs.rm(join(base, name), { recursive: true, force: true })
})
afterAll(() => fs.rm(base, { recursive: true, force: true }))

const canLock =
  process.platform === 'darwin' ||
  (process.platform === 'linux' && spawnSync('bwrap', ['--dev-bind', '/', '/', 'true']).status === 0)

/** Ubuntu's AppArmor profile for bubblewrap leaves what it starts no right to mount, so a link stays open there. */
const canHoldLinks =
  process.platform !== 'linux' ||
  spawnSync('bwrap', ['--unshare-user', '--uid', '0', '--gid', '0', '--dev-bind', '/', '/', '--cap-add', 'CAP_SYS_ADMIN', 'mount', '--bind', '/tmp', '/tmp']).status === 0

/** Runs `script` under the lock; what it printed. */
async function locked(script: string): Promise<string> {
  const lock = await lockGates(ws())
  try {
    const [exe, args] = lock.command('sh', ['-c', script])
    const run = spawnSync(exe, args, { cwd: ws(), encoding: 'utf8' })
    return run.stdout + run.stderr
  } finally {
    await lock.release()
  }
}

describe.runIf(canLock)('lockGates', () => {
  const refused = async (script: string, file: string) => {
    const before = await fs.readFile(file, 'utf8')
    expect(await locked(`(${script}) 2>/dev/null && echo DONE || echo REFUSED`), script).toBe('REFUSED\n')
    expect(await fs.readFile(file, 'utf8'), script).toBe(before)
  }

  it('refuses a change to a gate, its registration, the snapshot and the record of what Intutic wrote, however it is made', async () => {
    const gate = join(ws(), '.intutic', 'hooks', 'claude-code-check.js')
    await refused(`echo x > ${gate}`, gate)
    await refused(`mv src/index.ts ${gate}`, gate)
    await refused(`chmod 600 ${gate} && rm -f ${gate}`, gate)
    await refused(`mv .intutic/hooks .intutic/aside`, gate)
    await refused(`mv .intutic aside`, gate)
    await refused(`mv ${ws()} ${ws()}-aside`, gate)
    await refused(`node -e 'const n = ["settings","json"].join("."); require("fs").writeFileSync(".claude/" + n, "{}")'`, join(ws(), '.claude', 'settings.json'))
    await refused('echo x > "$HOME/.claude/settings.json"', join(home(), '.claude', 'settings.json'))
    await refused('echo x > "$HOME/.intutic/hooks/policy-snapshot.rules"', join(home(), '.intutic', 'hooks', 'policy-snapshot.rules'))
    await refused('echo x > "$HOME/.intutic/originals/a.json"', join(home(), '.intutic', 'originals', 'a.json'))
    await refused('echo x > "$HOME/.intutic/config.json"', join(home(), '.intutic', 'config.json'))
  }, 60_000)

  it('refuses a new file that would switch a gate off, or sign this machine in, and leaves none behind', async () => {
    for (const file of ['.claude/settings.local.json', '.codex/config.toml', '"$HOME/.codex/.env"', '"$HOME/.zshenv"', '"$HOME/.intutic/credentials.json"']) {
      expect(await locked(`(echo x > ${file}) 2>/dev/null && echo DONE || echo REFUSED`), file).toBe('REFUSED\n')
    }
    // No gate for it: the person's own business.
    expect(await locked('mkdir .gemini && echo x > .gemini/settings.json && echo DONE')).toBe('DONE\n')
    expect((await fs.readdir(ws())).sort()).toEqual(['.claude', '.cursor', '.gemini', '.intutic', 'src'])
    expect(await fs.readdir(join(ws(), '.claude'))).toEqual(['settings.json'])
    expect((await fs.readdir(join(home(), '.intutic'))).sort()).toEqual(['config.json', 'hooks', 'originals'])
  }, 60_000)

  it('stays locked when Intutic writes the same text again outside', async () => {
    const settings = join(ws(), '.claude', 'settings.json')
    const lock = await lockGates(ws())
    try {
      const [exe, args] = lock.command('sh', ['-c', 'echo up; read go; (echo x > .claude/settings.json) 2>/dev/null && echo DONE || echo REFUSED'])
      const agent = spawn(exe, args, { cwd: ws(), stdio: ['pipe', 'pipe', 'inherit'] })
      let out = ''
      agent.stdout.on('data', (d) => { out += d })
      await once(agent.stdout, 'data')
      await writeFileAtomic(settings, '{"hooks":{}}')
      agent.stdin.end('go\n')
      await once(agent, 'close')
      expect(out).toBe('up\nREFUSED\n')
    } finally {
      await lock.release()
    }
    expect(await fs.readFile(settings, 'utf8')).toBe('{"hooks":{}}')
  }, 30_000)

  it.runIf(process.platform === 'linux')('locks a file again that something else outside replaced', async () => {
    const settings = join(ws(), '.claude', 'settings.json')
    const lock = await lockGates(ws())
    try {
      const [exe, args] = lock.command('sh', ['-c', 'echo up; read go; (echo x > .claude/settings.json) 2>/dev/null && echo DONE || echo REFUSED; rm -f .claude/settings.json 2>/dev/null; echo x > .claude/other && echo WORKS'])
      const agent = spawn(exe, args, { cwd: ws(), stdio: ['pipe', 'pipe', 'inherit'] })
      lock.started?.(agent.pid!)
      let out = ''
      agent.stdout.on('data', (d) => { out += d })
      await once(agent.stdout, 'data')
      for (const text of ['{"a":1}', '{"a":2}']) {
        await fs.writeFile(`${settings}.new`, text)
        await fs.rename(`${settings}.new`, settings)
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }
      agent.stdin.end('go\n')
      await once(agent, 'close')
      expect(out).toBe('up\nREFUSED\nWORKS\n')
    } finally {
      await lock.release()
    }
    expect(await fs.readFile(settings, 'utf8')).toBe('{"a":2}')
  }, 30_000)

  it('lets the agent work, and the gates record what they decided', async () => {
    const out = await locked(
      'echo new > src/index.ts && mkdir -p out .claude/commands && echo x > .claude/commands/a.md && mv out out2 && ' +
        'mkdir -p "$HOME/.intutic/hooks/state/outcomes" .intutic/events && echo x > "$HOME/.intutic/hooks/state/outcomes/a.json" && ' +
        'echo x >> .intutic/events/hook-events.jsonl && ps -A >/dev/null && echo DONE',
    )
    expect(out).toBe('DONE\n')
    expect(await fs.readFile(join(ws(), 'src', 'index.ts'), 'utf8')).toBe('new\n')
  }, 30_000)

  it('follows links: the file a link leads to is locked, and so is the link', async () => {
    const dotfiles = join(base, 'dotfiles')
    await fs.rename(join(home(), '.claude'), dotfiles)
    await fs.symlink(dotfiles, join(home(), '.claude'))
    const settings = join(dotfiles, 'settings.json')
    await refused(`echo x > ${settings}`, settings)
    await refused('echo x > "$HOME/.claude/settings.json"', settings)
    await refused(`mv ${dotfiles} ${base}/aside`, settings)
    if (canHoldLinks) {
      await refused('ln -sfn /tmp "$HOME/.claude"', settings)
      await refused('mv "$HOME/.claude" "$HOME/aside"', settings)
      await refused('unshare -rm sh -c \'umount -l "$HOME/.claude" && rm "$HOME/.claude"\'', settings)
    }
    const lock = await lockGates(ws())
    await lock.release()
    expect(lock.openLinks).toEqual(canHoldLinks ? [] : [join(home(), '.claude')])
    expect(await fs.readlink(join(home(), '.claude'))).toBe(dotfiles)
  }, 30_000)

  it.runIf(process.platform === 'linux')('names a link it cannot hold, and locks the rest', async () => {
    const dotfiles = join(base, 'dotfiles')
    await fs.rename(join(home(), '.claude'), dotfiles)
    await fs.symlink(dotfiles, join(home(), '.claude'))
    await put(join(base, 'bin', 'perl'), '#!/bin/sh\nexit 1\n')
    await fs.chmod(join(base, 'bin', 'perl'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${join(base, 'bin')}:${path}`
    try {
      const lock = await lockGates(ws())
      await lock.release()
      expect(lock.openLinks).toEqual([join(home(), '.claude')])
      await refused(`echo x > ${join(dotfiles, 'settings.json')}`, join(dotfiles, 'settings.json'))
    } finally {
      process.env.PATH = path
    }
  }, 30_000)

  it.runIf(process.platform === 'linux')('leaves the agent no more rights than it had', async () => {
    await fs.symlink('settings.json', join(ws(), '.claude', 'settings.local.json'))
    expect(await locked('grep -c "^CapEff:.*0000000000000000$" /proc/self/status; id -u')).toBe(`1\n${process.getuid!()}\n`)
  }, 30_000)

  it.runIf(process.platform === 'darwin')('refuses to have another program act for the agent', async () => {
    expect(await locked('launchctl submit -l intutic-lock-test -- /usr/bin/true >/dev/null 2>&1 && echo DONE || echo REFUSED')).toBe('REFUSED\n')
  })

})

describe('lockGates where it cannot', () => {
  it('says why, and leaves nothing behind', async () => {
    await expect(lockGates(join(base, 'src'))).rejects.toThrow(/gate/)
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'freebsd' })
    try {
      await expect(lockGates(ws())).rejects.toThrow(/freebsd/)
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
    expect(await fs.readdir(join(ws(), '.claude'))).toEqual(['settings.json'])
  })
})
