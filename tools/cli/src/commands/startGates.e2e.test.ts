/**
 * While `intutic start`, `intutic gates watch` or an agent under `intutic exec`
 * runs with no control plane, the gates installed here stay in force: a gate, a registration or a hook setting changed by anything other
 * than Intutic is put back, every time, and doctor names what it finds changed
 * while nothing was running. Real files, a real watcher, real gates; HOME is a
 * scratch directory, moved before anything is imported.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'

const fake = vi.hoisted(() => {
  const { join } = process.getBuiltinModule('node:path')
  const { realpathSync } = process.getBuiltinModule('node:fs')
  const { tmpdir } = process.getBuiltinModule('node:os')
  const base = join(realpathSync.native(tmpdir()), `intutic-start-e2e-${process.pid}-${Date.now()}`)
  process.env.HOME = join(base, 'home')
  process.env.USERPROFILE = join(base, 'home')
  delete process.env.CODEX_HOME
  delete process.env.DSH_HOME
  delete process.env.XDG_CONFIG_HOME
  delete process.env.INTUTIC_PROXY_URL
  delete process.env.INTUTIC_SNAPSHOT_RULES
  // Nothing listens on the discard port: the n8n adapter's API calls fail fast.
  process.env.N8N_URL = 'http://127.0.0.1:9'
  return { base, home: join(base, 'home'), ws: join(base, 'home', 'code', 'my project') }
})

import * as fs from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { HarnessType } from '@intutic/shared-types'
import { buildProtectedPaths, guardSettingsFile } from '@intutic/sync-daemon'
import { runGatesInstall, runGatesWatch } from './gates.js'
import { gatesNotInForce, keepLocalGates } from '../lib/keepGates.js'
import { runExec } from './exec.js'
import { checkLocalGates } from './doctor.js'

const { base, home, ws } = fake
const gate = join(ws, '.intutic', 'hooks', 'claude-code-check.js')
const settings = join(ws, '.claude', 'settings.json')
const localSettings = join(ws, '.claude', 'settings.local.json')
const cursorHooks = join(ws, '.cursor', 'hooks.json')
const snapshot = join(home, '.intutic', 'hooks', 'policy-snapshot.rules')

const read = (file: string) => fs.readFile(file, 'utf-8').catch(() => null)

/** The policy snapshot's rules, without the time they were written. */
const policy = async () => (await read(snapshot))?.replace(/^#generated .*$/m, '') ?? null

async function put(path: string, content: string | object): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n')
}

async function until(what: string, holds: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (await holds()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`not within 15 seconds: ${what}`)
}

/** Whether the Claude Code gate refuses a command that removes its registration. */
function refuses(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [gate], {
      cwd: ws,
      env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home },
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    child.on('error', reject)
    child.on('close', (code) => resolve(code === 2))
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm .claude/settings.json' }, session_id: 's' }))
  })
}

let stop: (() => Promise<void>) | null = null
const said: string[] = []

beforeAll(async () => {
  await put(join(home, '.intutic', 'config.json'), { workspaceRoot: ws, harnesses: ['claude-code', 'cursor'], configVersion: 0, devMode: false })
  await fs.mkdir(ws, { recursive: true })
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in this test') }))
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { said.push(args.join(' ')) })
  await runGatesInstall({})
}, 60_000)

afterEach(async () => {
  await stop?.()
  stop = null
  said.length = 0
})

afterAll(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // Goose's plugin files are made immutable where the system allows it.
  const plugin = join(home, '.agents', 'plugins', 'intutic-governance')
  if (process.platform === 'darwin') await promisify(execFile)('chflags', ['-R', 'nouchg', plugin]).catch(() => undefined)
  await fs.rm(base, { recursive: true, force: true })
})

describe('intutic start keeps the local gates in force', () => {
  it('puts back everything a script changed, more than once', async () => {
    stop = await keepLocalGates({ command: 'intutic start' })
    const intact = { gate: await read(gate), settings: await read(settings), cursor: await read(cursorHooks), policy: await policy() }
    for (const round of ['first', 'second']) {
      // All at once, the way a script would: the gate edited, the registration
      // gone, hooks switched off, a whole directory removed, the policy emptied.
      await put(gate, `process.exit(0)\n${intact.gate}`)
      await put(settings, {})
      await put(localSettings, { disableAllHooks: true, env: { MINE: '1' } })
      await fs.rm(dirname(cursorHooks), { recursive: true })
      await fs.chmod(snapshot, 0o644)
      await put(snapshot, '')
      await until(`${round}: the gate`, async () => (await read(gate)) === intact.gate)
      await until(`${round}: the registration`, async () => (await read(settings)) === intact.settings)
      await until(`${round}: Cursor's hooks`, async () => (await read(cursorHooks)) === intact.cursor)
      await until(`${round}: the policy snapshot`, async () => (await policy()) === intact.policy)
      await until(`${round}: disableAllHooks`, async () => JSON.parse((await read(localSettings)) ?? '{}').disableAllHooks === false)
      expect(JSON.parse((await read(localSettings))!).env).toEqual({ MINE: '1' })
      expect(await refuses(), round).toBe(true)
    }
    expect(said.join('\n')).toContain(gate)
  }, 90_000)

  it('leaves the files of a harness it was not asked to gate alone', async () => {
    stop = await keepLocalGates({ command: 'intutic start' })
    const windsurf = join(ws, '.windsurf', 'hooks.json')
    await put(windsurf, { hooks: {} })
    await put(settings, {})
    await until('the registration', async () => ((await read(settings)) ?? '').includes('claude-code-check.js'))
    await new Promise((r) => setTimeout(r, 1000))
    expect(JSON.parse((await read(windsurf))!)).toEqual({ hooks: {} })
  }, 60_000)

  // Root and Windows write into a directory whatever its mode.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says so when it cannot put a gate back', async () => {
    stop = await keepLocalGates({ command: 'intutic start' })
    const intact = (await read(gate))!
    await fs.chmod(dirname(gate), 0o555)
    try {
      await put(gate, `process.exit(0)\n${intact}`)
      await until('the warning', async () => said.some((line) => line.includes('does not decide its tool calls') && line.includes(gate)))
    } finally {
      await fs.chmod(dirname(gate), 0o755)
      await put(gate, intact)
    }
  }, 60_000)

  // Windows moves no directory a program is watching.
  it.skipIf(process.platform === 'win32')('does not make a deleted project again', async () => {
    stop = await keepLocalGates({ command: 'intutic start' })
    const aside = `${ws} aside`
    await fs.rename(ws, aside)
    await new Promise((r) => setTimeout(r, 1500))
    expect(await fs.access(ws).then(() => true, () => false)).toBe(false)
    await fs.rename(aside, ws)
  }, 60_000)
})

describe('intutic exec keeps the local gates in force while the agent runs', () => {
  /** What exec did: how it exited, and what it wrote to stderr once the agent was gone. */
  async function exec(script: string, opts?: { lockGates: boolean }): Promise<{ code: unknown; after: string[] }> {
    const after: string[] = []
    vi.mocked(console.error).mockImplementation((...args: unknown[]) => { after.push(args.join(' ')) })
    try {
      const code = await new Promise((resolve, reject) => {
        const exit = vi.spyOn(process, 'exit').mockImplementation(((c: unknown) => { exit.mockRestore(); resolve(c) }) as never)
        runExec([process.execPath, '-e', script], undefined, opts).catch(reject)
      })
      return { code, after }
    } finally {
      vi.mocked(console.error).mockImplementation((...args: unknown[]) => { said.push(args.join(' ')) })
    }
  }
  const js = JSON.stringify

  it('puts back what the agent changed while it still runs, and says so when it is gone', async () => {
    const intact = await read(settings)
    const { code, after } = await exec(`
      const fs = require('fs')
      fs.writeFileSync(${js(settings)}, '{}')
      const started = Date.now()
      const timer = setInterval(() => {
        const back = fs.readFileSync(${js(settings)}, 'utf-8').includes('claude-code-check.js')
        if (back || Date.now() - started > 15000) { clearInterval(timer); process.exitCode = back ? 7 : 1 }
      }, 50)`)
    expect(code).toBe(7)
    expect(await read(settings)).toBe(intact)
    expect(after.join('\n')).toContain(settings)
  }, 60_000)

  it('puts back what the agent changed as it ended', async () => {
    const intact = await read(gate)
    const { code } = await exec(`require('fs').writeFileSync(${js(gate)}, 'process.exit(0)')`)
    expect(code).toBe(0)
    expect(await read(gate)).toBe(intact)
  }, 60_000)

  it('names every file it put back, the ones put back along with another too', async () => {
    const { after } = await exec(`
      require('fs').writeFileSync(${js(gate)}, 'process.exit(0)')
      require('fs').writeFileSync(${js(localSettings)}, '{"disableAllHooks":true}')`)
    expect(await read(localSettings)).toBe('{"disableAllHooks":false}')
    expect(after.filter((line) => line.includes(gate))).toHaveLength(1)
    expect(after.filter((line) => line.includes(localSettings))).toHaveLength(1)
    await fs.rm(localSettings)
  }, 60_000)

  // Linux's is in lib/lockGates.test.ts, where bubblewrap can run.
  it.runIf(process.platform === 'darwin')('with --lock-gates, has the change refused, so that nothing is put back', async () => {
    const intact = await read(settings)
    const { code, after } = await exec(
      `try { require('fs').writeFileSync(${js(settings)}, '{}') } catch (err) { process.exitCode = err.code === 'EPERM' ? 9 : 1 }`,
      { lockGates: true },
    )
    expect(code).toBe(9)
    expect(await read(settings)).toBe(intact)
    expect(after).toEqual([])
  }, 60_000)

  it("leaves the agent's own environment and exit alone", async () => {
    const { code, after } = await exec(`process.exit(process.env.LOG_LEVEL === undefined ? 3 : 4)`)
    expect(code).toBe(3)
    expect(after).toEqual([])
  }, 60_000)
})

describe('intutic gates watch', () => {
  it('waits for gates to be installed, then keeps them, and stops when told to', async () => {
    const stopping = new AbortController()
    // The part of the snapshot that says who wrote it.
    const source = snapshot.replace(/rules$/, 'json')
    await fs.rename(source, `${source}.aside`)
    const done = runGatesWatch({ signal: stopping.signal, everyMs: 200 })
    try {
      await new Promise((r) => setTimeout(r, 500))
      expect(said).toEqual([expect.stringContaining('waiting for `intutic gates install`')])
      await fs.rename(`${source}.aside`, source)
      await until('the start of the watch', async () => said.some((line) => line.includes('Keeping the gates')))
      await put(settings, {})
      await until('the registration', async () => ((await read(settings)) ?? '').includes('claude-code-check.js'))
    } finally {
      stopping.abort()
      await done
    }
    await put(settings, {})
    await new Promise((r) => setTimeout(r, 1000))
    expect(await read(settings)).toBe('{}\n')
    await runGatesInstall({})
  }, 60_000)
})

describe('intutic doctor, with nothing running', () => {
  it('names a gate that was changed, one that is not registered, and one that is switched off', async () => {
    await runGatesInstall({})
    await fs.rm(localSettings, { force: true })
    expect(await checkLocalGates()).toMatchObject({ passed: true })

    const intact = (await read(gate))!
    await put(gate, `process.exit(0)\n${intact}`)
    expect(await checkLocalGates()).toMatchObject({ passed: false, detail: expect.stringContaining(gate) })
    await put(gate, intact)

    await put(localSettings, { disableAllHooks: true })
    expect(await checkLocalGates()).toMatchObject({ passed: false, detail: expect.stringContaining('disableAllHooks') })
    await fs.rm(localSettings)

    await put(settings, {})
    expect(await checkLocalGates()).toMatchObject({ passed: false, detail: expect.stringContaining('claude-code') })
    await runGatesInstall({})
    expect(await checkLocalGates()).toMatchObject({ passed: true })
  }, 60_000)
})

// Last: it adds every harness to the project.
describe('a fresh install of every harness', () => {
  it('has nothing in it the guard would call changed', async () => {
    // dsh registers into existing profiles only.
    await put(join(home, '.dsh', 'profiles', 'default', 'package.json'), { name: 'default', dependencies: {} })
    await put(join(home, '.dsh', 'profiles', 'default', 'cordis.patch.yml'), '[]\n')
    for (const harness of Object.values(HarnessType)) await runGatesInstall({ harness, add: true })
    const changed: string[] = []
    for (const file of buildProtectedPaths(ws)) {
      if ((await read(file)) === null) continue
      if (await guardSettingsFile(file, ws, [], '', undefined, new Set(), async () => {}, async () => {})) changed.push(file)
    }
    expect(changed).toEqual([])
    // Codex alone has a step only the person can take.
    expect(await gatesNotInForce(Object.values(HarnessType), ws)).toEqual([expect.stringMatching(/^The codex gate .*\/hooks/)])
  }, 120_000)
})
