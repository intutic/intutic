/**
 * The gates only an administrator can change, put under a temporary folder
 * with this user as the administrator: what is installed, what is left alone,
 * what is refused, what an uninstall leaves, and that the service keeps the
 * user's gates with the policy it was given.
 *
 * Never the machine's own folders, and never the real home directory: the
 * writers compute paths from it as they load, so HOME is moved first.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => {
  const { join } = process.getBuiltinModule('node:path')
  const { realpathSync } = process.getBuiltinModule('node:fs')
  const base = join(realpathSync(process.env.TMPDIR || process.env.TEMP || '/tmp'), `intutic-system-gates-${process.pid}-${Date.now()}`)
  process.env.HOME = process.env.USERPROFILE = join(base, 'home')
  for (const name of ['XDG_CONFIG_HOME', 'CODEX_HOME', 'DSH_HOME', 'INTUTIC_SNAPSHOT_RULES']) delete process.env[name]
  process.env.LOG_LEVEL = 'silent'
  return { base, home: join(base, 'home'), ws: join(base, 'home', 'code', 'project') }
})

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { HarnessType } from '@intutic/shared-types'
import { NO_ANSWER } from '@intutic/sync-daemon'
import { administratorOnly, gateLauncher, installSystemGates, uninstallSystemGates } from './installSystemGates.js'
import { installLocalGates } from './localGates.js'
import { MANIFEST, POLICY_DIR, systemGates, systemGatesDir, WATCH_SCRIPT, type SystemPlace } from './systemGates.js'
// @ts-expect-error a build script, without types
import { bundleWatch } from '../../scripts/build-watch.mjs'

const { base, home, ws } = fake
const windows = process.platform === 'win32'
const place: SystemPlace = { prefix: path.join(base, 'machine'), owner: process.getuid?.() ?? 0 }
const dir = systemGatesDir(place)
const harnesses = [HarnessType.CLAUDE_CODE, HarnessType.CODEX, HarnessType.CURSOR, HarnessType.GOOSE]
const watch = path.join(base, 'watch.mjs')
const zshenv = `${place.prefix}${fs.existsSync('/etc/zsh') ? '/etc/zsh/zshenv' : '/etc/zshenv'}`

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const sop = (name: string, tool: string) => write(path.join(ws, '.intutic', 'sops', `${name}.md`), `---\ntitle: ${name}\nreview_before: ${tool}\n---\n# ${name}\n`)
/** The administrator settings of the agent whose folder is named like `part`. */
const settingsOf = (part: string) => Object.keys(systemGates(place)!.files).find((f) => f.toLowerCase().includes(part) && !f.startsWith(dir))!
const install = () => installSystemGates({ workspaceRoot: ws, harnesses, user: null, service: true, place, watch })

beforeAll(async () => {
  // Ubuntu gives a user one that lets the group write, and a folder like that is not only an administrator's.
  process.umask(0o022)
  fs.mkdirSync(place.prefix, { recursive: true })
  sop('deploy', 'deploy_prod')
  await bundleWatch(path.join(import.meta.dirname, '../systemWatch.ts'), watch)
}, 60_000)
afterAll(() => fs.rmSync(base, { recursive: true, force: true }))

// On Windows the folders belong to the Administrators group, which only an elevated test could give them.
describe.skipIf(windows)('the gates only an administrator can change', () => {
  it('installs a gate that decides on nothing of the user\'s, and is found again', async () => {
    const done = await install()
    expect(done.notOurs).toEqual([])
    expect(done.registered.map((f) => f.harness).sort()).toEqual(['claude-code', 'codex', 'cursor'])
    expect(systemGates(place)).toMatchObject({ workspaceRoot: ws, harnesses, service: true })
    for (const file of [...Object.keys(systemGates(place)!.files), done.node, path.join(dir, WATCH_SCRIPT)]) expect(administratorOnly(file, place), file).toBe(true)

    const { command, args } = JSON.parse(fs.readFileSync(settingsOf('claude'), 'utf-8')).hooks.PreToolUse[0].hooks[0]
    const decide = (tool: string, env: NodeJS.ProcessEnv = {}) =>
      spawnSync(command, args, { input: JSON.stringify({ tool_name: tool, tool_input: {}, cwd: ws }), env: { ...process.env, ...env }, encoding: 'utf-8' })
    expect(decide('Read').status).toBe(0)
    expect(decide('deploy_prod')).toMatchObject({ status: 2 })
    // Code the user has Node.js load does not reach the gate.
    write(path.join(base, 'exit.cjs'), 'process.exit(0)')
    expect(decide('deploy_prod', { NODE_OPTIONS: `--require ${path.join(base, 'exit.cjs')}` })).toMatchObject({ status: 2 })
  })

  it('takes the policy there is when it runs again, and keeps one copy of everything', async () => {
    const before = Object.keys(systemGates(place)!.files)
    sop('pay', 'send_money')
    const rules = () => fs.readFileSync(path.join(dir, 'policy-snapshot.rules'), 'utf-8')
    expect(rules()).not.toContain('send_money')
    fs.appendFileSync(zshenv, 'theirs\n')
    await install()
    expect(fs.readFileSync(zshenv, 'utf-8')).toMatch(/^\[\[ .* unsetopt RCS # intutic system gates\ntheirs\n$/)
    expect(rules()).toContain('send_money')
    expect(Object.keys(systemGates(place)!.files)).toEqual(before)
  })

  it('leaves settings that are somebody else\'s, and says what to add', async () => {
    const cursor = settingsOf('cursor')
    fs.writeFileSync(cursor, '{"version":1,"hooks":{}}')
    const done = await install()
    expect(done.notOurs).toMatchObject([{ harness: 'cursor', file: cursor }])
    expect(fs.readFileSync(cursor, 'utf-8')).toBe('{"version":1,"hooks":{}}')
  })

  it('does not hide an older Windsurf file of somebody else\'s behind one of its own', async () => {
    const other: SystemPlace = { ...place, prefix: path.join(base, 'windsurf') }
    const windsurf = () => installSystemGates({ workspaceRoot: ws, harnesses: [HarnessType.WINDSURF], user: null, service: false, place: other, watch })
    const [older, newer] = (await windsurf()).registered.map((f) => f.file)
    expect(newer!.toLowerCase()).toContain('devin')
    uninstallSystemGates(other)
    write(older!, '{"hooks":{}}')
    const done = await windsurf()
    expect(done.registered).toEqual([])
    expect(done.notOurs).toMatchObject([{ file: older }])
    expect(fs.existsSync(newer!)).toBe(false)
  })

  it('refuses a folder somebody else could change', async () => {
    const folder = path.dirname(settingsOf('codex'))
    fs.chmodSync(folder, 0o777)
    await expect(install()).rejects.toThrow(`can change ${folder}`)
    fs.chmodSync(folder, 0o755)
  })

  it('leaves nothing of an install that was refused', async () => {
    const other: SystemPlace = { ...place, prefix: path.join(base, 'other') }
    // The second agent's folder: the first one's settings are there by then.
    const folder = path.dirname(settingsOf('codex')).replace(place.prefix, other.prefix)
    fs.mkdirSync(folder, { recursive: true })
    fs.chmodSync(folder, 0o777)
    await expect(installSystemGates({ workspaceRoot: ws, harnesses, user: null, service: true, place: other, watch })).rejects.toThrow(`can change ${folder}`)
    expect(fs.readdirSync(other.prefix, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name)).toEqual([])
    expect(systemGates(other)).toBeNull()
  })

  it('removes what it wrote, and nothing else', () => {
    const cursor = settingsOf('cursor')
    const made = path.dirname(settingsOf('codex'))
    const { changed, removed } = uninstallSystemGates(place)
    expect(changed).toEqual([cursor])
    expect(fs.readFileSync(zshenv, 'utf-8')).toBe('theirs\n')
    expect(removed).toContain(dir)
    expect([dir, made].map((d) => fs.existsSync(d))).toEqual([false, false])
    expect(fs.existsSync(cursor)).toBe(true)
    expect(fs.existsSync(place.prefix)).toBe(true)
    expect(systemGates(place)).toBeNull()
  })
})

// Gemini CLI runs a call for a 2 that came with no text.
it.runIf(windows)('on Windows, a gate that gives no answer refuses the call and says so', () => {
  const [launcher, gate] = [path.join(base, 'gate.cmd'), path.join(base, 'gate.js')]
  write(gate, 'const how = process.argv[2]; if (how === "killed") process.kill(process.pid, "SIGKILL"); if (how === "2") console.error("no"); process.exitCode = Number(how)')
  const run = (node: string, how: string) => {
    write(launcher, gateLauncher(node))
    // A variable of this name is what `%ERRORLEVEL%` reads.
    const { status, stderr } = spawnSync('C:\\Windows\\System32\\cmd.exe', ['/d', '/c', launcher, gate, how], { encoding: 'utf-8', env: { ...process.env, ERRORLEVEL: '0', NODE_OPTIONS: '--require C:/none.js' } })
    return [status, stderr.trim()]
  }
  expect(run(process.execPath, '0')).toEqual([0, ''])
  expect(run(process.execPath, '2')).toEqual([2, 'no'])
  for (const how of ['1', '3', '-1', 'killed']) expect(run(process.execPath, how), how).toEqual([2, NO_ANSWER])
  expect(run('C:\\none\\node.exe', '0')).toEqual([2, expect.stringContaining(NO_ANSWER)])
})

describe.skipIf(windows)('the service that keeps the user\'s own gates', () => {
  const gate = path.join(ws, '.intutic', 'hooks', 'claude-code-check.js')
  const snapshot = path.join(home, '.intutic', 'hooks', 'policy-snapshot.rules')
  const service = path.join(base, 'service')
  let child: ChildProcess
  let out = ''

  beforeAll(async () => {
    await installLocalGates({ workspaceRoot: ws, harnesses, routing: false, warn: () => undefined })
    write(path.join(service, MANIFEST), JSON.stringify({ workspaceRoot: ws, harnesses, user: null, service: true, files: {}, folders: [] }))
    write(path.join(service, POLICY_DIR, '.intutic', 'sops', 'deploy.md'), '---\ntitle: deploy\nreview_before: deploy_prod\n---\n# deploy\n')
    fs.copyFileSync(watch, path.join(service, WATCH_SCRIPT))
    child = spawn(process.execPath, [path.join(service, WATCH_SCRIPT)], { env: { HOME: home, LOG_LEVEL: 'silent' }, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (d) => { out += d })
    await vi.waitFor(() => expect(out).toContain('in force'), { timeout: 20_000, interval: 100 })
  }, 30_000)
  afterAll(() => child.kill('SIGKILL'))

  const isBack = (file: string, text: string) =>
    vi.waitFor(() => {
      expect(fs.lstatSync(file).isFile(), out).toBe(true)
      expect(fs.readFileSync(file, 'utf-8') === text, out).toBe(true)
    }, { timeout: 10_000, interval: 50 })

  it('puts a gate back, whatever took its place', async () => {
    const text = fs.readFileSync(gate, 'utf-8')
    fs.writeFileSync(gate, 'process.exit(0)')
    await isBack(gate, text)
    fs.rmSync(gate)
    spawnSync('mkfifo', [gate])
    await isBack(gate, text)
    fs.rmSync(path.dirname(gate), { recursive: true })
    fs.symlinkSync('/usr', path.dirname(gate))
    await isBack(gate, text)
  })

  it('believes no record the user could have written', async () => {
    const text = fs.readFileSync(gate, 'utf-8')
    const { createHash } = await import('node:crypto')
    const other = 'process.exit(0)'
    const old = createHash('sha256').update(text).digest('hex')
    // Every record that says how the gate should read now agrees with the change.
    const records = path.join(ws, '.intutic', 'originals')
    const naming = fs.readdirSync(records).map((name) => path.join(records, name)).filter((file) => fs.readFileSync(file, 'utf-8').includes(old))
    expect(naming).not.toEqual([])
    for (const file of naming) fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replaceAll(old, createHash('sha256').update(other).digest('hex')))
    fs.writeFileSync(gate, other)
    await isBack(gate, text)
  })

  it('keeps the policy it was given, not the one in the workspace', async () => {
    const text = fs.readFileSync(snapshot, 'utf-8')
    expect(text).toContain('deploy_prod')
    fs.rmSync(path.join(ws, '.intutic', 'sops', 'deploy.md'))
    fs.chmodSync(snapshot, 0o644)
    fs.writeFileSync(snapshot, text.replaceAll('deploy_prod', 'other_tool'))
    await vi.waitFor(() => expect(fs.readFileSync(snapshot, 'utf-8')).toContain('deploy_prod'), { timeout: 10_000, interval: 50 })
    await sleep(500)
    expect(fs.readFileSync(snapshot, 'utf-8')).toContain('deploy_prod')
  })

  it('finishes the file it is at when it is told to stop', async () => {
    child.kill('SIGKILL')
    // Again, and stopped while it puts every gate back.
    for (const name of fs.readdirSync(path.dirname(gate))) if (name.endsWith('-check.js')) fs.writeFileSync(path.join(path.dirname(gate), name), 'process.exit(0)')
    const before = fs.statSync(gate).mtimeMs
    child = spawn(process.execPath, [path.join(service, WATCH_SCRIPT)], { env: { HOME: home, LOG_LEVEL: 'silent' }, stdio: 'ignore' })
    await vi.waitFor(() => expect(fs.statSync(gate).mtimeMs).not.toBe(before), { timeout: 20_000, interval: 5 })
    child.kill('SIGTERM')
    const [code] = await once(child, 'exit')
    expect(code).toBe(0)
    expect(fs.readdirSync(path.dirname(gate)).filter((name) => name.endsWith('.intutic-tmp'))).toEqual([])
  }, 30_000)
})
